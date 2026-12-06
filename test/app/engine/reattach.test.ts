import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import {
  createEngineHandler,
  type EngineHandler,
  type EngineHandlerOptions,
} from "../../../src/app/engine/engine-handler.js";
import type { EnginePush } from "../../../src/app/engine/protocol.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import { FakeConnectorSource } from "../../fakes/fake-connector-source.js";
import { FakeEventSource } from "../../fakes/fake-event-source.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeGitState } from "../../fakes/fake-git-state.js";
import { FakePullRequests } from "../../fakes/fake-pull-requests.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";
import { FakeRunFollower } from "../../fakes/fake-run-follower.js";
import { FakeRunLock } from "../../fakes/fake-run-lock.js";
import { listBuildSummaries } from "../../../src/core/run/workspace-reader.js";
import { workspaceDir } from "../../../src/core/compiler/build.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import {
  agent,
  onWorkspaceMainFlow,
  output,
  sessionsWorkflow,
  thenWire,
  trigger,
} from "../../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";
import { fakeEngineBuildOptions } from "../../fixtures/fake-build-deps.js";
import { FakeBuildAgents } from "../../fakes/fake-build-agents.js";
import type { BuildAgents, BuildTurnResult } from "../../../src/ports/build-agents.js";
import type { FlowStore } from "../../../src/ports/flow-store.js";

const git = async (repo: string, ...args: string[]): Promise<string> =>
  (await promisify(execFile)("git", ["-C", repo, ...args])).stdout;

const worktreeCount = async (repo: string): Promise<number> =>
  (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree ")).length;

const flowdeckBranches = async (repo: string): Promise<string[]> =>
  (await git(repo, "branch", "--list", "--format=%(refname:short)"))
    .split("\n")
    .filter((branch) => branch.startsWith("flowdeck/"));

const unreadable = (): never => {
  throw new Error("blueprints unreadable");
};

const unreadableFlows = (): FlowStore => ({
  create: unreadable,
  list: unreadable,
  rename: unreadable,
  pin: unreadable,
  delete: unreadable,
  isDeleted: unreadable,
  usedBy: unreadable,
  save: unreadable,
  loadLatest: unreadable,
  load: unreadable,
});

const inRepo = (input: Flow, repo: string): Flow => ({
  ...input,
  containers: input.containers.map((container) =>
    container.kind === "session" ? { ...container, repo } : container,
  ),
});

describe("an app restart", () => {
  let home: string;
  let repo: TmpRepo;
  let progress: FakeBuildProgressStore;
  let flows: FlowStore;
  let pushes: EnginePush[];
  let events: FakeEventSource;
  let nextId: number;

  const newHandler = (overrides: Partial<EngineHandlerOptions> = {}) => {
    const handler = createEngineHandler({
      version: "1.2.3",
      openStores: () => ({ flows }),
      buildProgress: progress,
      runLock: new FakeRunLock(),
      runFollower: new FakeRunFollower(),
      home,
      publish: (push) => pushes.push(push),
      prepareHooks: () => ({
        kind: "ok",
        nodePath: process.execPath,
        hookScriptPath: `${home}/hooks/flowdeck-hook.cjs`,
        guardScriptPath: `${home}/hooks/flowdeck-build-guard.cjs`,
        webGuardScriptPath: `${home}/hooks/flowdeck-web-guard.cjs`,
      }),
      ...fakeEngineBuildOptions(new NodeFileSystem()),
      fs: new NodeFileSystem(),
      connectors: new FakeConnectorSource(),
      run: {
        now: Date.now,
        startEvents: async () => ({ events, stop: async () => undefined }),
      },
      worktree: new FakeWorktree(),
      gitState: new FakeGitState({ [repo.path]: { kind: "branch", name: "main" } }),
      pullRequests: new FakePullRequests(),
      claudeConfig: {
        projectsDir: `${home}/claude/projects`,
        claudeJson: `${home}/claude/.claude.json`,
      },
      transcriptTurns: async () => [],
      ...overrides,
    });
    return handler;
  };

  const builtNamed = async (name: string) => {
    const build = (await listBuildSummaries(new NodeFileSystem(), home)).find(
      (summary) => summary.name === name,
    );
    if (build === undefined) return undefined;
    const [first] = build.containers;
    return {
      ...build,
      dir: workspaceDir(home, build.id),
      branch: first?.branch,
      branchCreated: first?.branchCreated,
    };
  };

  const manifestNodes = async (dir: string) =>
    (
      JSON.parse(await new NodeFileSystem().readFile(join(dir, "manifest.json"))) as {
        containers: { nodes: { id: string; label: string }[] }[];
      }
    ).containers.flatMap((container) => container.nodes);

  const builtNames = async () =>
    (await listBuildSummaries(new NodeFileSystem(), home)).map((build) => build.name);

  const call = async (handler: EngineHandler, type: string, payload?: unknown) => {
    const response = await handler.handle({
      id: nextId++,
      type: type as Parameters<EngineHandler["handle"]>[0]["type"],
      payload,
    });
    if (!response.ok) throw new Error(response.error);
    return response.value as never;
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "fd-home-"));
    repo = await createTmpRepo();
    progress = new FakeBuildProgressStore();
    flows = new FakeFlowStore();
    pushes = [];
    events = new FakeEventSource();
    nextId = 1;
  });

  afterEach(async () => {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
  });

  describe("a build left going", () => {
    type ProgressPush = Extract<EnginePush, { push: "build-progress" }>;

    class InFlightAgents implements BuildAgents {
      readonly fake = new FakeBuildAgents({ fs: new NodeFileSystem() });

      readonly open: BuildAgents["open"] = (spec) => this.fake.open(spec);

      readonly turn: BuildAgents["turn"] = async (sessionName, text, onCall) => {
        await this.fake.turn(sessionName, text, onCall);
        return new Promise<BuildTurnResult>(() => undefined);
      };

      readonly alive: BuildAgents["alive"] = (sessionName) => this.fake.alive(sessionName);

      readonly close: BuildAgents["close"] = (sessionName) => this.fake.close(sessionName);
    }

    const leftMidTurn = async (
      overrides: Partial<EngineHandlerOptions> = {},
      repoPath = repo.path,
      request: Record<string, unknown> = {},
      blueprint: Flow = onWorkspaceMainFlow([agent("p1")], []),
    ) => {
      const inFlight = new InFlightAgents();
      const first = newHandler({ buildAgents: inFlight, ...overrides });
      const { flowId, version } = flows.save(inRepo(blueprint, repoPath));
      const name = "left-going";
      const answered = (await call(first, "build-version", {
        flowId,
        version,
        name,
        ...request,
      })) as { kind: string; pendingId: string; message?: string };
      if (answered.kind !== "started") throw new Error(`did not build: ${answered.message}`);
      await vi.waitFor(() => expect(inFlight.fake.turns).toHaveLength(1));
      const [spec] = inFlight.fake.opened;
      if (spec === undefined) throw new Error("the build session never opened");
      return { pendingId: answered.pendingId, name, spec };
    };

    const onExistingBranch = { branch: { mode: "existing", name: "feat-y" } };

    const withFeatY = (repoPath: string) =>
      new FakeGitState(
        { [repoPath]: { kind: "branch", name: "main" } },
        { branches: { [repoPath]: ["main", "feat-y"] } },
      );

    const sessionEventsWithoutBranch = () => {
      const stored = progress.buildEvents.bind(progress);
      vi.spyOn(progress, "buildEvents").mockImplementation((pendingId) =>
        stored(pendingId).map((event) => {
          if (event.type !== "session") return event;
          const old = { ...event };
          delete old.branch;
          delete old.branchCreated;
          return old;
        }),
      );
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
    };

    const finishedAfterRestart = async (
      spec: { sessionName: string; claudeSessionId: string },
      name: string,
      overrides: Partial<EngineHandlerOptions> = {},
    ) => {
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      const second = newHandler({ buildAgents: after, ...overrides });
      await second.reattach();
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      events.publish({ kind: "Stop", sessionId: spec.claudeSessionId, payload: {} });
      await vi.waitFor(async () => expect(await builtNamed(name)).toBeDefined(), { timeout: 3000 });
      const built = await builtNamed(name);
      if (built === undefined) throw new Error(`did not build ${name}`);
      return built;
    };

    const stepEvents = (pendingId: string) =>
      progress.buildEvents(pendingId).flatMap((event) => (event.type === "step" ? [event] : []));

    const endPush = (pendingId: string) =>
      pushes.findLast(
        (push): push is ProgressPush =>
          push.push === "build-progress" &&
          push.pendingId === pendingId &&
          push.progress.outcomeLabel !== undefined,
      );

    it("reattaches a build whose session is alive: announces it, waits for the turn's Stop, then carries on to the end", async () => {
      const { pendingId, name, spec } = await leftMidTurn();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      const worktree = new FakeWorktree();
      pushes = [];

      const second = newHandler({ buildAgents: after, worktree });
      await second.reattach();

      expect(pushes).toContainEqual({ push: "session", runId: pendingId, value: spec.sessionName });
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      expect(after.opened[0]).toMatchObject({
        attach: true,
        sessionName: spec.sessionName,
        claudeSessionId: spec.claudeSessionId,
        workspaceDir: spec.workspaceDir,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(after.turns).toEqual([]);
      expect(progress.listPendingBuilds().map((open) => open.id)).toContain(pendingId);

      events.publish({ kind: "Stop", sessionId: spec.claudeSessionId, payload: {} });

      await vi.waitFor(() => expect(endPush(pendingId)).toBeDefined(), { timeout: 3000 });
      expect(await builtNamed(name)).toBeDefined();
      expect(progress.listPendingBuilds()).toEqual([]);
      expect(after.turns.length).toBeGreaterThan(0);
      expect(after.turns.every((turn) => turn.sessionName === spec.sessionName)).toBe(true);
      const steps = stepEvents(pendingId);
      for (const step of [1, 2] as const) {
        expect(
          steps.filter((event) => event.step === step && event.status === "running"),
        ).toHaveLength(1);
      }
      expect(
        steps.filter((event) => event.step === 3 && event.status === "done" && event.round === 1),
      ).toHaveLength(1);
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Built · v1" });
      expect(worktree.calls).toEqual([]);
    });

    it("stops a build left going at quit only once start-up has picked it up again", async () => {
      const { pendingId, spec } = await leftMidTurn();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      let release: (held: boolean) => void = () => undefined;
      const order: string[] = [];
      const second = newHandler({
        buildAgents: after,
        homeLock: { acquire: () => new Promise<boolean>((resolve) => (release = resolve)) },
      });

      const startingUp = second.startUp().then(() => order.push("started up"));
      const stopping = call(second, "stop-going-runs").then((value) => {
        order.push("stopped");
        return value;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      release(true);
      await startingUp;

      expect(await stopping).toEqual({ pendingIds: [pendingId] });
      expect(order).toEqual(["started up", "stopped"]);
      expect(after.closed).toContain(spec.sessionName);
      expect(progress.pendingBuild(pendingId)?.outcome).toBe("stopped");
    });

    it("stops a build left going that start-up did not pick up, ending it stopped", async () => {
      const { pendingId, spec } = await leftMidTurn();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      const second = newHandler({
        buildAgents: after,
        homeLock: { acquire: async () => false },
      });
      await second.startUp();

      expect(await call(second, "going-runs")).toEqual({ pendingIds: [pendingId] });
      expect(await call(second, "stop-going-runs")).toEqual({
        pendingIds: [pendingId],
      });
      expect(after.closed).toEqual([spec.sessionName]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
      expect(progress.pendingBuild(pendingId)?.outcome).toBe("stopped");
    });

    it("does not count a build left going whose session has ended", async () => {
      await leftMidTurn();
      const second = newHandler({
        buildAgents: new FakeBuildAgents({ fs: new NodeFileSystem() }),
        homeLock: { acquire: async () => false },
      });
      await second.startUp();

      expect(await call(second, "going-runs")).toEqual({ pendingIds: [] });
    });

    it("resumes a build mid step 3 from the blueprint version it started from, under its snapshot's name", async () => {
      const { pendingId, name, spec } = await leftMidTurn();
      const pending = progress.pendingBuild(pendingId);
      const snapshot = progress.buildSnapshot({ pendingId });
      if (pending === null || snapshot === null) throw new Error("the build kept no snapshot");
      flows.rename(pending.flowId, "Renamed since");
      flows.save(
        onWorkspaceMainFlow([agent("p1"), agent("s2")], [thenWire("p1", "s2")]),
        pending.flowId,
      );
      const loaded = vi.spyOn(flows, "load");
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      events.publish({ kind: "Stop", sessionId: spec.claudeSessionId, payload: {} });

      await vi.waitFor(() => expect(endPush(pendingId)).toBeDefined(), { timeout: 3000 });
      expect(await builtNamed(name)).toBeDefined();
      expect(loaded).toHaveBeenCalledWith({ flowId: pending.flowId, version: pending.version });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Built · v1" });
      const built = await builtNamed(name);
      expect((await manifestNodes(built?.dir ?? "")).map((node) => node.id)).toEqual([
        "start",
        "p1",
        "stop",
        "session-1-start",
        "session-1-stop",
      ]);
      const claudeMd = await new NodeFileSystem().readFile(
        join(built?.dir ?? "", "sessions/main/CLAUDE.md"),
      );
      expect(claudeMd).not.toContain("Blueprint:");
    });

    it("finishes a build left going from the flow it froze, not from its library's later save", async () => {
      const nodeLibrary = (label: string): Flow =>
        parseFlow({
          nodes: [trigger("canvas-start"), { ...agent("plan"), label }, output("canvas-stop")],
          wires: [thenWire("canvas-start", "plan"), thenWire("plan", "canvas-stop")],
          containers: [],
          settings: onWorkspaceMainFlow([], []).settings,
        });
      const library = flows.save(nodeLibrary("Planner"), { name: "Android" });
      flows.save(onWorkspaceMainFlow([agent("p1")], []), { name: "Host" });
      const use = {
        id: "use",
        label: "Library",
        position: { x: 0, y: 0 },
        type: "library",
        settings: { libraryId: library.flowId, label: "Android App", overrides: {} },
      };
      const { name, spec } = await leftMidTurn(
        {},
        repo.path,
        {},
        onWorkspaceMainFlow([agent("p1"), use], [thenWire("p1", "use")]),
      );
      flows.save(nodeLibrary("Reviewer"), library.flowId);

      const built = await finishedAfterRestart(spec, name);

      expect(
        (await manifestNodes(built.dir)).find((node) => node.id === "android-app-plan")?.label,
      ).toBe("Planner");
    });

    it.each([
      { blueprints: "returns no version", broken: () => new FakeFlowStore() },
      { blueprints: "throws on every call", broken: unreadableFlows },
    ])(
      "ends a build left mid step 3 failed, tearing down, when the blueprint store $blueprints",
      async ({ broken }) => {
        const { pendingId, spec } = await leftMidTurn();
        const after = new FakeBuildAgents({
          fs: new NodeFileSystem(),
          script: { aliveAfterRestart: true },
        });
        flows = broken();
        pushes = [];

        const second = newHandler({ buildAgents: after });
        await second.reattach();

        await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
        expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
        expect(after.opened).toEqual([]);
        expect(after.turns).toEqual([]);
        expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
        expect(await builtNames()).toEqual([]);
        expect(await call(second, "build-progress-list")).toEqual([
          expect.objectContaining({ pendingId, outcome: "failed" }),
        ]);
      },
    );

    it("reattaches a build on an existing branch and finishes it on that branch", async () => {
      const onFeatY = { gitState: withFeatY(repo.path) };
      const { name, spec } = await leftMidTurn(onFeatY, repo.path, onExistingBranch);

      const built = await finishedAfterRestart(spec, name, onFeatY);

      expect(built).toMatchObject({ branch: "feat-y", branchCreated: false });
      const claudeMd = await new NodeFileSystem().readFile(
        join(built.dir, "sessions/main/CLAUDE.md"),
      );
      expect(claudeMd.split("\n").filter((line) => line.startsWith("- Branch: "))).toEqual([
        "- Branch: feat-y (existing)",
      ]);
    });

    it("reattaches a build whose session event names no branch on the branch its name gives", async () => {
      const { name, spec } = await leftMidTurn();
      sessionEventsWithoutBranch();

      const built = await finishedAfterRestart(spec, name);

      expect(built).toMatchObject({
        branch: `flowdeck/${name}-${built.id.slice(0, 8)}`,
        branchCreated: true,
      });
    });

    it("ends a build left going with no snapshot failed, saying the snapshot is missing", async () => {
      const startPendingBuild = progress.startPendingBuild.bind(progress);
      vi.spyOn(progress, "startPendingBuild").mockImplementation(
        ({ flowId, version, name, origin, startedAt }) =>
          startPendingBuild({ flowId, version, name, origin, startedAt }),
      );
      const { pendingId, spec } = await leftMidTurn();
      expect(progress.buildSnapshot({ pendingId })).toBeNull();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      flows = new FakeFlowStore();
      const logged = vi.spyOn(console, "log");
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(new RegExp(`build ${pendingId} not reattached \\(.*snapshot`)),
      );
      expect(after.turns).toEqual([]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
    });

    it("ends a build left going whose snapshot predates declared variables failed, saying to build again", async () => {
      const startPendingBuild = progress.startPendingBuild.bind(progress);
      vi.spyOn(progress, "startPendingBuild").mockImplementation((start) => {
        if (start.snapshot?.flow === undefined) return startPendingBuild(start);
        const settings = { ...start.snapshot.flow.settings };
        delete settings.variables;
        return startPendingBuild({
          ...start,
          snapshot: { ...start.snapshot, flow: { ...start.snapshot.flow, settings } },
        });
      });
      const { pendingId, spec } = await leftMidTurn();
      expect(progress.buildSnapshot({ pendingId })?.flow?.settings).not.toHaveProperty("variables");
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      const logged = vi.spyOn(console, "log");
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(logged).toHaveBeenCalledWith(
        `engine: build ${pendingId} not reattached (it was started before this version; build the blueprint again)`,
      );
      expect(after.turns).toEqual([]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
    });

    it("lists a build that needed the user as needs you after a restart over a new build-progress store on the same data", async () => {
      const question = { nodeId: "p1", text: "Which file does p1 write its plan to?" };
      const backing = new Map();
      progress = new FakeBuildProgressStore({ backing });
      const asking = newHandler({
        buildAgents: new FakeBuildAgents({
          fs: new NodeFileSystem(),
          script: { questions: [question] },
        }),
      });
      const { flowId, version } = flows.save(
        inRepo(onWorkspaceMainFlow([agent("p1")], []), repo.path),
      );
      const asked = (await call(asking, "build-version", {
        flowId,
        version,
        name: "asked",
      })) as { pendingId: string };
      await vi.waitFor(() =>
        expect(progress.pendingBuild(asked.pendingId)?.outcome).toBe("needs-you"),
      );
      progress = new FakeBuildProgressStore({ backing });

      const second = newHandler();
      await second.reattach();

      expect(await call(second, "build-progress-list")).toEqual([
        expect.objectContaining({ pendingId: asked.pendingId, outcome: "needs-you" }),
      ]);
    });

    it("gives a reattached rebuild's step-4 audit the answers its origin keeps", async () => {
      const question = { nodeId: "p1", text: "Which file does p1 write its plan to?" };
      const answer = { ...question, answer: "p1 writes plan.md and nothing else." };
      const asking = newHandler({
        buildAgents: new FakeBuildAgents({
          fs: new NodeFileSystem(),
          script: { questions: [question] },
        }),
      });
      const blueprint = onWorkspaceMainFlow([agent("p1")], []);
      const { flowId, version } = flows.save(inRepo(blueprint, repo.path));
      const asked = (await call(asking, "build-version", {
        flowId,
        version,
        name: "asked",
      })) as { pendingId: string };
      await vi.waitFor(() =>
        expect(
          progress
            .listLatestEndedPendingBuildsByName()
            .find((ended) => ended.id === asked.pendingId)?.outcome,
        ).toBe("needs-you"),
      );
      const inFlight = new InFlightAgents();
      const first = newHandler({ buildAgents: inFlight });
      const rebuilt = (await call(first, "build-rebuild", {
        pendingId: asked.pendingId,
        answers: [answer],
      })) as { kind: string; pendingId: string };
      expect(rebuilt.kind).toBe("started");
      await vi.waitFor(() => expect(inFlight.fake.turns).toHaveLength(1));
      expect(inFlight.fake.turns[0]?.text).toContain(answer.answer);
      const [spec] = inFlight.fake.opened;
      if (spec === undefined) throw new Error("the rebuild's session never opened");
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });

      const second = newHandler({ buildAgents: after });
      await second.reattach();
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      events.publish({ kind: "Stop", sessionId: spec.claudeSessionId, payload: {} });

      await vi.waitFor(async () => expect(await builtNamed("asked")).toBeDefined(), {
        timeout: 3000,
      });
      const audit = after.turns.find((turn) => turn.text.includes("handoff-auditor"));
      expect(audit?.text).toContain(answer.text);
      expect(audit?.text).toContain(answer.answer);
    });

    it.each([
      { ended: true, waits: false },
      { ended: false, waits: true },
    ])(
      "with the in-flight turn in the transcript and ended $ended, waits for a Stop: $waits",
      async ({ ended, waits }) => {
        const { pendingId, name, spec } = await leftMidTurn();
        const after = new FakeBuildAgents({
          fs: new NodeFileSystem(),
          script: { aliveAfterRestart: true },
        });
        pushes = [];

        const second = newHandler({
          buildAgents: after,
          transcriptTurns: async (claudeSessionId) =>
            claudeSessionId === spec.claudeSessionId ? [{ userText: "build turn", ended }] : [],
        });
        await second.reattach();

        if (waits) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(after.turns).toEqual([]);
          events.publish({ kind: "Stop", sessionId: spec.claudeSessionId, payload: {} });
        }
        await vi.waitFor(() => expect(endPush(pendingId)).toBeDefined(), { timeout: 3000 });
        expect(await builtNamed(name)).toBeDefined();
        expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Built · v1" });
      },
    );

    it("ends a reattached build failed when its in-flight turn ends in a StopFailure, tearing down", async () => {
      const { pendingId, spec } = await leftMidTurn();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));

      events.publish({
        kind: "StopFailure",
        sessionId: spec.claudeSessionId,
        payload: { error: "API Error: overloaded" },
      });

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(stepEvents(pendingId).at(-1)).toMatchObject({
        status: "failed",
        message: "API Error: overloaded",
      });
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
      expect(after.turns).toEqual([]);
      expect(after.closed).toEqual([spec.sessionName]);
      expect(await builtNames()).toEqual([]);
    });

    it("ends a reattached build failed when its session ends while the in-flight turn is awaited", async () => {
      const { pendingId, spec } = await leftMidTurn();
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      let sessionUp = true;
      const dying: BuildAgents = {
        open: (opened) => after.open(opened),
        turn: (sessionName, text, onCall) => after.turn(sessionName, text, onCall),
        alive: async (sessionName) => sessionUp && (await after.alive(sessionName)),
        close: (sessionName) => after.close(sessionName),
      };
      pushes = [];

      const second = newHandler({ buildAgents: dying, buildSessionPollMs: 5 });
      await second.reattach();
      await vi.waitFor(() => expect(after.opened).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(progress.listPendingBuilds().map((open) => open.id)).toContain(pendingId);

      sessionUp = false;

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(stepEvents(pendingId).at(-1)).toMatchObject({
        status: "failed",
        message: "the build session ended",
      });
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
      expect(after.turns).toEqual([]);
      expect(await builtNames()).toEqual([]);
    });

    it("ends a build left past its step-3 turn failed, closing its live session and tearing down", async () => {
      const { pendingId, spec } = await leftMidTurn();
      progress.appendBuildEvent(pendingId, { type: "step", step: 3, status: "done", round: 1 });
      progress.appendBuildEvent(pendingId, { type: "step", step: 4, status: "running" });
      const after = new FakeBuildAgents({
        fs: new NodeFileSystem(),
        script: { aliveAfterRestart: true },
      });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(after.closed).toEqual([spec.sessionName]);
      expect(after.opened).toEqual([]);
      expect(after.turns).toEqual([]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
      expect(await builtNames()).toEqual([]);
    });

    it("ends a build whose session has ended failed, tears its workspace down, and starts no session", async () => {
      const { pendingId, spec } = await leftMidTurn();
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(true);
      expect(await new NodeFileSystem().exists(spec.settingsPath)).toBe(true);
      const after = new FakeBuildAgents({ fs: new NodeFileSystem() });
      pushes = [];

      const second = newHandler({ buildAgents: after });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
      expect(await new NodeFileSystem().exists(dirname(spec.settingsPath))).toBe(false);
      expect(after.opened.filter((opened) => !("attach" in opened))).toEqual([]);
      expect(after.turns).toEqual([]);
      expect(await builtNames()).toEqual([]);
    });

    it("ends a build left in step 3 failed, removing its worktree registration, branch and workspace", async () => {
      const source = await createTmpRepo({ commit: true });
      onTestFinished(() => source.cleanup());
      const onGit = {
        worktree: new GitWorktree(),
        gitState: new FakeGitState({ [source.path]: { kind: "branch", name: "main" } }),
      };
      const { pendingId, spec } = await leftMidTurn(onGit, source.path);
      expect(await worktreeCount(source.path)).toBe(2);
      expect(await flowdeckBranches(source.path)).toHaveLength(1);
      pushes = [];

      const second = newHandler({
        buildAgents: new FakeBuildAgents({ fs: new NodeFileSystem() }),
        ...onGit,
      });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(await worktreeCount(source.path)).toBe(1);
      expect(await flowdeckBranches(source.path)).toEqual([]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
    });

    it("ends a build left in step 3 failed, removing the branch its name gives when its session event names none", async () => {
      const source = await createTmpRepo({ commit: true });
      onTestFinished(() => source.cleanup());
      const onGit = {
        worktree: new GitWorktree(),
        gitState: new FakeGitState({ [source.path]: { kind: "branch", name: "main" } }),
      };
      const { pendingId } = await leftMidTurn(onGit, source.path);
      expect(await flowdeckBranches(source.path)).toHaveLength(1);
      sessionEventsWithoutBranch();

      const second = newHandler({
        buildAgents: new FakeBuildAgents({ fs: new NodeFileSystem() }),
        ...onGit,
      });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(await worktreeCount(source.path)).toBe(1);
      expect(await flowdeckBranches(source.path)).toEqual([]);
    });

    it("ends a build left in step 3 with a worktree per session container failed, removing every worktree", async () => {
      const worktree = new FakeWorktree();
      const twoSessions = sessionsWorkflow([
        { name: "android", repo: repo.path, branch: "main" },
        { name: "ios", repo: repo.path, branch: "main" },
      ]);
      const { pendingId, spec } = await leftMidTurn({ worktree }, repo.path, {}, twoSessions);
      const cut = worktree.calls.map((added) => added.path);
      expect(cut).toEqual([join(spec.workspaceDir, "android"), join(spec.workspaceDir, "ios")]);

      const second = newHandler({
        buildAgents: new FakeBuildAgents({ fs: new NodeFileSystem() }),
        worktree,
      });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(worktree.removed.map((removed) => removed.path)).toEqual(cut);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
    });

    it("ends a build left in step 3 on an existing branch failed, removing its worktree and keeping the branch", async () => {
      const source = await createTmpRepo({ commit: true });
      onTestFinished(() => source.cleanup());
      await git(source.path, "branch", "feat-y");
      const onGit = { worktree: new GitWorktree(), gitState: withFeatY(source.path) };
      const { pendingId, spec } = await leftMidTurn(onGit, source.path, onExistingBranch);
      expect(await git(source.path, "worktree", "list", "--porcelain")).toContain(
        "branch refs/heads/feat-y",
      );
      pushes = [];

      const second = newHandler({
        buildAgents: new FakeBuildAgents({ fs: new NodeFileSystem() }),
        ...onGit,
      });
      await second.reattach();

      await vi.waitFor(() => expect(progress.listPendingBuilds()).toEqual([]), { timeout: 3000 });
      expect(endPush(pendingId)?.progress).toMatchObject({ outcomeLabel: "Failed" });
      expect(await worktreeCount(source.path)).toBe(1);
      expect(await git(source.path, "branch", "--list", "feat-y")).toContain("feat-y");
      expect(await flowdeckBranches(source.path)).toEqual([]);
      expect(await new NodeFileSystem().exists(spec.workspaceDir)).toBe(false);
    });
  });
});
