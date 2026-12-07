import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { layDown, type BuildResult } from "../../../src/core/compiler/build.js";
import {
  emptyReport,
  type BuildAnswer,
  type BuildReport,
} from "../../../src/core/compiler/build-report.js";
import {
  buildInputsSchema,
  buildResumeOf,
  resumeRequest,
  runBuild,
  startBuild,
  stoppedRule,
  type BuildInputs,
  type BuildOrigin,
  type BuildRequest,
  type StartedBuild,
} from "../../../src/core/compiler/build-version.js";
import {
  buildIdentity,
  buildIdentityFile,
  buildIdentitySchema,
} from "../../../src/core/compiler/build-identity.js";
import { manifestNodes } from "../../../src/core/compiler/build-turns.js";
import { containerRoot } from "../../../src/core/compiler/pieces.js";
import { sha256Hex } from "../../../src/core/compiler/hash.js";
import { flowSvg } from "../../../src/core/flow/flow-svg.js";
import { mainFlowOnly } from "../../../src/core/flow/main-flow.js";
import { parseFlow } from "../../../src/core/flow/schema.js";
import { applyShared } from "../../../src/core/compiler/shared.js";
import type { Manifest } from "../../../src/core/compiler/lower.js";
import { verify } from "../../fixtures/verify-build.js";
import { libraryBuildReason } from "../../../src/core/flow/structure.js";
import { markerOf } from "../../../src/core/run/agent-calls.js";
import type { BuildEvent } from "../../../src/core/run/build-progress.js";
import type { PendingBuildEnd } from "../../../src/core/run/build-progress.js";
import { listBuildSummaries } from "../../../src/core/run/workspace-reader.js";
import type { BuildConfig, Flow } from "../../../src/core/flow/schema.js";
import type { BuildAgents } from "../../../src/ports/build-agents.js";
import type { FolderState } from "../../../src/ports/git-state.js";
import type { WorktreeAddOptions } from "../../../src/ports/worktree.js";
import { FakeBuildAgents, type FakeBuildScript } from "../../fakes/fake-build-agents.js";
import { buildVersion } from "../../fixtures/build-version.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeGitState } from "../../fakes/fake-git-state.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import {
  agent,
  agentInstructions,
  branch,
  flow,
  flowSettings,
  onMainFlow,
  output,
  sessionContainer,
  sessionsWorkflow,
  thenWire,
  trigger,
  twoSessionWorkflow,
  wire,
  workspaceContainer,
  canvasPath,
} from "../../fixtures/flow-builders.js";
import { oneSession } from "../../fixtures/one-session.js";

const repo = "/work/carousell-web";
const ticketConfig: BuildConfig = { repo, base: "main" };

const withConfig = (base: Flow, { repo = "", base: branch = "" }: BuildConfig): Flow => ({
  ...base,
  containers: base.containers.map((container) =>
    container.kind === "session" ? { ...container, repo, branch } : container,
  ),
});

const intoSession = (base: Flow, nodes: Flow["nodes"], wires: Flow["wires"] = []): Flow => ({
  ...base,
  nodes: [...base.nodes, ...nodes],
  wires: [...base.wires, ...wires],
  containers: base.containers.map((container) =>
    container.kind === "session"
      ? { ...container, nodes: [...container.nodes, ...nodes.map((node) => node.id)] }
      : container,
  ),
});

const withBuildModel = (base: Flow, buildModel: string): Flow => ({
  ...base,
  settings: { ...flowSettings, buildModel, variables: base.settings.variables },
});

const ticketFlow = (buildConfig: BuildConfig = ticketConfig) =>
  withConfig(
    onMainFlow(
      [agent("p1", { settings: { instructions: `Fix {{ticket}}. ${agentInstructions}` } })],
      [],
    ),
    buildConfig,
  );

const ids = (...values: string[]) => {
  const queue = [...values];
  return () => {
    const next = queue.shift();
    if (next === undefined) throw new Error("no ids left");
    return next;
  };
};

const firstId = "0f3a9c2e-1111-2222-3333-444455556666";
const secondId = "7b1d44aa-1111-2222-3333-444455556666";

const startedAt = 1700;

const sessionName = "fd-build-Ab12Cd34";
const kit = { dir: "/flowdeck-kit", version: "kit-3f9a" };
const settingsFolder = `/flowdeck-home/build-sessions/${sessionName}`;
const settingsPath = `${settingsFolder}/settings.json`;

const step = (number: 1 | 2 | 3 | 4 | 5, status: "running" | "done" | "failed" | "skipped") => ({
  type: "step",
  step: number,
  status,
});

const throughStep4 = [
  step(1, "running"),
  step(1, "done"),
  step(2, "running"),
  step(2, "done"),
  step(3, "running"),
  step(3, "done"),
  step(4, "running"),
  step(4, "done"),
];

const builtSteps = [...throughStep4, step(5, "running"), step(5, "done")];

const failedAtStep5 = (message: string) => [
  ...throughStep4,
  step(5, "running"),
  { ...step(5, "failed"), message },
];

const eventsOf = (progress: FakeBuildProgressStore, pendingId: string) =>
  progress.buildEvents(pendingId).map((stored) => {
    const event: Partial<typeof stored> = { ...stored };
    delete event.seq;
    delete event.at;
    return event;
  });

type StepEvent = Extract<BuildEvent, { type: "step" }>;

const stepsOf = (progress: FakeBuildProgressStore, pendingId: string): Omit<StepEvent, "round">[] =>
  progress
    .buildEvents(pendingId)
    .filter((event): event is StepEvent & { seq: number; at: number } => event.type === "step")
    .map(({ type, step, status, message }) => ({
      type,
      step,
      status,
      ...(message === undefined ? {} : { message }),
    }));

const endsOf = (progress: FakeBuildProgressStore) => {
  const ends: { pendingId: string; end: PendingBuildEnd }[] = [];
  const end = progress.endPendingBuild.bind(progress);
  progress.endPendingBuild = (pendingId, value) => {
    ends.push({ pendingId, end: value });
    end(pendingId, value);
  };
  return ends;
};

const expectWorktreeFailed = (
  progress: FakeBuildProgressStore,
  pendingId: string,
  worktree: { path: string; branch: string; base: string },
  message: string,
) => {
  expect(stepsOf(progress, pendingId)).toEqual([
    step(1, "running"),
    step(1, "done"),
    step(2, "running"),
    step(2, "done"),
  ]);
  expect(eventsOf(progress, pendingId).at(-1)).toEqual({
    type: "worktree",
    status: "failed",
    ...worktree,
    message,
  });
};

const errorMessages = (
  result: Awaited<ReturnType<typeof buildVersion>> | Awaited<ReturnType<typeof startBuild>>,
): string[] => ("errors" in result ? result.errors.map((error) => error.message) : []);

describe("buildVersion", () => {
  let home: string;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "fd-build-version-")));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const setup = (
    options: {
      flows?: Flow[];
      states?: Record<string, FolderState>;
      defaultBranches?: Record<string, string>;
      branches?: string[];
      checkedOut?: Record<string, string>;
      worktree?: FakeWorktree;
      newId?: () => string;
      script?: FakeBuildScript;
      flowIds?: () => string;
    } = {},
  ) => {
    const flows = new FakeFlowStore({ newId: options.flowIds ?? (() => "flow-1") });
    for (const saved of options.flows ?? [ticketFlow()]) flows.save(saved);
    const progress = new FakeBuildProgressStore();
    const fs = new FakeFileSystem();
    const gitState = new FakeGitState(
      options.states ?? { [repo]: { kind: "branch", name: "main" } },
      {
        defaultBranches: options.defaultBranches ?? {},
        branches: { [repo]: options.branches ?? ["main"] },
        checkedOut: { [repo]: options.checkedOut ?? {} },
      },
    );
    const worktree = options.worktree ?? new FakeWorktree();
    const newId = options.newId ?? ids(firstId, secondId);
    const agents = new FakeBuildAgents({
      fs,
      ...(options.script === undefined ? {} : { script: options.script }),
    });
    return {
      flows,
      progress,
      fs,
      gitState,
      worktree,
      agents,
      deps: {
        flows,
        buildProgress: progress,
        fs,
        gitState,
        worktree,
        newId,
        home,
        now: () => startedAt,
        agents,
        kit,
        sessionName: () => sessionName,
        newSessionId: () => "claude-session-1",
        settingsPath,
        guardCommand: "flowdeck-build-guard",
        hookCommand: "flowdeck-hook",
        runLogScript: "flowdeck-run-log",
        workspaceRunScript: "flowdeck-workspace-run",
      },
    };
  };

  const v1 = { flowId: "flow-1", version: 1 };

  const libraryId = "flow-2";

  const libraryNode = (label: string) => ({
    id: "use",
    label: "Library",
    position: { x: 0, y: 0 },
    type: "library",
    settings: { libraryId, label, overrides: {} },
  });

  const nodeLibrary = (label: string): Flow =>
    parseFlow({
      nodes: [trigger("canvas-start"), { ...agent("plan"), label }, output("canvas-stop")],
      wires: [thenWire("canvas-start", "plan"), thenWire("plan", "canvas-stop")],
      containers: [],
      settings: { ...flowSettings, buildModel: "opus" },
    });

  const builtOn = (fs: FakeFileSystem) => listBuildSummaries(fs, home);

  const containersOn = async (fs: FakeFileSystem) =>
    (await builtOn(fs)).flatMap((build) => build.containers);

  const expectNothingDone = async (fs: FakeFileSystem, worktree: FakeWorktree) => {
    expect(await builtOn(fs)).toEqual([]);
    expect(fs.calls.filter((call) => call.method === "writeFile")).toEqual([]);
    expect(worktree.calls).toEqual([]);
  };

  describe("a named build", () => {
    it("makes the workspace under the new id, cuts its worktree there and records the build", async () => {
      const { fs, worktree, deps } = setup();

      const result = await buildVersion(v1, { name: "fix-login", repo, base: "main" }, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const dir = `${home}/workspaces/${firstId}`;
      expect(result.dir).toBe(dir);
      expect(await fs.exists(`${dir}/manifest.json`)).toBe(true);
      expect(worktree.calls).toEqual([
        {
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          create: true,
          path: `${dir}/main`,
        },
      ]);
      expect(result.record).toEqual(
        expect.objectContaining({
          id: firstId,
          hash: result.hash,
          name: "fix-login",
          repo,
          base: "main",
          dir,
          source: v1,
        }),
      );
      expect(result.record).not.toHaveProperty("values");
      expect((await builtOn(fs)).map(({ id, name }) => ({ id, name }))).toEqual([
        { id: firstId, name: "fix-login" },
      ]);
    });

    it("writes the workspace, then cuts the worktree before the build session opens, and records the build last", async () => {
      const seen: { manifest: boolean; opened: number; turns: number; recorded: number }[] = [];
      const base = setup();
      const worktree = new (class extends FakeWorktree {
        override async add(options: WorktreeAddOptions): Promise<void> {
          seen.push({
            manifest: await base.fs.exists(`${home}/workspaces/${firstId}/manifest.json`),
            opened: base.agents.opened.length,
            turns: base.agents.turns.length,
            recorded: (await builtOn(base.fs)).length,
          });
          await super.add(options);
        }
      })();

      const result = await buildVersion(
        v1,
        { name: "fix-login", repo, base: "main" },
        { ...base.deps, worktree },
      );

      expect(result.ok).toBe(true);
      expect(seen).toEqual([{ manifest: true, opened: 0, turns: 0, recorded: 0 }]);
      expect(await builtOn(base.fs)).toHaveLength(1);
    });

    it("leaves no workspace folder, no session and no open row when the worktree cannot be made", async () => {
      const { progress, fs, worktree, agents, deps } = setup({
        worktree: new FakeWorktree({ failWith: "git said no" }),
      });

      await expect(
        buildVersion(v1, { name: "fix-login", repo, base: "main" }, deps),
      ).rejects.toThrow("git said no");

      expect(agents.opened).toEqual([]);
      expect(agents.turns).toEqual([]);
      expect(await builtOn(fs)).toEqual([]);
      expect(progress.listPendingBuilds()).toEqual([]);
      expect(await fs.exists(`${home}/workspaces/${firstId}/manifest.json`)).toBe(false);
      expect(worktree.removed).toEqual([]);
    });

    it("removes the worktree it cut and the workspace folder when build.json cannot be written", async () => {
      const base = setup();
      const dir = `${home}/workspaces/${firstId}`;
      const writeFile = base.fs.writeFile.bind(base.fs);
      base.fs.writeFile = async (path, content) => {
        if (path === `${dir}/${buildIdentityFile}`) throw new Error("disk full");
        await writeFile(path, content);
      };

      await expect(
        buildVersion(v1, { name: "fix-login", repo, base: "main" }, base.deps),
      ).rejects.toThrow("disk full");

      expect(base.worktree.removed).toEqual([
        {
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          create: true,
          path: `${dir}/main`,
        },
      ]);
      expect(await base.fs.exists(`${dir}/manifest.json`)).toBe(false);
    });

    it("leaves no build.json when the build is stopped while writing it", async () => {
      const base = setup();
      const dir = `${home}/workspaces/${firstId}`;
      const stopping = new AbortController();
      let identityWritten = false;
      const writeFile = base.fs.writeFile.bind(base.fs);
      base.fs.writeFile = async (path, content) => {
        await writeFile(path, content);
        if (path === `${dir}/${buildIdentityFile}`) {
          identityWritten = true;
          stopping.abort();
        }
      };

      const result = await buildVersion(
        v1,
        { name: "fix-login", repo, base: "main" },
        { ...base.deps, signal: stopping.signal },
      );

      expect(result.ok).toBe(false);
      expect(identityWritten).toBe(true);
      expect(await base.fs.exists(`${dir}/${buildIdentityFile}`)).toBe(false);
    });

    it("builds one version as two named builds with their own workspaces and worktrees", async () => {
      const { worktree, fs, deps } = setup();

      const a = await buildVersion(v1, { name: "a", repo }, deps);
      const b = await buildVersion(v1, { name: "b", repo }, deps);

      if (!a.ok || !b.ok) throw new Error("build failed");
      expect(a.dir).toBe(`${home}/workspaces/${firstId}`);
      expect(b.dir).toBe(`${home}/workspaces/${secondId}`);
      expect(worktree.calls.map(({ branch, path }) => ({ branch, path }))).toEqual([
        {
          branch: "flowdeck/a-0f3a9c2e",
          path: `${home}/workspaces/${firstId}/main`,
        },
        {
          branch: "flowdeck/b-7b1d44aa",
          path: `${home}/workspaces/${secondId}/main`,
        },
      ]);
      expect((await builtOn(fs)).map(({ id, name }) => ({ id, name }))).toEqual([
        { id: firstId, name: "a" },
        { id: secondId, name: "b" },
      ]);
    });

    it("makes two builds of one blueprint into two workspaces that name no blueprint, keeping its id on the build rows", async () => {
      const blueprintName = "Login Fixer";
      const { fs, flows, deps } = setup({ flows: [], flowIds: () => "flow-abc" });
      const saved = flows.save(ticketFlow(), { name: blueprintName });

      const a = await buildVersion(saved, { name: "a", repo }, deps);
      const b = await buildVersion(saved, { name: "b", repo }, deps);

      if (!a.ok || !b.ok) throw new Error("build failed");
      expect(a.dir).not.toBe(b.dir);
      for (const dir of [a.dir, b.dir]) {
        const paths = await fs.list(dir);
        expect(paths).toContain("manifest.json");
        for (const path of paths) {
          const content = await fs.readFile(`${dir}/${path}`);
          expect(content, path).not.toContain("flow-abc");
          expect(content, path).not.toContain(blueprintName);
        }
      }
      expect([a.record.source, b.record.source]).toEqual([
        { flowId: "flow-abc", version: saved.version },
        { flowId: "flow-abc", version: saved.version },
      ]);
    });

    it("takes a name again once the build that had it is deleted", async () => {
      const { fs, deps } = setup();
      const first = await buildVersion(v1, { name: "fix-login", repo }, deps);
      if (!first.ok) throw new Error("build failed");
      await fs.removeTree(first.dir);

      const again = await buildVersion(v1, { name: "fix-login", repo }, deps);

      expect(again.ok).toBe(true);
      expect((await builtOn(fs)).map(({ id, name }) => ({ id, name }))).toEqual([
        { id: secondId, name: "fix-login" },
      ]);
    });

    describe("never collecting variable values", () => {
      const shipFlow = () =>
        withConfig(
          onMainFlow(
            [branch("decide", "ship"), agent("release"), agent("hold")],
            [wire("decide", "true", "release", "in"), wire("decide", "false", "hold", "in")],
          ),
          ticketConfig,
        );

      const unsetFlow = () =>
        withConfig(
          onMainFlow(
            [
              agent("p1", {
                settings: { instructions: `Fix {{ticket}} for {{reviewer}}. ${agentInstructions}` },
              }),
            ],
            [],
          ),
          ticketConfig,
        );

      const builtManifest = async (built: Flow) => {
        const { fs, deps } = setup({ flows: [built] });
        const result = await buildVersion(v1, { name: "fix-login", repo }, deps);
        if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
        return {
          result,
          manifest: JSON.parse(await fs.readFile(`${result.dir}/manifest.json`)) as Manifest,
        };
      };

      it("builds a blueprint whose Mandatory text variables have no value", async () => {
        const { manifest } = await builtManifest(unsetFlow());

        expect(manifest.settings?.variables).toEqual([
          { name: "ticket", type: "text", options: [], mode: "mandatory", role: "internal" },
          { name: "reviewer", type: "text", options: [], mode: "mandatory", role: "internal" },
        ]);
      });

      it("writes no values into the manifest, not even a true/false default", async () => {
        const { manifest } = await builtManifest(shipFlow());

        expect(manifest).not.toHaveProperty("values");
        expect(manifest.settings?.variables).toEqual([
          { name: "ship", type: "true/false", options: [], mode: "mandatory", role: "internal" },
        ]);
      });

      it("keeps each {{name}} literal in the agent draft", async () => {
        const { fs, deps } = setup({ flows: [unsetFlow()] });
        const result = await buildVersion(v1, { name: "fix-login", repo }, deps);
        if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
        const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
        const file = oneSession(manifest).nodes.find((node) => node.id === "p1")?.file ?? "";

        expect(await fs.readFile(`${result.dir}/${file}`)).toContain(
          "Fix {{ticket}} for {{reviewer}}.",
        );
      });

      it("records no values with the build", async () => {
        const { result } = await builtManifest(unsetFlow());

        expect(result.record).not.toHaveProperty("values");
      });

      it("takes no values in its request", () => {
        expectTypeOf<BuildRequest>().not.toHaveProperty("values");
        expectTypeOf<BuildInputs>().not.toHaveProperty("values");
      });
    });
  });

  describe("startBuild", () => {
    const request = { name: "fix-login", repo, base: "main" };

    const savedV1 = (flows: FakeFlowStore) => {
      const saved = flows.load(v1);
      if (saved === null) throw new Error("nothing saved");
      const origin: BuildOrigin = {
        source: v1,
        blueprint: { name: saved.name, version: saved.version },
      };
      return { flow: saved.flow, origin };
    };

    it("reserves the name and returns at once, before anything is laid down", async () => {
      const { progress, flows, fs, worktree, deps } = setup();
      const { flow: saved, origin } = savedV1(flows);

      const started = await startBuild(saved, request, deps, origin);

      expect(started).toEqual({
        kind: "started",
        pendingId: expect.any(String),
        flow: mainFlowOnly(saved),
      });
      if (!("kind" in started)) throw new Error("not started");
      expect(progress.listPendingBuilds()).toEqual([
        expect.objectContaining({
          id: started.pendingId,
          flowId: "flow-1",
          version: 1,
          name: "fix-login",
          startedAt,
        }),
      ]);
      expect(progress.buildEvents(started.pendingId)).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("reserves a flow given as a file under its build name, as version 1", async () => {
      const { progress, deps } = setup();

      await startBuild(ticketFlow(), request, deps);

      expect(progress.listPendingBuilds()).toEqual([
        expect.objectContaining({ flowId: "file:fix-login", version: 1, name: "fix-login" }),
      ]);
    });

    it("refuses a name an open build holds, naming it, and reserves nothing", async () => {
      const { progress, flows, fs, worktree, deps } = setup();
      progress.startPendingBuild({
        flowId: "flow-2",
        version: 1,
        name: "fix-login",
        origin: {},
        startedAt: 1,
      });
      const { flow: saved, origin } = savedV1(flows);

      const result = await startBuild(saved, request, deps, origin);

      expect(result).toEqual({ ok: false, errors: [expect.anything()] });
      expect(errorMessages(result).join("\n")).toContain("fix-login");
      expect(progress.listPendingBuilds()).toHaveLength(1);
      await expectNothingDone(fs, worktree);
    });

    it("refuses a name an open build holds before reading the repo, even a missing one", async () => {
      const { progress, flows, gitState, deps } = setup({ states: {} });
      progress.startPendingBuild({
        flowId: "flow-2",
        version: 1,
        name: "fix-login",
        origin: {},
        startedAt: 1,
      });
      const { flow: saved, origin } = savedV1(flows);

      const result = await startBuild(saved, request, deps, origin);

      expect(errorMessages(result)).toEqual(["A build named fix-login is already building."]);
      expect(gitState.reads).toEqual([]);
    });

    it("starts a blueprint already building under another name, and still refuses that name", async () => {
      const { progress, flows, deps } = setup();
      progress.startPendingBuild({
        flowId: "flow-1",
        version: 1,
        name: "other",
        origin: {},
        startedAt: 1,
      });
      const { flow: saved, origin } = savedV1(flows);

      const result = await startBuild(saved, request, deps, origin);
      const again = await startBuild(saved, { ...request, name: "other" }, deps, origin);

      expect(result).toEqual({
        kind: "started",
        pendingId: expect.any(String),
        flow: expect.any(Object),
      });
      expect(errorMessages(again)).toEqual(["A build named other is already building."]);
      expect(progress.listPendingBuilds().map((pending) => pending.name)).toEqual([
        "other",
        "fix-login",
      ]);
    });

    it("starts a blueprint whose stored session still names a connector, looking nothing up", async () => {
      const { progress, deps } = setup();
      const withConnector = {
        ...ticketFlow(),
        session: { connectors: ["jira"] },
      } as Flow;

      const result = await startBuild(withConnector, request, deps);

      expect(errorMessages(result)).toEqual([]);
      expect(result).toEqual({
        kind: "started",
        pendingId: expect.any(String),
        flow: expect.any(Object),
      });
      expect(progress.listPendingBuilds()).toHaveLength(1);
    });

    it("refuses a name that is not kebab-case before reserving anything", async () => {
      const { progress, flows, fs, worktree, deps } = setup();
      const { flow: saved, origin } = savedV1(flows);

      const result = await startBuild(saved, { ...request, name: "Fix-Login" }, deps, origin);

      expect(result).toEqual({ ok: false, errors: [expect.anything()] });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("refuses an Agent with blank instructions, naming the node, and reserves nothing", async () => {
      const { progress, fs, worktree, deps } = setup();
      const blankAgent = withConfig(
        onMainFlow([agent("a1", { settings: { instructions: "  " } })], []),
        ticketConfig,
      );

      const result = await startBuild(blankAgent, request, deps);

      expect(result).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: "required-settings", node: "a1" })],
      });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    const savedWithInstructions = (length: number) => {
      const saved = withConfig(
        onMainFlow([agent("a1", { settings: { instructions: "x".repeat(length) } })], []),
        ticketConfig,
      );
      const { progress, flows, fs, worktree, deps } = setup({ flows: [saved] });
      return { progress, fs, worktree, deps, ...savedV1(flows) };
    };

    it("refuses a saved blueprint whose Agent has 199 characters of instructions, and reserves nothing", async () => {
      const { progress, fs, worktree, deps, flow: saved, origin } = savedWithInstructions(199);

      const result = await startBuild(saved, request, deps, origin);

      expect(result).toEqual({
        ok: false,
        errors: [
          expect.objectContaining({
            rule: "required-settings",
            node: "a1",
            field: "instructions",
            message: expect.stringContaining("200") as string,
          }),
        ],
      });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("starts a saved blueprint whose Agent has 200 characters of instructions", async () => {
      const { progress, deps, flow: saved, origin } = savedWithInstructions(200);

      const result = await startBuild(saved, request, deps, origin);

      expect(errorMessages(result)).toEqual([]);
      expect(progress.listPendingBuilds()).toHaveLength(1);
    });

    const connectedSessions = (...pairs: [string, string][]): Flow => ({
      ...twoSessionWorkflow(),
      connections: pairs.map((between, index) => ({ id: `c${index + 1}`, between })),
    });

    const sessionRepos: Record<string, FolderState> = {
      "/repos/android": { kind: "branch", name: "main" },
      "/repos/ios": { kind: "branch", name: "develop" },
    };

    it("starts a build whose sessions are connected once", async () => {
      const { deps } = setup({ states: sessionRepos });

      const started = await startBuild(
        connectedSessions(["session-1", "session-2"]),
        request,
        deps,
      );

      expect(started).toEqual({
        kind: "started",
        pendingId: expect.any(String),
        flow: expect.any(Object),
      });
    });

    it.each<[string, [string, string][]]>([
      ["a connection from a session to the workspace", [["session-1", "workspace-1"]]],
      ["a connection from the workspace to a session", [["workspace-1", "session-1"]]],
      ["a connection from a session to a node", [["session-1", "session-2-start"]]],
      ["a connection from a session to an unknown id", [["session-1", "missing"]]],
      ["a connection from a session to itself", [["session-1", "session-1"]]],
      [
        "a second connection between the same pair",
        [
          ["session-1", "session-2"],
          ["session-1", "session-2"],
        ],
      ],
      [
        "the reversed connection after the first",
        [
          ["session-1", "session-2"],
          ["session-2", "session-1"],
        ],
      ],
    ])("refuses %s and reserves nothing", async (_label, pairs) => {
      const { progress, fs, worktree, deps } = setup({ states: sessionRepos });

      const result = await startBuild(connectedSessions(...pairs), request, deps);

      expect(result).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: "session-connections" })],
      });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    const answers: BuildAnswer[] = [
      { nodeId: "p1", text: "Which ticket tracker?", answer: "Jira, project FD." },
    ];

    const withRequest = (origin: BuildOrigin): BuildOrigin => ({
      ...origin,
      request: {
        repo: request.repo,
        base: request.base,
        buildModel: "claude-haiku-4-5",
        answers,
      },
    });

    const requestOf = (
      name: string,
      { repo, base, branch, buildModel, answers: given }: BuildInputs,
    ): BuildRequest => ({
      name,
      ...(repo === undefined ? {} : { repo }),
      ...(base === undefined ? {} : { base }),
      ...(branch === undefined ? {} : { branch }),
      ...(buildModel === undefined ? {} : { buildModel }),
      ...(given === undefined ? {} : { answers: given }),
    });

    it("keeps the build's inputs in the pending row's origin", async () => {
      const { progress, flows, deps } = setup();
      const { flow: saved, origin } = savedV1(flows);
      const kept = withRequest(origin);

      await startBuild(saved, { ...request, answers }, deps, kept);

      expect(progress.listPendingBuilds()).toEqual([expect.objectContaining({ origin: kept })]);
    });

    it("checks the branch again when rebuilding from the kept inputs with answers", async () => {
      const { progress, flows, fs, worktree, deps } = setup({
        branches: ["main", "flowdeck/fix-login"],
      });
      const { flow: saved, origin } = savedV1(flows);
      const kept = buildInputsSchema.parse({
        ...withRequest(origin).request,
        branch: { mode: "new", name: "flowdeck/fix-login", base: "main" },
      });

      const result = await startBuild(saved, requestOf(request.name, kept), deps, {
        ...origin,
        request: kept,
      });

      expect(result).toEqual({
        ok: false,
        errors: [
          {
            rule: "build-branch",
            message:
              "Branch flowdeck/fix-login already exists. Pick another name, or choose Existing branch.",
          },
        ],
      });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("lays down the same manifest and hash whether or not the origin keeps the inputs", async () => {
      const built = async (withInputs: boolean) => {
        const t = setup();
        const { flow: saved, origin } = savedV1(t.flows);
        const given = withInputs ? withRequest(origin) : origin;
        const pending = await startBuild(saved, request, t.deps, given);
        if (!("kind" in pending)) throw new Error(errorMessages(pending).join("; "));
        const result = await runBuild(pending, saved, request, t.deps, given);
        if (!result.ok) throw new Error("build failed");
        return {
          hash: result.hash,
          manifest: await t.fs.readFile(`${result.dir}/manifest.json`),
        };
      };

      const plain = await built(false);
      const kept = await built(true);

      expect(kept).toEqual(plain);
      expect(JSON.parse(kept.manifest)).not.toHaveProperty("request");
    });
  });

  describe("runBuild", () => {
    const request = { name: "fix-login", repo, base: "main" };

    const started = async (base: ReturnType<typeof setup>): Promise<StartedBuild> => {
      const result = base.progress.startPendingBuild({
        flowId: "file:fix-login",
        version: 1,
        name: "fix-login",
        origin: {},
        startedAt,
      });
      if (result.kind !== "started") throw new Error("pending build not started");
      return result;
    };

    it("runs all five steps and ends the build built", async () => {
      const base = setup();
      const ends = endsOf(base.progress);
      const observed: { pendingId: string; event: BuildEvent }[] = [];
      const deps = {
        ...base.deps,
        onEvent: (pendingId: string, event: BuildEvent) => observed.push({ pendingId, event }),
      };
      const pending = await started(base);

      const result = await runBuild(pending, ticketFlow(), request, deps);

      expect(stepsOf(base.progress, pending.pendingId)).toEqual(builtSteps);
      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(observed.map(({ event }) => event)).toEqual(
        eventsOf(base.progress, pending.pendingId),
      );
      expect(new Set(observed.map(({ pendingId }) => pendingId))).toEqual(
        new Set([pending.pendingId]),
      );
      expect(ends).toEqual([
        {
          pendingId: pending.pendingId,
          end: expect.objectContaining({ outcome: "built", buildId: firstId, endedAt: startedAt }),
        },
      ]);
      expect((await builtOn(base.fs)).map((build) => build.id)).toEqual([firstId]);
      expect(base.progress.listPendingBuilds()).toEqual([]);
    });

    describe("a Start → one Agent → Stop flow", () => {
      const minimal = () =>
        sessionsWorkflow([{ name: "main", repo, branch: "main", members: ["Plan"] }]);

      const builtMinimal = async () => {
        const base = setup({ flows: [minimal()] });
        const pending = await started(base);
        const result = await runBuild(pending, minimal(), request, base.deps);
        if (!("ok" in result) || !result.ok) {
          throw new Error(`build failed: ${JSON.stringify(result)}`);
        }
        return { base, result, dir: `${home}/workspaces/${firstId}` };
      };

      it("builds flow data that names its Agent, and cuts one worktree at the workspace root", async () => {
        const { base, dir } = await builtMinimal();

        expect(await base.fs.exists(`${dir}/flow.json`)).toBe(true);
        const data = JSON.parse(await base.fs.readFile(`${dir}/flow.json`)) as {
          steps: { node: string }[];
        };
        expect(data.steps.map((entry) => entry.node)).toContain("session-1-plan");
        expect(base.worktree.calls.map((call) => call.path)).toEqual([`${dir}/main`]);
      });

      it("leaves an empty runs/ folder that the build's check does not verify", async () => {
        const { base, result, dir } = await builtMinimal();

        expect(await base.fs.exists(`${dir}/runs`)).toBe(true);
        expect(await base.fs.list(`${dir}/runs`)).toEqual([]);
        expect(await verify(result.dir, result.hash, { fs: base.fs })).toEqual({ ok: true });
      });
    });

    it("cuts the worktree once step 2 is laid down, before step 3, and ends the build only once it is recorded", async () => {
      const base = setup();
      const pending = await started(base);
      const stepsAtAdd: Omit<StepEvent, "round">[][] = [];
      const add = base.worktree.add.bind(base.worktree);
      base.worktree.add = async (options) => {
        stepsAtAdd.push(stepsOf(base.progress, pending.pendingId));
        await add(options);
      };
      const seen: Promise<{ worktrees: number; recorded: number }>[] = [];
      const end = base.progress.endPendingBuild.bind(base.progress);
      base.progress.endPendingBuild = (pendingId, value) => {
        const worktrees = base.worktree.calls.length;
        seen.push(builtOn(base.fs).then((built) => ({ worktrees, recorded: built.length })));
        end(pendingId, value);
      };

      await runBuild(pending, ticketFlow(), request, base.deps);

      expect(stepsAtAdd).toHaveLength(1);
      expect(stepsAtAdd[0]?.some((event) => event.step >= 3)).toBe(false);
      expect(stepsAtAdd[0]).toContainEqual(step(2, "running"));
      expect(await Promise.all(seen)).toEqual([{ worktrees: 1, recorded: 1 }]);
    });

    it("fails step 2 on a throw while laying down, ending the build failed and keeping its events", async () => {
      const base = setup();
      const ends = endsOf(base.progress);
      const deps = {
        ...base.deps,
        kit: {
          dir: kit.dir,
          get version(): string {
            throw new Error("keychain locked");
          },
        },
      };
      const pending = await started(base);

      await expect(runBuild(pending, ticketFlow(), request, deps)).rejects.toThrow(
        "keychain locked",
      );

      expect(stepsOf(base.progress, pending.pendingId)).toEqual([
        step(1, "running"),
        step(1, "done"),
        step(2, "running"),
        { ...step(2, "failed"), message: "keychain locked" },
      ]);
      expect(ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
      expect(base.worktree.calls).toEqual([]);
      expect(await builtOn(base.fs)).toEqual([]);
    });

    const cutAt = () => ({
      path: `${home}/workspaces/${firstId}/main`,
      repo,
      branch: "flowdeck/fix-login-0f3a9c2e",
      base: "main",
      branchCreated: true,
    });

    it("records the worktree it cut, after step 2 is done and before the session", async () => {
      const base = setup();
      const pending = await started(base);

      await runBuild(pending, ticketFlow(), request, base.deps);

      const events = eventsOf(base.progress, pending.pendingId);
      const worktree = events.findIndex((event) => event.type === "worktree");
      expect(events[worktree]).toEqual({ type: "worktree", status: "done", ...cutAt() });
      expect(events.filter((event) => event.type === "worktree")).toHaveLength(1);
      expect(worktree).toBeGreaterThan(
        events.findIndex(
          (event) => event.type === "step" && event.step === 2 && event.status === "done",
        ),
      );
      expect(worktree).toBeLessThan(events.findIndex((event) => event.type === "session"));
    });

    it.each(["haiku", "opus"])(
      "records and opens the session with the blueprint's build model %s",
      async (buildModel) => {
        const base = setup();
        const pending = await started(base);

        await runBuild(pending, withBuildModel(ticketFlow(), buildModel), request, base.deps);

        expect(
          eventsOf(base.progress, pending.pendingId).find((event) => event.type === "session"),
        ).toEqual(expect.objectContaining({ type: "session", model: buildModel }));
        expect(base.agents.opened.map((spec) => spec.model)).toEqual([buildModel]);
      },
    );

    it.each(["sonnet", "opus"])(
      "records and opens the session with the request's build model over the blueprint's %s",
      async (blueprintModel) => {
        const base = setup();
        const pending = await started(base);
        const blueprint = withBuildModel(ticketFlow(), blueprintModel);

        await runBuild(pending, blueprint, { ...request, buildModel: "haiku" }, base.deps);

        expect(
          eventsOf(base.progress, pending.pendingId).find((event) => event.type === "session"),
        ).toEqual(expect.objectContaining({ model: "haiku" }));
        expect(base.agents.opened.map((spec) => spec.model)).toEqual(["haiku"]);
      },
    );

    it("fails the worktree sub-step with git's message when the worktree cannot be cut, keeping step 2 done, opening no session, removing the workspace and keeping the report", async () => {
      const base = setup({ worktree: new FakeWorktree({ failWith: "git said no" }) });
      const ends = endsOf(base.progress);
      const pending = await started(base);

      await expect(runBuild(pending, ticketFlow(), request, base.deps)).rejects.toThrow(
        "git said no",
      );

      expectWorktreeFailed(base.progress, pending.pendingId, cutAt(), "git said no");
      expect(base.agents.opened).toEqual([]);
      expect(base.progress.listPendingBuilds()).toEqual([]);
      expect(ends).toEqual([
        {
          pendingId: pending.pendingId,
          end: expect.objectContaining({
            outcome: "failed",
            endedAt: startedAt,
            report: emptyReport(),
          }),
        },
      ]);
      expect(await base.fs.exists(`${home}/workspaces/${firstId}/manifest.json`)).toBe(false);
      expect(await builtOn(base.fs)).toEqual([]);
      expect(base.worktree.removed).toEqual([]);
    });

    it("records a refused lay-down's problems on the failed step", async () => {
      const base = setup();
      const blankAgent = withConfig(
        onMainFlow([agent("a1", { settings: { instructions: "  " } })], []),
        ticketConfig,
      );
      const pending = await started(base);

      const result = await runBuild(pending, blankAgent, request, base.deps);

      if (result.ok) throw new Error("built an Agent with blank instructions");
      expect(result.errors).not.toEqual([]);
      expect(eventsOf(base.progress, pending.pendingId).at(-1)).toEqual({
        type: "step",
        step: 2,
        status: "failed",
        message: result.errors.map((error) => error.message).join("\n"),
      });
    });

    it("records git's message on the failed worktree sub-step, not on step 2", async () => {
      const base = setup({ worktree: new FakeWorktree({ failWith: "git said no" }) });
      const pending = await started(base);

      await runBuild(pending, ticketFlow(), request, base.deps).catch(() => undefined);

      expect(eventsOf(base.progress, pending.pendingId).at(-1)).toEqual({
        type: "worktree",
        status: "failed",
        ...cutAt(),
        message: "git said no",
      });
      expect(
        stepsOf(base.progress, pending.pendingId).filter((event) => event.status === "failed"),
      ).toEqual([]);
    });

    it("fails step 5 when build.json cannot be written, removing the worktree it cut", async () => {
      const base = setup();
      const ends = endsOf(base.progress);
      const dir = `${home}/workspaces/${firstId}`;
      const writeFile = base.fs.writeFile.bind(base.fs);
      base.fs.writeFile = async (path, content) => {
        if (path === `${dir}/${buildIdentityFile}`) throw new Error("disk full");
        await writeFile(path, content);
      };
      const pending = await started(base);

      await expect(runBuild(pending, ticketFlow(), request, base.deps)).rejects.toThrow(
        "disk full",
      );

      expect(stepsOf(base.progress, pending.pendingId)).toEqual(failedAtStep5("disk full"));
      expect(ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
      expect(base.worktree.removed).toEqual([
        {
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          create: true,
          path: `${dir}/main`,
        },
      ]);
      expect(await base.fs.exists(`${dir}/manifest.json`)).toBe(false);
    });

    it("releases the name of a failed build, keeping its events", async () => {
      const base = setup({ worktree: new FakeWorktree({ failWith: "git said no" }) });
      const pending = await started(base);
      await runBuild(pending, ticketFlow(), request, base.deps).catch(() => undefined);

      const again = await startBuild(ticketFlow(), request, base.deps);

      expect(again).toEqual({
        kind: "started",
        pendingId: expect.any(String),
        flow: expect.any(Object),
      });
      expectWorktreeFailed(base.progress, pending.pendingId, cutAt(), "git said no");
    });
  });

  describe("runBuild through the build agents", () => {
    const request = { name: "fix-login", repo, base: "main" };
    const dir = () => `${home}/workspaces/${firstId}`;

    const labelled = <T extends { label: string }>(node: T, label: string): T => ({
      ...node,
      label,
    });

    const agentsFlow = (buildConfig: BuildConfig = ticketConfig): Flow =>
      withConfig(
        onMainFlow(
          [
            labelled(
              agent("p1", { settings: { instructions: `Fix {{ticket}}. ${agentInstructions}` } }),
              "Draft the fix",
            ),
            labelled(agent("a"), "Review the fix"),
            labelled(agent("b"), "Review the fix again"),
          ],
          [thenWire("p1", "a"), thenWire("a", "b")],
        ),
        buildConfig,
      );

    const pieceOf = async (nodeId: string): Promise<string> => {
      const laid = await layDown(agentsFlow(), {
        home,
        workspace: {
          id: firstId,
          name: request.name,
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          branchCreated: true,
          runLogScript: "flowdeck-run-log",
          workspaceRunScript: "flowdeck-workspace-run",
        },
      });
      if (!laid.ok) throw new Error("the flow does not lay down");
      const manifest = JSON.parse(
        laid.files.find((file) => file.path === "manifest.json")?.content ?? "{}",
      ) as Manifest;
      const file = oneSession(manifest).nodes.find((node) => node.id === nodeId)?.file;
      if (file === undefined) throw new Error(`no piece for ${nodeId}`);
      return file;
    };

    const isWriteTurn = (text: string) => text.includes("flowdeck-build:piece-auditor");
    const isAuditTurn = (text: string) => text.includes("flowdeck-build:handoff-auditor");
    const piecesNamed = (text: string) =>
      text
        .split("\n")
        .map(markerOf)
        .flatMap((marker) => ("piece" in marker ? [marker.piece] : []));

    const traced = (
      options: {
        script?: FakeBuildScript;
        afterAudit?: BuildReport["questions"];
        signal?: AbortSignal;
      } = {},
    ) => {
      const base = setup({
        flows: [agentsFlow()],
        ...(options.script === undefined ? {} : { script: options.script }),
      });
      const timeline: string[] = [];
      const fake = base.agents;
      const agents: BuildAgents = {
        open: async (spec) => {
          timeline.push("open");
          await fake.open(spec);
        },
        turn: async (name, text, onCall) => {
          timeline.push(isAuditTurn(text) ? "audit turn" : "write turn");
          const result = await fake.turn(name, text, onCall);
          if (isAuditTurn(text) && options.afterAudit !== undefined) {
            const report: BuildReport = { ...emptyReport(), questions: options.afterAudit };
            await base.fs.writeFile(`${dir()}/build-report.json`, JSON.stringify(report));
          }
          return result;
        },
        alive: (name) => fake.alive(name),
        close: async (name) => {
          timeline.push("close");
          await fake.close(name);
        },
      };
      const writeFile = base.fs.writeFile.bind(base.fs);
      base.fs.writeFile = async (path, content) => {
        if (path === `${dir()}/manifest.json`) timeline.push("write manifest.json");
        if (path === `${dir()}/${buildIdentityFile}`) timeline.push("write build.json");
        await writeFile(path, content);
      };
      const add = base.worktree.add.bind(base.worktree);
      base.worktree.add = async (worktreeOptions) => {
        timeline.push("worktree.add");
        await add(worktreeOptions);
      };
      const ends = endsOf(base.progress);
      const end = base.progress.endPendingBuild.bind(base.progress);
      base.progress.endPendingBuild = (pendingId, value) => {
        timeline.push(`end ${value.outcome}`);
        end(pendingId, value);
      };
      const onEvent = (_pendingId: string, event: BuildEvent) => {
        if (event.type === "step") timeline.push(`step ${event.step} ${event.status}`);
        if (event.type === "session") timeline.push(`session ${event.name}`);
        if (event.type === "component") timeline.push(`component ${event.path} ${event.status}`);
      };
      const deps = {
        ...base.deps,
        agents,
        onEvent,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      };
      const run = async (source: Flow = agentsFlow(), given: BuildRequest = request) => {
        const pending = base.progress.startPendingBuild({
          flowId: "file:fix-login",
          version: 1,
          name: request.name,
          origin: {},
          startedAt,
        });
        if (pending.kind !== "started") throw new Error("pending build not started");
        const result = await runBuild(pending, source, given, deps).catch(
          (error: unknown) => error,
        );
        return { pending, result };
      };
      return { ...base, fake, timeline, ends, deps, run };
    };

    const expectInOrder = (timeline: readonly string[], expected: readonly string[]) => {
      let from = 0;
      for (const entry of expected) {
        const at = timeline.indexOf(entry, from);
        expect(
          at,
          `"${entry}" at or after ${from} in ${JSON.stringify(timeline)}`,
        ).toBeGreaterThanOrEqual(from);
        from = at + 1;
      }
    };

    const isBuilt = (result: unknown): result is Extract<BuildResult, { ok: true }> =>
      typeof result === "object" && result !== null && "ok" in result && result.ok === true;

    const writeTurns = (fake: FakeBuildAgents) =>
      fake.turns.filter((turn) => isWriteTurn(turn.text));

    const expectSettingsGone = async (t: ReturnType<typeof traced>) => {
      const writes = t.fs.calls.filter((call) => call.method === "writeFile");
      expect(writes.map((call) => call.path)).toContain(settingsPath);
      expect(await t.fs.exists(settingsFolder)).toBe(false);
    };

    const cut = () => ({
      repo,
      base: "main",
      branch: "flowdeck/fix-login-0f3a9c2e",
      create: true,
      path: `${dir()}/main`,
    });

    const expectTornDown = async (t: ReturnType<typeof traced>) => {
      expect(t.fake.closed).toEqual([sessionName]);
      expect(await t.fs.exists(`${dir()}/manifest.json`)).toBe(false);
      expect(t.worktree.calls).toEqual([cut()]);
      expect(t.worktree.removed).toEqual([cut()]);
      expect(await builtOn(t.fs)).toEqual([]);
      await expectSettingsGone(t);
    };

    it("lays down, cuts the worktree, opens the session, writes, audits, checks, locks, records, closes, then ends built", async () => {
      const t = traced();
      const pieceA = await pieceOf("a");

      const { result } = await t.run();

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expectInOrder(t.timeline, [
        "step 1 running",
        "step 1 done",
        "step 2 running",
        "write manifest.json",
        "worktree.add",
        "open",
        "step 3 running",
        "write turn",
        `component ${pieceA} running`,
        `component ${pieceA} done`,
        "step 3 done",
        "step 4 running",
        "audit turn",
        "step 4 done",
        "step 5 running",
        "write manifest.json",
        "write build.json",
        "close",
        "end built",
      ]);
      expect(t.timeline.filter((entry) => entry === "worktree.add")).toHaveLength(1);
      expect(t.timeline.indexOf("step 2 done")).toBeLessThan(t.timeline.indexOf("open"));
      expect(t.timeline.indexOf(`session ${sessionName}`)).toBeLessThan(t.timeline.indexOf("open"));
      await expectSettingsGone(t);
    });

    it("locks a byte-identical copy of every container plugin, made from the files the build agents left", async () => {
      const t = traced();
      const pieceA = await pieceOf("a");

      const { result } = await t.run();

      if (!isBuilt(result)) throw new Error(`build failed: ${JSON.stringify(result)}`);
      const manifest = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest;
      const files = new Map(
        await Promise.all(
          (await t.fs.list(dir())).map(
            async (path) => [path, await t.fs.readFile(`${dir()}/${path}`)] as const,
          ),
        ),
      );
      const recorded = result.record.files.map((file) => file.path);
      const copyOf = (container: Manifest["containers"][number], source: string) =>
        `.claude/skills/${container.prefix}/${source.slice(`${containerRoot(container)}/plugin/`.length)}`;
      expect(manifest.containers.map((container) => container.kind)).toEqual([
        "workspace",
        "session",
      ]);
      for (const container of manifest.containers) {
        const sources = [...files.keys()].filter(
          (path) =>
            path.startsWith(`${containerRoot(container)}/plugin/`) &&
            !path.startsWith(`${containerRoot(container)}/plugin/hooks/`),
        );
        expect(sources.length).toBeGreaterThan(0);
        for (const source of sources) {
          const copy = copyOf(container, source);
          expect(files.get(copy) === files.get(source), copy).toBe(true);
          expect(Object.hasOwn(manifest.files, copy), copy).toBe(true);
          expect(recorded).toContain(copy);
        }
      }
      const session = manifest.containers.find((container) => container.kind === "session");
      if (session === undefined) throw new Error("no session container");
      const pieceCopy = copyOf(session, pieceA);
      expect(files.get(pieceCopy)).toContain("Filled by the fake build agents.");

      expect(await verify(result.dir, result.hash, { fs: t.fs })).toEqual({ ok: true });
      await t.fs.writeFile(`${dir()}/${pieceCopy}`, "Changed by hand.");
      expect(await verify(result.dir, result.hash, { fs: t.fs })).toEqual({
        ok: false,
        problems: [{ path: pieceCopy, problem: "changed" }],
      });
    });

    it("leaves a seeded repository's files in the worktree untouched and out of the build", async () => {
      const t = traced();
      const worktreeDir = `${dir()}/main`;
      const seeded = {
        [`${worktreeDir}/README.md`]: "@unfilled: the repo's own placeholder\n\nRepo notes.\n",
        [`${worktreeDir}/assets/logo.png`]: String.fromCharCode(0x89, 0x50, 0xff, 0xfe, 0x00, 0xc3),
      };
      const add = t.worktree.add.bind(t.worktree);
      t.worktree.add = async (options) => {
        await add(options);
        for (const [path, content] of Object.entries(seeded)) await t.fs.writeFile(path, content);
      };
      const seenAtOpen: boolean[] = [];
      const open = t.deps.agents.open;
      t.deps.agents.open = async (spec) => {
        seenAtOpen.push(await t.fs.exists(`${worktreeDir}/README.md`));
        await open(spec);
      };
      const seededWrites = () =>
        t.fs.calls.filter(
          (call) =>
            (call.method === "writeFile" || call.method === "remove") &&
            Object.hasOwn(seeded, call.path),
        );

      const { pending, result } = await t.run();

      expect(seenAtOpen).toEqual([true]);
      if (!isBuilt(result)) throw new Error(`build failed: ${JSON.stringify(result)}`);
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "built" }) },
      ]);
      const manifest = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest & {
        files: Record<string, string>;
      };
      expect(Object.keys(manifest.files).filter((path) => path.startsWith("main/"))).toEqual([]);
      for (const [path, content] of Object.entries(seeded)) {
        expect(await t.fs.readFile(path)).toBe(content);
      }
      expect(seededWrites()).toHaveLength(Object.keys(seeded).length);
      expect(await verify(result.dir, result.hash, { fs: t.fs })).toEqual({
        ok: true,
      });
    });

    const laidDownBeforeRestart = async (
      t: ReturnType<typeof traced>,
      worktreeLeft: boolean,
      sessionBranch?: { branch: string; branchCreated: boolean },
    ) => {
      const laid = await layDown(agentsFlow(), {
        home,
        kitVersion: kit.version,
        workspace: {
          id: firstId,
          name: request.name,
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          branchCreated: true,
          runLogScript: "flowdeck-run-log",
          workspaceRunScript: "flowdeck-workspace-run",
          ...sessionBranch,
        },
      });
      if (!laid.ok) throw new Error("the flow does not lay down");
      for (const file of laid.files) await t.fs.writeFile(`${dir()}/${file.path}`, file.content);
      if (worktreeLeft) await t.fs.writeFile(`${cut().path}/README.md`, "Repo notes.\n");
      const pending = t.progress.startPendingBuild({
        flowId: "file:fix-login",
        version: 1,
        name: request.name,
        origin: {},
        startedAt,
      });
      if (pending.kind !== "started") throw new Error("pending build not started");
      const left: BuildEvent[] = [
        { type: "step", step: 1, status: "running" },
        { type: "step", step: 1, status: "done" },
        { type: "step", step: 2, status: "running" },
        { type: "step", step: 2, status: "done" },
        {
          type: "session",
          name: sessionName,
          claudeSessionId: "claude-session-1",
          buildId: firstId,
          repo,
          base: "main",
          ...sessionBranch,
        },
        { type: "step", step: 3, status: "running", round: 1 },
      ];
      for (const event of left) t.progress.appendBuildEvent(pending.pendingId, event);
      const resume = buildResumeOf(t.progress.buildEvents(pending.pendingId));
      if (resume === undefined) throw new Error("the build is not resumable");
      const resumeRun = (resumed: Flow = agentsFlow()) =>
        runBuild(
          pending,
          resumed,
          resumeRequest(request.name, resume.session),
          t.deps,
          undefined,
          resume,
        ).catch((error: unknown) => error);
      return { pending, resumeRun };
    };

    it("resumes a build left in step 3 on the worktree already cut, never cutting it again", async () => {
      const t = traced();
      const { resumeRun } = await laidDownBeforeRestart(t, true);

      const result = await resumeRun();

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(t.worktree.calls).toEqual([]);
    });

    it("ends a resumed build failed, recording no build, when its worktree is gone", async () => {
      const t = traced();
      const { pending, resumeRun } = await laidDownBeforeRestart(t, false);

      const result = await resumeRun();

      expect(result).toBeInstanceOf(Error);
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
      expect(await builtOn(t.fs)).toEqual([]);
      expect(t.worktree.calls).toEqual([]);
      expect(t.fake.turns).toEqual([]);
      expect(t.fake.closed).toEqual([sessionName]);
    });

    it("removes the worktree when a resumed build is stopped", async () => {
      const stopping = new AbortController();
      const t = traced({ signal: stopping.signal });
      const { pending, resumeRun } = await laidDownBeforeRestart(t, true);
      const turn = t.deps.agents.turn;
      t.deps.agents.turn = async (name, text, onCall) => {
        stopping.abort();
        return turn(name, text, onCall);
      };

      const result = await resumeRun();

      expect(result).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: stoppedRule })],
      });
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "stopped" }) },
      ]);
      expect(t.worktree.calls).toEqual([]);
      expect(t.worktree.removed).toEqual([cut()]);
      expect(await t.fs.exists(`${dir()}/manifest.json`)).toBe(false);
    });

    it("resumes a build on the branch its session names, recording it with that branch", async () => {
      const t = traced();
      const { resumeRun } = await laidDownBeforeRestart(t, true, {
        branch: "feat-y",
        branchCreated: false,
      });

      const result = await resumeRun();

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(await containersOn(t.fs)).toEqual([
        expect.objectContaining({ branch: "feat-y", branchCreated: false }),
      ]);
    });

    it("keeps the branch it did not create when a resumed build is stopped", async () => {
      const stopping = new AbortController();
      const t = traced({ signal: stopping.signal });
      const { resumeRun } = await laidDownBeforeRestart(t, true, {
        branch: "feat-y",
        branchCreated: false,
      });
      const turn = t.deps.agents.turn;
      t.deps.agents.turn = async (name, text, onCall) => {
        stopping.abort();
        return turn(name, text, onCall);
      };

      await resumeRun();

      expect(t.worktree.removed).toEqual([{ ...cut(), branch: "feat-y", create: false }]);
    });

    it("resumes a build whose session names no branch on the branch it was cut on before", async () => {
      const t = traced();
      const { resumeRun } = await laidDownBeforeRestart(t, true);

      await resumeRun();

      expect(await containersOn(t.fs)).toEqual([
        expect.objectContaining({ branch: "flowdeck/fix-login-0f3a9c2e", branchCreated: true }),
      ]);
    });

    const withLoose = (source: Flow): Flow =>
      intoSession(source, [agent("loose")] as Flow["nodes"]);

    const builtManifest = async (t: ReturnType<typeof traced>) =>
      JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest;

    it("rebuilds with answers into the same manifest as the main flow alone", async () => {
      const rebuilt = async (source: Flow) => {
        const t = traced();
        const { result } = await t.run(source, { ...request, answers: answered });
        if (!isBuilt(result)) throw new Error(`build failed: ${JSON.stringify(result)}`);
        return builtManifest(t);
      };

      const sprawling = await rebuilt(withLoose(agentsFlow()));
      const alone = await rebuilt(agentsFlow());

      expect(oneSession(sprawling).nodes.map((node) => node.id)).toEqual([
        "start",
        "p1",
        "a",
        "b",
        "stop",
      ]);
      expect(sprawling).toEqual(alone);
    });

    it("resumes a build into a manifest that leaves the loose node out", async () => {
      const t = traced();
      const { resumeRun } = await laidDownBeforeRestart(t, true);

      const result = await resumeRun(withLoose(agentsFlow()));

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      const manifest = await builtManifest(t);
      expect(oneSession(manifest).nodes.map((node) => node.id)).toEqual([
        "start",
        "p1",
        "a",
        "b",
        "stop",
      ]);
      expect(writeTurns(t.fake).flatMap((turn) => piecesNamed(turn.text))).not.toContainEqual(
        expect.stringContaining("loose"),
      );
    });

    it("opens the build session in the workspace with the kit, the settings and the session name", async () => {
      const t = traced();

      await t.run();

      expect(t.fake.opened).toEqual([
        expect.objectContaining({
          sessionName,
          workspaceDir: dir(),
          kitDir: kit.dir,
          settingsPath,
        }),
      ]);
      expect(t.fake.turns.every((turn) => turn.sessionName === sessionName)).toBe(true);
    });

    it("has the laid-down files on disk when the session opens", async () => {
      const t = traced();
      const pieceA = await pieceOf("a");
      const seen: string[] = [];
      const open = t.deps.agents.open;
      t.deps.agents.open = async (spec) => {
        seen.push(await t.fs.readFile(`${spec.workspaceDir}/${pieceA}`));
        await open(spec);
      };

      await t.run();

      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(/^@unfilled/m);
    });

    it("emits a component event per agent call, naming the piece's kind and nodes", async () => {
      const t = traced();
      const pieceA = await pieceOf("a");

      const { pending } = await t.run();

      const components = eventsOf(t.progress, pending.pendingId).filter(
        (event) =>
          event.type === "component" && event.path === pieceA && event.status !== "waiting",
      );
      expect(components.slice(0, 2)).toEqual([
        {
          type: "component",
          path: pieceA,
          kind: "agent",
          nodeIds: ["a"],
          labels: ["Review the fix"],
          status: "running",
        },
        {
          type: "component",
          path: pieceA,
          kind: "agent",
          nodeIds: ["a"],
          labels: ["Review the fix"],
          status: "done",
        },
      ]);
    });

    it("marks every piece of round 1 waiting when step 3 starts, before any agent call", async () => {
      const t = traced();
      const pieces = await Promise.all(["p1", "a", "b"].map(pieceOf));

      const { pending } = await t.run();

      const events = eventsOf(t.progress, pending.pendingId);
      const start = events.findIndex(
        (event) => event.type === "step" && event.step === 3 && event.status === "running",
      );
      const firstCall = events.findIndex(
        (event) => event.type === "component" && event.status !== "waiting",
      );
      const waiting = events.filter(
        (event) => event.type === "component" && event.status === "waiting",
      );
      expect(waiting.map((event) => (event.type === "component" ? event.path : "")).sort()).toEqual(
        [...pieces].sort(),
      );
      expect(waiting).toContainEqual({
        type: "component",
        path: pieces[1],
        kind: "agent",
        nodeIds: ["a"],
        labels: ["Review the fix"],
        status: "waiting",
      });
      expect(waiting.every((event) => events.indexOf(event) > start)).toBe(true);
      expect(waiting.every((event) => events.indexOf(event) < firstCall)).toBe(true);
    });

    it("marks only the pieces a later round rewrites waiting again", async () => {
      const pieceA = await pieceOf("a");
      const t = traced({ script: { leaveMarker: [{ path: pieceA, rounds: [1] }] } });

      const { pending } = await t.run();

      const events = eventsOf(t.progress, pending.pendingId);
      const round2 = events.findIndex(
        (event) =>
          event.type === "step" &&
          event.step === 3 &&
          event.status === "running" &&
          event.round === 2,
      );
      expect(round2).toBeGreaterThan(-1);
      const waitingAfter = events
        .slice(round2)
        .filter((event) => event.type === "component" && event.status === "waiting");
      expect(waitingAfter).toEqual([
        {
          type: "component",
          path: pieceA,
          kind: "agent",
          nodeIds: ["a"],
          labels: ["Review the fix"],
          status: "waiting",
        },
      ]);
    });

    it("writes every piece in round 1, then audits the workspace", async () => {
      const t = traced();
      const pieces = await Promise.all(["p1", "a", "b"].map(pieceOf));

      await t.run();

      expect(t.fake.turns).toHaveLength(2);
      const [write, audit] = t.fake.turns;
      expect(isWriteTurn(write?.text ?? "")).toBe(true);
      expect([...piecesNamed(write?.text ?? "")].sort()).toEqual([...pieces].sort());
      expect(isAuditTurn(audit?.text ?? "")).toBe(true);
      expect(piecesNamed(audit?.text ?? "")).toEqual(["build"]);
    });

    it("records the audit's component event as the workspace kind", async () => {
      const t = traced();

      const { pending } = await t.run();

      const audits = eventsOf(t.progress, pending.pendingId).filter(
        (event) => event.type === "component" && event.path === "build",
      );
      expect(audits.length).toBeGreaterThan(0);
      expect(
        audits.every((event) => event.type === "component" && event.kind === "workspace"),
      ).toBe(true);
    });

    it("locks the filled files after the agents, with the kit version in the manifest", async () => {
      const t = traced();
      const pieceA = await pieceOf("a");

      const { result } = await t.run();

      if (!isBuilt(result)) throw new Error(`build failed: ${String(result)}`);
      const filled = await t.fs.readFile(`${dir()}/${pieceA}`);
      expect(filled).not.toMatch(/@unfilled/);
      const manifest = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest & {
        hash: string;
      };
      expect(manifest.kitVersion).toBe(kit.version);
      expect(manifest.hash).toBe(result.hash);
      expect(manifest.files[pieceA]).toBe(sha256Hex(filled));
      expect(result.record.hash).toBe(result.hash);
      expect((await builtOn(t.fs)).map((build) => build.id)).toEqual([result.record.id]);
    });

    it("applies the merges, then audits the merged piece once more in one write turn", async () => {
      const t = traced({
        script: { merges: [{ nodeIds: ["a", "b"], reason: "Both review the same fix." }] },
      });
      const pieceA = await pieceOf("a");
      const pieceB = await pieceOf("b");

      const { result } = await t.run();

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(t.fake.turns.map((turn) => (isAuditTurn(turn.text) ? "audit" : "write"))).toEqual([
        "write",
        "audit",
        "write",
      ]);
      expect(piecesNamed(t.fake.turns[2]?.text ?? "")).toEqual([pieceA]);
      expectInOrder(t.timeline, ["audit turn", "write turn", "step 5 running", "end built"]);
      expect(await t.fs.exists(`${dir()}/${pieceB}`)).toBe(false);
      const manifest = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest;
      expect(oneSession(manifest).nodes.find((node) => node.id === "b")?.file).toBe(pieceA);
    });

    it("labels a merged piece's component events with each node's label, in node order", async () => {
      const t = traced({
        script: { merges: [{ nodeIds: ["a", "b"], reason: "Both review the same fix." }] },
      });
      const pieceA = await pieceOf("a");

      const { pending } = await t.run();

      const merged = eventsOf(t.progress, pending.pendingId).filter(
        (event) =>
          event.type === "component" && event.path === pieceA && (event.nodeIds?.length ?? 0) > 1,
      );
      expect(merged).not.toEqual([]);
      for (const event of merged) {
        expect(event).toEqual(
          expect.objectContaining({
            nodeIds: ["a", "b"],
            labels: ["Review the fix", "Review the fix again"],
          }),
        );
      }
    });

    describe("a shared piece", () => {
      const conventions: BuildReport["shared"][number] = {
        name: "repo-conventions",
        kind: "skill",
        usedBy: ["a", "b"],
      };
      const draftPath = "sessions/main/plugin/skills/repo-conventions/SKILL.md";
      const turnKinds = (fake: FakeBuildAgents) =>
        fake.turns.map((turn) => (isAuditTurn(turn.text) ? "audit" : "write"));

      it("lays the draft through the file system after the audit, rewrites it with its agents in one write turn, then builds", async () => {
        const t = traced({ script: { shared: [conventions] } });
        const pieceA = await pieceOf("a");
        const pieceB = await pieceOf("b");

        const { result } = await t.run();

        expect(result).toEqual(expect.objectContaining({ ok: true }));
        expect(turnKinds(t.fake)).toEqual(["write", "audit", "write"]);
        const rewrite = t.fake.turns[2]?.text ?? "";
        expect(piecesNamed(rewrite)).toEqual([draftPath, pieceA, pieceB]);
        expect(rewrite).toContain(`PIECE ${draftPath}\nKIND shared\n`);
        for (const piece of [pieceA, pieceB]) {
          expect(rewrite).toMatch(
            new RegExp(
              `PIECE ${piece}\\n(?:[A-Z]+ [^\\n]*\\n)*SHARED fix-login-main:repo-conventions\\n`,
            ),
          );
        }
        expect(
          t.fs.calls.some(
            (call) => call.method === "writeFile" && call.path === `${dir()}/${draftPath}`,
          ),
        ).toBe(true);
        const manifest = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest;
        expect(manifest.files[draftPath]).toBe(
          sha256Hex(await t.fs.readFile(`${dir()}/${draftPath}`)),
        );
      });

      it("rewrites a shared piece that fails the check in the next round", async () => {
        const t = traced({
          script: { shared: [conventions], leaveMarker: [{ path: draftPath, rounds: [1] }] },
        });

        const { result } = await t.run();

        expect(result).toEqual(expect.objectContaining({ ok: true }));
        expect(turnKinds(t.fake)).toEqual(["write", "audit", "write", "write"]);
        expect(piecesNamed(t.fake.turns[3]?.text ?? "")).toEqual([draftPath]);
      });

      it("ends the build needs-you when an entry cannot be laid, asking about it", async () => {
        const t = traced({
          script: { shared: [{ ...conventions, usedBy: ["a", "ghost"] }] },
        });

        const { pending } = await t.run();

        expect(t.ends).toEqual([
          {
            pendingId: pending.pendingId,
            end: expect.objectContaining({
              outcome: "needs-you",
              report: expect.objectContaining({
                questions: [expect.objectContaining({ nodeId: "ghost" })],
              }),
            }),
          },
        ]);
        expect(t.fake.turns).toHaveLength(2);
        expect(stepsOf(t.progress, pending.pendingId).filter((event) => event.step === 5)).toEqual(
          [],
        );
        await expectTornDown(t);
      });

      it("resumed after step 4, keeps the filled shared piece and checks it as shared", async () => {
        const t = traced({ script: { shared: [conventions] } });
        const laid = await layDown(agentsFlow(), {
          home,
          kitVersion: kit.version,
          workspace: {
            id: firstId,
            name: request.name,
            repo,
            base: "main",
            branch: "flowdeck/fix-login-0f3a9c2e",
            branchCreated: true,
            runLogScript: "flowdeck-run-log",
            workspaceRunScript: "flowdeck-workspace-run",
          },
        });
        if (!laid.ok) throw new Error("the flow does not lay down");
        const laidManifest = JSON.parse(
          laid.files.find((file) => file.path === "manifest.json")?.content ?? "{}",
        ) as Manifest;
        const applied = applyShared(laid.files, laidManifest, [conventions]);
        for (const file of applied.files)
          await t.fs.writeFile(`${dir()}/${file.path}`, file.content);
        await t.fs.writeFile(`${cut().path}/README.md`, "Repo notes.\n");
        const pieces = [
          ...new Set(oneSession(applied.manifest).nodes.flatMap((node) => node.file ?? [])),
          draftPath,
        ];
        await t.fake.open({ ...t.fake.opened[0], sessionName, workspaceDir: dir() } as never);
        await t.fake.turn(
          sessionName,
          pieces.map((piece) => `PIECE ${piece}`).join("\n"),
          () => {},
        );
        const filledDraft = await t.fs.readFile(`${dir()}/${draftPath}`);
        const pending = t.progress.startPendingBuild({
          flowId: "file:fix-login",
          version: 1,
          name: request.name,
          origin: {},
          startedAt,
        });
        if (pending.kind !== "started") throw new Error("pending build not started");
        const left: BuildEvent[] = [
          { type: "step", step: 1, status: "running" },
          { type: "step", step: 1, status: "done" },
          { type: "step", step: 2, status: "running" },
          { type: "step", step: 2, status: "done" },
          {
            type: "session",
            name: sessionName,
            claudeSessionId: "claude-session-1",
            buildId: firstId,
            repo,
            base: "main",
          },
          { type: "step", step: 3, status: "running", round: 1 },
          { type: "step", step: 3, status: "done", round: 1 },
          { type: "step", step: 4, status: "running" },
          { type: "step", step: 4, status: "done" },
          { type: "step", step: 5, status: "running", round: 1 },
          { type: "step", step: 5, status: "failed", round: 1, message: "x" },
          { type: "step", step: 3, status: "running", round: 2 },
        ];
        for (const event of left) t.progress.appendBuildEvent(pending.pendingId, event);
        const resume = buildResumeOf(t.progress.buildEvents(pending.pendingId));
        if (resume === undefined) throw new Error("the build is not resumable");
        const turnsBefore = t.fake.turns.length;

        const result = await runBuild(
          pending,
          agentsFlow(),
          resumeRequest(request.name, resume.session),
          t.deps,
          undefined,
          resume,
        ).catch((error: unknown) => error);

        expect(result).toEqual(expect.objectContaining({ ok: true }));
        expect(t.fake.turns).toHaveLength(turnsBefore);
        expect(await t.fs.readFile(`${dir()}/${draftPath}`)).toBe(filledDraft);
        const locked = JSON.parse(await t.fs.readFile(`${dir()}/manifest.json`)) as Manifest;
        expect(locked.files[draftPath]).toBe(sha256Hex(filledDraft));
      });
    });

    it("stopped during the merge writes, ends stopped with no workspace, its worktree removed and no turn after", async () => {
      const stopping = new AbortController();
      const t = traced({
        script: { merges: [{ nodeIds: ["a", "b"], reason: "Both review the same fix." }] },
        signal: stopping.signal,
      });
      const writeFile = t.fs.writeFile.bind(t.fs);
      t.fs.writeFile = async (path, content) => {
        if (
          t.timeline.includes("audit turn") &&
          path.startsWith(dir()) &&
          !path.endsWith("/build-report.json")
        )
          stopping.abort();
        await writeFile(path, content);
      };

      const { pending, result } = await t.run();

      expect(stopping.signal.aborted).toBe(true);
      expect(result).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: "build-stopped" })],
      });
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "stopped" }) },
      ]);
      expect(t.fake.turns.map((turn) => (isAuditTurn(turn.text) ? "audit" : "write"))).toEqual([
        "write",
        "audit",
      ]);
      expect(await t.fs.list(dir()).catch(() => [])).toEqual([]);
      expect(t.worktree.calls).toEqual([cut()]);
      expect(t.worktree.removed).toEqual([cut()]);
      expect(t.fake.closed).toEqual([sessionName]);
      expect(await builtOn(t.fs)).toEqual([]);
    });

    it("sends a round-2 write turn carrying an @unfilled left in round 1, then builds", async () => {
      const pieceA = await pieceOf("a");
      const t = traced({ script: { leaveMarker: [{ path: pieceA, rounds: [1] }] } });

      const { result } = await t.run();

      const writes = writeTurns(t.fake);
      expect(writes.length).toBeGreaterThanOrEqual(2);
      expect(writes[0]?.text).not.toMatch(/FAILED/);
      expect(writes[1]?.text).toContain(`FAILED ${pieceA} unfilled`);
      expect(result).toEqual(expect.objectContaining({ ok: true }));
    });

    it("counts only failed step-5 checks as rounds, building when the third round passes", async () => {
      const pieceA = await pieceOf("a");
      const t = traced({ script: { leaveMarker: [{ path: pieceA, rounds: [1, 2] }] } });

      const { result } = await t.run();

      expect(writeTurns(t.fake)).toHaveLength(3);
      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(t.ends).toEqual([
        { pendingId: expect.any(String), end: expect.objectContaining({ outcome: "built" }) },
      ]);
    });

    it("ends the build failed after three failing rounds, tearing down and keeping the report", async () => {
      const pieceA = await pieceOf("a");
      const t = traced({ script: { leaveMarker: [{ path: pieceA }] } });

      await t.run();

      expect(writeTurns(t.fake)).toHaveLength(3);
      expect(t.ends).toEqual([
        {
          pendingId: expect.any(String),
          end: expect.objectContaining({ outcome: "failed", report: emptyReport() }),
        },
      ]);
      await expectTornDown(t);
    });

    it("fails step 5 naming a code-owned file the agents edited, and locks nothing after three rounds", async () => {
      const t = traced({ script: { editCodeOwned: [{ path: "sessions/main/settings.json" }] } });

      const { pending } = await t.run();

      const failedChecks = stepsOf(t.progress, pending.pendingId).filter(
        (event) => event.step === 5 && event.status === "failed",
      );
      expect(failedChecks.length).toBeGreaterThan(0);
      expect(failedChecks.at(-1)?.message).toContain("sessions/main/settings.json");
      expect(writeTurns(t.fake)).toHaveLength(3);
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
      const step5 = t.timeline.indexOf("step 5 running");
      expect(step5).toBeGreaterThanOrEqual(0);
      expect(t.timeline.slice(step5)).not.toContain("write manifest.json");
      await expectTornDown(t);
    });

    it.each<[string, { script?: FakeBuildScript; afterAudit?: BuildReport["questions"] }, number]>([
      ["step 3", { script: { questions: [{ nodeId: "a", text: "Which repo?" }] } }, 1],
      ["step 4", { afterAudit: [{ nodeId: "a", text: "Which repo?" }] }, 2],
    ])(
      "ends the build needs-you on questions after %s, without a round, releasing the name",
      async (_after, options, turns) => {
        const t = traced(options);

        const { pending } = await t.run();

        expect(t.ends).toEqual([
          {
            pendingId: pending.pendingId,
            end: expect.objectContaining({
              outcome: "needs-you",
              report: expect.objectContaining({
                questions: [{ nodeId: "a", text: "Which repo?" }],
              }),
            }),
          },
        ]);
        expect(t.fake.turns).toHaveLength(turns);
        expect(stepsOf(t.progress, pending.pendingId).filter((event) => event.step === 5)).toEqual(
          [],
        );
        await expectTornDown(t);
        expect(await startBuild(agentsFlow(), request, t.deps)).toEqual({
          kind: "started",
          pendingId: expect.any(String),
          flow: expect.any(Object),
        });
      },
    );

    const answered: BuildAnswer[] = [
      {
        nodeId: "a",
        otherNodeId: "p1",
        text: "Does Review the fix read the draft Draft the fix writes?",
        answer: "Yes, it reads draft.md first.",
      },
    ];

    it("hands the answers to the build agents in the step-3 turn", async () => {
      const t = traced();

      await t.run(agentsFlow(), { ...request, answers: answered });

      const [first] = writeTurns(t.fake);
      for (const given of answered) {
        expect(first?.text).toContain(given.text);
        expect(first?.text).toContain(given.answer);
      }
    });

    it("hands the answers to the turn that rewrites a merged piece", async () => {
      const t = traced({
        script: { merges: [{ nodeIds: ["a", "b"], reason: "Both review the same fix." }] },
      });

      await t.run(agentsFlow(), { ...request, answers: answered });

      const rewrite = writeTurns(t.fake)[1];
      for (const given of answered) {
        expect(rewrite?.text).toContain(given.text);
        expect(rewrite?.text).toContain(given.answer);
      }
    });

    it("still ends needs-you when the build agents ask again after being given answers", async () => {
      const asked = [{ nodeId: "a", otherNodeId: "p1", text: "Which of p1's files does a read?" }];
      const t = traced({ script: { questions: asked } });

      const { pending } = await t.run(agentsFlow(), { ...request, answers: answered });

      expect(t.ends).toEqual([
        {
          pendingId: pending.pendingId,
          end: expect.objectContaining({
            outcome: "needs-you",
            report: expect.objectContaining({ questions: asked }),
          }),
        },
      ]);
    });

    it("ends the build needs-you when the audit asks for a merge it cannot apply, asking about it", async () => {
      const t = traced({
        script: { merges: [{ nodeIds: ["ghost", "a"], reason: "Both touch the fix." }] },
      });

      const { pending } = await t.run();

      expect(t.ends).toEqual([
        {
          pendingId: pending.pendingId,
          end: expect.objectContaining({
            outcome: "needs-you",
            report: expect.objectContaining({
              questions: [
                expect.objectContaining({ nodeId: expect.stringMatching(/^(ghost|a)$/) }),
              ],
            }),
          }),
        },
      ]);
      expect(t.fake.turns).toHaveLength(2);
      expect(stepsOf(t.progress, pending.pendingId).filter((event) => event.step === 5)).toEqual(
        [],
      );
      await expectTornDown(t);
    });

    it("ends the build failed when a turn fails, tearing down", async () => {
      const t = traced({ script: { failTurn: "rate_limit" } });

      const { pending } = await t.run();

      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
      expect(stepsOf(t.progress, pending.pendingId).at(-1)).toEqual(
        expect.objectContaining({
          step: 3,
          status: "failed",
          message: expect.stringContaining("rate_limit"),
        }),
      );
      await expectTornDown(t);
    });

    it("closes a session that started but failed to open, ending failed", async () => {
      const t = traced();
      t.deps.agents = {
        ...t.deps.agents,
        open: async (spec) => {
          await t.fake.open(spec);
          throw new Error("the session never became ready");
        },
      };

      const { pending, result } = await t.run();

      expect(result).toEqual(
        expect.objectContaining({ message: "the session never became ready" }),
      );
      expect(t.fake.closed).toEqual([sessionName]);
      expect(await t.fake.alive(sessionName)).toBe(false);
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "failed" }) },
      ]);
    });

    it("keeps a recorded build built when its session fails to close, and still throws", async () => {
      const t = traced();
      t.deps.agents = {
        ...t.deps.agents,
        close: async (name) => {
          await t.fake.close(name);
          throw new Error("can't find session");
        },
      };

      const { pending, result } = await t.run();

      expect(result).toEqual(expect.objectContaining({ message: "can't find session" }));
      expect(await builtOn(t.fs)).toHaveLength(1);
      expect(await t.fs.exists(`${dir()}/manifest.json`)).toBe(true);
      expect(t.ends).toEqual([
        { pendingId: pending.pendingId, end: expect.objectContaining({ outcome: "built" }) },
      ]);
    });

    it("opens the session with the blueprint's build model", async () => {
      const t = traced();

      await t.run(withBuildModel(agentsFlow(), "haiku"));

      expect(t.fake.opened).toEqual([expect.objectContaining({ model: "haiku" })]);
    });
  });

  describe("buildVersion, in stages", () => {
    it("ends its pending build built under the recorded build's id", async () => {
      const { progress, deps } = setup();
      const ends = endsOf(progress);

      const result = await buildVersion(v1, { name: "fix-login", repo }, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      expect(ends).toEqual([
        {
          pendingId: expect.any(String),
          end: expect.objectContaining({ outcome: "built", buildId: result.record.id }),
        },
      ]);
      expect(stepsOf(progress, ends[0]?.pendingId ?? "")).toEqual(builtSteps);
    });

    it("builds a blueprint already building under another name", async () => {
      const { progress, fs, deps } = setup();
      progress.startPendingBuild({
        flowId: "flow-1",
        version: 1,
        name: "other",
        origin: {},
        startedAt: 1,
      });

      const result = await buildVersion(v1, { name: "fix-login", repo }, deps);

      expect(result.ok).toBe(true);
      expect((await builtOn(fs)).map((built) => built.name)).toEqual(["fix-login"]);
    });
  });

  describe("a blueprint that names no repo", () => {
    it("builds from the repo and base the request gives, leaving the saved version as it was", async () => {
      const unset: BuildConfig = {};
      const { flows, worktree, deps } = setup({ flows: [ticketFlow(unset)] });

      const result = await buildVersion(v1, { name: "fix-login", repo, base: "main" }, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      expect(worktree.calls).toEqual([
        expect.objectContaining({
          repo,
          base: "main",
          path: `${result.dir}/main`,
        }),
      ]);
      expect(result.record).toEqual(expect.objectContaining({ repo, base: "main" }));
      expect(flows.load(v1)?.flow.containers).toEqual(ticketFlow(unset).containers);
    });
  });

  describe("the base branch", () => {
    const baseOf = async (
      buildConfig: BuildConfig,
      given: string | undefined,
      defaultBranch?: string,
    ) => {
      const { worktree, deps } = setup({
        flows: [ticketFlow(buildConfig)],
        ...(defaultBranch === undefined ? {} : { defaultBranches: { [repo]: defaultBranch } }),
      });
      const result = await buildVersion(
        v1,
        {
          name: "fix-login",
          repo,
          ...(given === undefined ? {} : { base: given }),
        },
        deps,
      );
      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      return worktree.calls[0]?.base;
    };

    it("is the one given, over the blueprint's", async () => {
      expect(await baseOf({ ...ticketConfig, base: "release" }, "develop", "trunk")).toBe(
        "develop",
      );
    });

    it("is the blueprint's when none is given", async () => {
      expect(await baseOf({ ...ticketConfig, base: "release" }, undefined, "trunk")).toBe(
        "release",
      );
    });

    it("is refused on the session's branch when neither gives one", async () => {
      await expect(baseOf({ repo }, undefined, "trunk")).rejects.toThrow(/needs a branch/);
    });

    it("is recorded with the build", async () => {
      const { fs, deps } = setup({ flows: [ticketFlow({ ...ticketConfig, base: "release" })] });

      await buildVersion(v1, { name: "fix-login", repo }, deps);

      expect((await containersOn(fs))[0]?.base).toBe("release");
    });
  });

  describe("the build's branch", () => {
    const releaseFlow = () => ticketFlow({ ...ticketConfig, base: "release" });

    const built = async (branch: BuildRequest["branch"], script?: FakeBuildScript) => {
      const t = setup({
        flows: [releaseFlow()],
        branches: ["main", "release", "feat-y"],
        ...(script === undefined ? {} : { script }),
      });
      const given = {
        name: "fix-login",
        repo,
        ...(branch === undefined ? {} : { branch }),
      };
      const started = await startBuild(releaseFlow(), given, t.deps);
      if (!("kind" in started)) throw new Error(errorMessages(started).join("; "));
      const result = await runBuild(started, releaseFlow(), given, t.deps).catch(
        (error: unknown) => error,
      );
      const events = eventsOf(t.progress, started.pendingId);
      return {
        ...t,
        result,
        events,
        path: `${home}/workspaces/${firstId}/main`,
      };
    };

    it("cuts the worktree on an existing branch without creating it, with the base step 1 resolves", async () => {
      const { worktree, result, path } = await built({ mode: "existing", name: "feat-y" });

      expect(result).toEqual(expect.objectContaining({ ok: true }));
      expect(worktree.calls).toEqual([
        { repo, base: "release", branch: "feat-y", create: false, path },
      ]);
    });

    it("names an existing branch, not created, on the worktree and session events and the recorded build", async () => {
      const { fs, events, path } = await built({ mode: "existing", name: "feat-y" });

      expect(events.find((event) => event.type === "worktree")).toEqual({
        type: "worktree",
        status: "done",
        path,
        repo,
        branch: "feat-y",
        base: "release",
        branchCreated: false,
      });
      expect(events.find((event) => event.type === "session")).toEqual(
        expect.objectContaining({ branch: "feat-y", branchCreated: false, base: "release" }),
      );
      expect(await containersOn(fs)).toEqual([
        expect.objectContaining({ branch: "feat-y", branchCreated: false, base: "release" }),
      ]);
    });

    it("cuts a new branch with the name and base the request gives, over the blueprint's base", async () => {
      const { worktree, fs, events, path } = await built({
        mode: "new",
        name: "flowdeck/fix-login",
        base: "main",
      });

      expect(worktree.calls).toEqual([
        { repo, base: "main", branch: "flowdeck/fix-login", create: true, path },
      ]);
      expect(events.find((event) => event.type === "session")).toEqual(
        expect.objectContaining({ branch: "flowdeck/fix-login", branchCreated: true }),
      );
      expect(await containersOn(fs)).toEqual([
        expect.objectContaining({
          branch: "flowdeck/fix-login",
          branchCreated: true,
          base: "main",
        }),
      ]);
    });

    it("keeps an existing branch when the build fails", async () => {
      const { worktree, path } = await built(
        { mode: "existing", name: "feat-y" },
        { failTurn: "rate_limit" },
      );

      expect(worktree.removed).toEqual([
        { repo, base: "release", branch: "feat-y", create: false, path },
      ]);
    });

    it("cuts a request with no branch on the name builds had before, created", async () => {
      const { worktree, fs } = await built(undefined);

      expect(worktree.calls).toEqual([
        expect.objectContaining({ branch: "flowdeck/fix-login-0f3a9c2e", create: true }),
      ]);
      expect(await containersOn(fs)).toEqual([
        expect.objectContaining({ branch: "flowdeck/fix-login-0f3a9c2e", branchCreated: true }),
      ]);
    });

    describe("refuses, writing, adding and recording nothing", () => {
      it.each<[string, NonNullable<BuildRequest["branch"]>, string]>([
        [
          "a new branch whose name git refuses",
          { mode: "new", name: "fix..login", base: "main" },
          "fix..login is not a valid branch name.",
        ],
        [
          "an existing branch whose name git refuses",
          { mode: "existing", name: "feat y" },
          "feat y is not a valid branch name.",
        ],
        [
          "a new branch that already exists locally",
          { mode: "new", name: "feat-y", base: "main" },
          "Branch feat-y already exists. Pick another name, or choose Existing branch.",
        ],
        [
          "an existing branch that is not a local branch",
          { mode: "existing", name: "feat-z" },
          "Branch feat-z does not exist locally.",
        ],
        [
          "an existing branch checked out in another folder",
          { mode: "existing", name: "feat-y" },
          "Branch feat-y is checked out in /work/feat-y-checkout. Switch that checkout to another branch, or pick a new branch.",
        ],
      ])("%s", async (_label, branch, message) => {
        const { progress, fs, worktree, deps } = setup({
          branches: ["main", "feat-y"],
          checkedOut: { main: repo, "feat-y": "/work/feat-y-checkout" },
        });
        const result = await buildVersion(v1, { name: "fix-login", repo, branch }, deps);

        expect(result).toEqual({ ok: false, errors: [{ rule: "build-branch", message }] });
        expect(progress.listPendingBuilds()).toEqual([]);
        await expectNothingDone(fs, worktree);
      });
    });
  });

  describe("refuses, writing, adding and recording nothing", () => {
    it.each(["Fix-Login", "fix_login", "fix login", "-fix", "fix-", "fix--login", ""])(
      "the name %j, which is not kebab-case",
      async (name) => {
        const { fs, worktree, deps } = setup();

        const result = await buildVersion(v1, { name, repo }, deps);

        expect(result.ok).toBe(false);
        expect(errorMessages(result)).not.toEqual([]);
        await expectNothingDone(fs, worktree);
      },
    );

    it("a name an undeleted build already has, naming it", async () => {
      const { fs, worktree, deps } = setup();
      await fs.writeFile(`${home}/workspaces/older/flow.json`, "{}");
      await fs.writeFile(
        `${home}/workspaces/older/${buildIdentityFile}`,
        JSON.stringify({ name: "fix-login", createdAt: 1, containers: [] }),
      );
      fs.calls.splice(0);

      const result = await buildVersion(v1, { name: "fix-login", repo }, deps);

      expect(result.ok).toBe(false);
      expect(errorMessages(result).join("\n")).toContain("fix-login");
      expect((await builtOn(fs)).map((build) => build.id)).toEqual(["older"]);
      expect(fs.calls.filter((call) => call.method === "writeFile")).toEqual([]);
      expect(worktree.calls).toEqual([]);
    });

    it.each<[string, FolderState]>([
      ["not a git repository", { kind: "not-a-repo" }],
      ["missing", { kind: "missing" }],
    ])("a repo that is %s, naming the folder", async (_label, state) => {
      const { fs, worktree, deps } = setup({ states: { [repo]: state } });

      const result = await buildVersion(v1, { name: "fix-login", repo }, deps);

      expect(result.ok).toBe(false);
      expect(errorMessages(result).join("\n")).toContain(repo);
      await expectNothingDone(fs, worktree);
    });

    it("a build with no repo given and none in the blueprint", async () => {
      const { fs, worktree, deps } = setup({
        flows: [ticketFlow({ base: "main" })],
      });

      const result = await buildVersion(v1, { name: "fix-login" }, deps);

      expect(result.ok).toBe(false);
      expect(errorMessages(result)).not.toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("a build stopped while the repo is still being read, leaving no open build", async () => {
      const { progress, fs, worktree, gitState, agents, deps } = setup();
      const stopping = new AbortController();
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read = gitState.read.bind(gitState);
      gitState.read = async (folder) => {
        stopping.abort();
        await held;
        return read(folder);
      };

      const building = buildVersion(
        v1,
        { name: "fix-login", repo },
        { ...deps, signal: stopping.signal },
      );

      await expect(building).resolves.toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: stoppedRule })],
      });
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(gitState.reads).toEqual([repo]);
      expect(progress.listPendingBuilds()).toEqual([]);
      expect(await fs.folders(`${home}/workspaces`)).toEqual([]);
      expect(agents.opened).toEqual([]);
      await expectNothingDone(fs, worktree);
    });
  });

  describe("the blueprint version", () => {
    const twoVersions = () =>
      setup({
        flows: [
          onMainFlow([agent("p1")], []),
          onMainFlow([agent("p1"), agent("s1")], [thenWire("p1", "s1")]),
        ].map((saved) => withConfig(saved, { repo, base: "main" })),
      });

    it("builds the chosen version and records it with its flow version", async () => {
      const { fs, deps } = twoVersions();

      const result = await buildVersion(v1, { name: "fix-login", repo }, deps);

      if (!result.ok) throw new Error("build failed");
      expect((await builtOn(fs)).map((build) => build.id)).toEqual([result.record.id]);
      expect(result.record.source).toEqual(v1);
      expect(result.record.nodes.map((node) => node.nodeId)).toEqual([
        "workspace-1-start",
        "workspace-1-stop",
        "start",
        "p1",
        "stop",
      ]);
    });

    it("names only the flow and version in the build, whatever else the reference carries", async () => {
      const { flows, fs, deps } = twoVersions();
      const latest = flows.loadLatest();
      if (latest === null) throw new Error("nothing saved");

      const result = await buildVersion(latest, { name: "fix-login", repo }, deps);

      if (!result.ok) throw new Error("build failed");
      expect(result.record.source).toEqual({ flowId: "flow-1", version: 2 });
      const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`));
      expect(manifest).not.toHaveProperty("source");
    });

    it("gives each version its own build", async () => {
      const { fs, deps } = twoVersions();

      const one = await buildVersion(v1, { name: "one", repo }, deps);
      const two = await buildVersion({ flowId: "flow-1", version: 2 }, { name: "two", repo }, deps);

      if (!one.ok || !two.ok) throw new Error("build failed");
      expect([one.record.source, two.record.source]).toEqual([
        { flowId: "flow-1", version: 1 },
        { flowId: "flow-1", version: 2 },
      ]);
      expect((await builtOn(fs)).map((build) => build.name).sort()).toEqual(["one", "two"]);
    });
  });

  describe("the build's snapshot", () => {
    const request = { name: "fix-login", repo, base: "main" };

    const labelled = (label: string): Flow => {
      const base = ticketFlow({});
      const nodes = base.nodes.map((node) => (node.id === "p1" ? { ...node, label } : node));
      return { ...base, nodes: [...nodes, agent("loose")] as Flow["nodes"] };
    };

    const startedFrom = async (t: ReturnType<typeof setup>) => {
      const saved = t.flows.load(v1);
      if (saved === null) throw new Error("nothing saved");
      const origin: BuildOrigin = {
        source: v1,
        blueprint: { name: saved.name, version: saved.version },
      };
      const started = await startBuild(saved.flow, request, t.deps, origin);
      if (!("kind" in started)) throw new Error(errorMessages(started).join("; "));
      return { saved, started };
    };

    it("keeps the version as saved, its blueprint name and its picture with the pending build", async () => {
      const t = setup({ flows: [labelled("Planner")] });

      const { saved, started } = await startedFrom(t);

      expect(t.progress.buildSnapshot({ pendingId: started.pendingId })).toEqual({
        pendingId: started.pendingId,
        buildId: null,
        blueprintName: saved.name,
        version: 1,
        svg: flowSvg(labelled("Planner")),
        flow: mainFlowOnly(labelled("Planner")),
      });
    });

    it("records the pending build, its events and its snapshot in the build-progress store", async () => {
      const t = setup({ flows: [labelled("Planner")] });
      const { saved, started } = await startedFrom(t);

      const result = await runBuild(started, saved.flow, request, t.deps, {
        source: v1,
        blueprint: { name: saved.name, version: saved.version },
      });

      if (!result.ok) throw new Error("build failed");
      expect(t.progress.pendingBuild(started.pendingId)).toMatchObject({
        name: "fix-login",
        outcome: "built",
        buildId: result.record.id,
      });
      expect(stepsOf(t.progress, started.pendingId)).toEqual(builtSteps);
      expect(t.progress.buildSnapshot({ buildId: result.record.id })).not.toBeNull();
    });

    it("is read by the build's id once the build is recorded", async () => {
      const { progress, deps } = setup({ flows: [labelled("Planner")] });

      const result = await buildVersion(v1, request, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const snapshot = progress.buildSnapshot({ buildId: result.record.id });
      expect(snapshot).toEqual(
        expect.objectContaining({
          buildId: result.record.id,
          version: 1,
          svg: flowSvg(labelled("Planner")),
          flow: mainFlowOnly(labelled("Planner")),
        }),
      );
    });

    it("records the build with the manifest exactly as it was locked", async () => {
      const { fs, deps } = setup({ flows: [labelled("Planner")] });

      const result = await buildVersion(v1, request, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const locked = await fs.readFile(`${result.dir}/manifest.json`);
      expect(result.record.manifest).toBe(locked);
    });

    it("keeps the old label after the blueprint is saved again with the Agent renamed", async () => {
      const { progress, flows, fs, deps } = setup({ flows: [labelled("Planner")] });
      const result = await buildVersion(v1, request, deps);
      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);

      flows.save(labelled("Reviewer"), "flow-1");

      expect(flows.loadLatest()?.version).toBe(2);
      const snapshot = progress.buildSnapshot({ buildId: result.record.id });
      const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
      expect(oneSession(manifest).nodes.find((node) => node.id === "p1")?.label).toBe("Planner");
      expect(snapshot?.svg).toContain("Planner");
      expect(snapshot?.svg).not.toContain("Reviewer");
    });

    it("is not written for a flow given as a file", async () => {
      const { progress, deps } = setup();

      const started = await startBuild(ticketFlow(), request, deps);

      if (!("kind" in started)) throw new Error(errorMessages(started).join("; "));
      expect(progress.buildSnapshot({ pendingId: started.pendingId })).toBeNull();
    });
  });

  describe("a host that uses a library", () => {
    const request = { name: "fix-login", repo, base: "main" };
    const host = (label = "Android App") =>
      withConfig(onMainFlow([libraryNode(label)], []), ticketConfig);

    const withLibrary = (library: Flow, saved = host()) => {
      const t = setup({ flows: [saved], flowIds: ids("flow-1", libraryId) });
      t.flows.save(library, { name: "Android" });
      return t;
    };

    const nodeIn = (flow: Flow | undefined, id: string) =>
      flow?.nodes.find((node) => node.id === id);

    const android = "/repos/android";
    const sessionLibrary = parseFlow({
      nodes: [
        trigger("canvas-start"),
        trigger("s-start"),
        agent("plan"),
        output("s-stop"),
        output("canvas-stop"),
      ],
      wires: [
        wire("canvas-start", "out", "session-1", "flow-in"),
        thenWire("s-start", "plan"),
        thenWire("plan", "s-stop"),
        wire("session-1", "flow-out", "canvas-stop", "in"),
      ],
      containers: [
        sessionContainer(["s-start", "plan", "s-stop"], {
          name: "android",
          repo: android,
          branch: "main",
        }),
      ],
      settings: flowSettings,
    });

    it("builds the expanded flow, with the host's settings, not the library's", async () => {
      const t = withLibrary(nodeLibrary("Planner"));
      const saved = t.flows.load(v1);
      if (saved === null) throw new Error("nothing saved");

      const started = await startBuild(saved.flow, request, t.deps, {
        source: v1,
        blueprint: { name: saved.name, version: saved.version },
      });

      if (!("kind" in started)) throw new Error(errorMessages(started).join("; "));
      const frozen = t.progress.buildSnapshot({ pendingId: started.pendingId })?.flow;
      expect(nodeIn(frozen, "android-app-plan")?.label).toBe("Planner");
      expect(frozen?.nodes.filter((node) => node.type === "library")).toEqual([]);
      expect(frozen?.settings).toEqual({ ...flowSettings, variables: [] });
    });

    it("keeps the old Agent label in the build after the library is changed and saved", async () => {
      const t = withLibrary(nodeLibrary("Planner"));
      const result = await buildVersion(v1, request, t.deps);
      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);

      t.flows.save(nodeLibrary("Reviewer"), libraryId);

      const frozen = t.progress.buildSnapshot({ buildId: result.record.id })?.flow;
      const manifest = JSON.parse(await t.fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
      expect(t.flows.loadLatest(libraryId)?.version).toBe(2);
      expect(nodeIn(frozen, "android-app-plan")?.label).toBe("Planner");
      expect(oneSession(manifest).nodes.find((node) => node.id === "android-app-plan")?.label).toBe(
        "Planner",
      );
    });

    it("builds a host whose library branches on a variable it defines", async () => {
      const branching = parseFlow({
        nodes: [
          trigger("canvas-start"),
          agent("review", {
            settings: { produces: [{ variable: "approved", trueIf: "fine", falseIf: "broken" }] },
          }),
          branch("decide", "approved"),
          output("canvas-stop"),
        ],
        wires: [
          thenWire("canvas-start", "review"),
          thenWire("review", "decide"),
          wire("decide", "true", "canvas-stop", "in"),
          wire("decide", "false", "canvas-stop", "in"),
        ],
        containers: [],
        settings: flowSettings,
      });
      const t = withLibrary(branching);

      const result = await buildVersion(v1, request, t.deps);

      expect(result.ok ? [] : errorMessages(result)).toEqual([]);
    });

    describe("a library with a Mandatory input", () => {
      const needingApproval = parseFlow({
        ...nodeLibrary("Planner"),
        settings: {
          ...flowSettings,
          variables: [
            { name: "approved", type: "true/false", options: [], mode: "mandatory", role: "input" },
          ],
        },
      });

      const unassigned = (id: string, libraryId: string, label: string) => ({
        ...libraryNode(label),
        id,
        settings: { libraryId, label, overrides: {}, inputs: {}, outputs: {} },
      });

      it("refuses a host whose Library node leaves it unassigned, with the library-inputs problem", async () => {
        const saved = withConfig(
          onMainFlow([unassigned("use", libraryId, "Android App")], []),
          ticketConfig,
        );
        const t = withLibrary(needingApproval, saved);

        const started = await startBuild(saved, request, t.deps);

        expect("errors" in started ? started.errors : []).toEqual([
          {
            rule: "library-inputs",
            node: "use",
            field: "inputs.approved",
            message: 'Input "approved" is Mandatory and has no value.',
          },
        ]);
        await expectNothingDone(t.fs, t.worktree);
      });

      it("refuses a host whose library uses it unassigned, with the expansion's library-use problem", async () => {
        const wrapping = parseFlow({
          nodes: [
            trigger("canvas-start"),
            unassigned("inner", "flow-3", "Inner"),
            output("canvas-stop"),
          ],
          wires: [thenWire("canvas-start", "inner"), thenWire("inner", "canvas-stop")],
          containers: [],
          settings: flowSettings,
        });
        const t = setup({ flows: [host()], flowIds: ids("flow-1", "flow-2", "flow-3") });
        t.flows.save(nodeLibrary("Planner"), { name: "Wrapping" });
        t.flows.save(needingApproval, { name: "Needing approval" });
        t.flows.save(wrapping, libraryId);

        const started = await startBuild(host(), request, t.deps);

        expect("errors" in started ? started.errors : []).toEqual([
          { rule: "library-use", message: 'Inner has no value for its Mandatory input "approved"' },
        ]);
        await expectNothingDone(t.fs, t.worktree);
      });
    });

    it("is refused with the library-use problem when its library is a workflow", async () => {
      const t = withLibrary(ticketFlow());

      const started = await startBuild(host(), request, t.deps);

      expect(errorMessages(started)).toEqual([
        'Android App names "Android", which is a workflow; only node and session libraries can be used.',
      ]);
      await expectNothingDone(t.fs, t.worktree);
    });

    it("gives the dialog's repo to no session once a session library adds a second", async () => {
      const web = "/repos/web";
      const own = withConfig(onMainFlow([agent("p1")], []), { repo: web, base: "main" });
      const atCanvasLevel = parseFlow({
        ...own,
        nodes: [...own.nodes, libraryNode("Android App")],
        wires: [
          ...own.wires.filter(
            (each) => !(each.from.node === "workspace-1" && each.to.node === "canvas-stop"),
          ),
          wire("workspace-1", "flow-out", "use", "in"),
          thenWire("use", "canvas-stop"),
        ],
      });
      const t = withLibrary(sessionLibrary, atCanvasLevel);
      const gitState = new FakeGitState(
        {
          [repo]: { kind: "branch", name: "main" },
          [web]: { kind: "branch", name: "main" },
          [android]: { kind: "branch", name: "main" },
        },
        { branches: { [repo]: ["main"], [web]: ["main"], [android]: ["main"] } },
      );

      const result = await buildVersion(v1, request, { ...t.deps, gitState });

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      expect(t.worktree.calls.map((call) => call.repo).sort()).toEqual([android, web]);
    });

    it("builds a session library left unwired beside the workspace", async () => {
      const own = withConfig(onMainFlow([agent("p1")], []), ticketConfig);
      const loose = parseFlow({ ...own, nodes: [...own.nodes, libraryNode("Android App")] });
      const t = withLibrary(sessionLibrary, loose);
      const gitState = new FakeGitState(
        { [repo]: { kind: "branch", name: "main" }, [android]: { kind: "branch", name: "main" } },
        { branches: { [repo]: ["main"], [android]: ["main"] } },
      );

      const result = await buildVersion(v1, request, { ...t.deps, gitState });

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const frozen = t.progress.buildSnapshot({ buildId: result.record.id })?.flow;
      expect(frozen?.nodes.map((node) => node.id)).toContain("android-app-plan");
    });

    it("still refuses a blueprint without a workspace", async () => {
      const { fs, worktree, deps } = setup();

      const started = await startBuild(nodeLibrary("Planner"), request, deps);

      expect(errorMessages(started)).toEqual([libraryBuildReason]);
      await expectNothingDone(fs, worktree);
    });

    describe("libraries that loop", () => {
      const using = (id: string, usedId: string, label: string) => ({
        ...libraryNode(label),
        id,
        settings: { libraryId: usedId, label, overrides: {} },
      });

      const usingLibrary = (usedId: string): Flow =>
        parseFlow({
          nodes: [trigger("canvas-start"), using("inner", usedId, "Inner"), output("canvas-stop")],
          wires: [thenWire("canvas-start", "inner"), thenWire("inner", "canvas-stop")],
          containers: [],
          settings: flowSettings,
        });

      const looped = (saved: Flow) => {
        const t = setup({ flows: [saved], flowIds: ids("flow-1", "flow-2", "flow-3") });
        t.flows.save(nodeLibrary("Planner"), { name: "Loop A" });
        t.flows.save(usingLibrary("flow-2"), { name: "Loop B" });
        t.flows.save(usingLibrary("flow-3"), "flow-2");
        return t;
      };

      const loopMessage = "Loop A makes a loop: Loop A → Loop B → Loop A";

      it("is refused with one library-loops problem naming the path", async () => {
        const t = looped(host());

        const started = await startBuild(host(), request, t.deps);

        expect("errors" in started ? started.errors.map(({ rule }) => rule) : []).toEqual([
          "library-loops",
        ]);
        expect(errorMessages(started)).toEqual([loopMessage]);
        await expectNothingDone(t.fs, t.worktree);
      });

      it("is refused when the loop is only through a library node off the main flow", async () => {
        const offPath = withConfig(
          intoSession(onMainFlow([agent("p1")], []), [libraryNode("Android App")] as Flow["nodes"]),
          ticketConfig,
        );
        const t = looped(offPath);

        const started = await startBuild(offPath, request, t.deps);

        expect(errorMessages(started)).toEqual([loopMessage]);
        await expectNothingDone(t.fs, t.worktree);
      });

      it("builds a host whose two libraries share a third", async () => {
        const shared = withConfig(
          onMainFlow(
            [using("android", "flow-2", "Android App"), using("ios", "flow-3", "iOS App")],
            [thenWire("android", "ios")],
          ),
          ticketConfig,
        );
        const t = setup({ flows: [shared], flowIds: ids("flow-1", "flow-4", "flow-2", "flow-3") });
        t.flows.save(nodeLibrary("Planner"), { name: "Shared" });
        t.flows.save(usingLibrary("flow-4"), { name: "Android" });
        t.flows.save(usingLibrary("flow-4"), { name: "iOS" });

        const result = await buildVersion(v1, request, t.deps);

        if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
        expect(result.ok).toBe(true);
      });
    });
  });

  describe("only the main flow", () => {
    const request = { name: "fix-login", repo, base: "main" };

    const withExtras = (base: Flow, nodes: Flow["nodes"], wires: Flow["wires"] = []): Flow =>
      withConfig(intoSession(base, nodes, wires), ticketConfig);

    const sprawling = () =>
      withExtras(
        onMainFlow([agent("a")], []),
        [agent("b"), agent("c"), agent("d")] as Flow["nodes"],
        [thenWire("c", "d")] as Flow["wires"],
      );

    const ignored = ["b", "c", "d"];

    const piecesOf = async (source: Flow, nodeIds: readonly string[]) => {
      const laid = await layDown(source, {
        home,
        workspace: {
          id: firstId,
          name: request.name,
          repo,
          base: "main",
          branch: "flowdeck/fix-login-0f3a9c2e",
          branchCreated: true,
          runLogScript: "flowdeck-run-log",
          workspaceRunScript: "flowdeck-workspace-run",
        },
      });
      if (!laid.ok) throw new Error("the flow does not lay down");
      const manifest = JSON.parse(
        laid.files.find((file) => file.path === "manifest.json")?.content ?? "{}",
      ) as Manifest;
      return oneSession(manifest).nodes.flatMap((node) =>
        nodeIds.includes(node.id) && node.file !== undefined ? [node.file] : [],
      );
    };

    it("builds the nodes reached from Start, leaving loose nodes, their wires and their pieces out", async () => {
      const { fs, deps } = setup({ flows: [sprawling()] });
      const loosePieces = await piecesOf(sprawling(), ignored);

      const result = await buildVersion(v1, request, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
      expect(oneSession(manifest).nodes.map((node) => node.id)).toEqual(["start", "a", "stop"]);
      expect(
        oneSession(manifest).wires.filter(
          (wire) => ignored.includes(wire.from.node) || ignored.includes(wire.to.node),
        ),
      ).toEqual([]);
      expect(loosePieces).not.toEqual([]);
      for (const piece of loosePieces) {
        expect(Object.keys(manifest.files)).not.toContain(piece);
        expect(await fs.exists(`${result.dir}/${piece}`)).toBe(false);
      }
    });

    it("builds with a loose Agent's blank instructions, and refuses them on the main flow", async () => {
      const blank = { settings: { instructions: "  " } };
      const loose = withExtras(onMainFlow([agent("a")], []), [agent("b", blank)] as Flow["nodes"]);
      const wired = withConfig(
        onMainFlow([agent("a"), agent("b", blank)], [thenWire("a", "b")]),
        ticketConfig,
      );

      const built = await buildVersion(v1, request, setup({ flows: [loose] }).deps);
      const refusedOnMain = await startBuild(wired, request, setup().deps);

      expect(errorMessages(built)).toEqual([]);
      expect(built.ok).toBe(true);
      expect(refusedOnMain).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: "required-settings", node: "b" })],
      });
    });

    it("leaves a loose node library out of the build, like a loose Agent", async () => {
      const base = ticketFlow();
      const withLooseNodes = parseFlow({
        ...base,
        nodes: [...base.nodes, agent("loose"), libraryNode("Android App")],
      });
      const t = setup({ flows: [withLooseNodes], flowIds: ids("flow-1", libraryId) });
      t.flows.save(nodeLibrary("Planner"), { name: "Android" });
      const leftOut = (id: string) =>
        id === "loose" || id === "use" || id.startsWith("android-app");

      const result = await buildVersion(v1, request, t.deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      const frozen = t.progress.buildSnapshot({ buildId: result.record.id })?.flow;
      const manifest = JSON.parse(await t.fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
      expect(frozen?.nodes.map((node) => node.id).filter(leftOut)).toEqual([]);
      expect(
        manifestNodes(manifest)
          .map((node) => node.id)
          .filter(leftOut),
      ).toEqual([]);
    });

    it.each([
      [
        "no Start",
        "one-start",
        withConfig(flow([agent("a"), output("stop")], [thenWire("a", "stop")]), ticketConfig),
      ],
      [
        "two Starts",
        "one-start",
        withExtras(onMainFlow([agent("a")], []), [trigger("again")] as Flow["nodes"]),
      ],
      [
        "a Stop only off the main flow",
        "stop-required",
        withConfig(
          flow([trigger("start"), agent("a"), output("stop")], [thenWire("start", "a")]),
          ticketConfig,
        ),
      ],
    ])("refuses a blueprint with %s at Build, naming %s", async (_, rule, source) => {
      const { progress, deps } = setup();

      const result = await startBuild(source, request, deps);

      expect(result).toEqual({
        ok: false,
        errors: expect.arrayContaining([expect.objectContaining({ rule })]),
      });
      expect(progress.listPendingBuilds()).toEqual([]);
    });
  });

  describe("a build per session container", () => {
    const android = "/repos/android";
    const ios = "/repos/ios";
    const web = "/repos/web";
    const request: BuildRequest = {
      name: "fix-login",
      branch: { mode: "new", name: "flowdeck/fix-login", base: "main" },
    };
    const everyRepo: Record<string, FolderState> = {
      [android]: { kind: "branch", name: "main" },
      [ios]: { kind: "branch", name: "develop" },
      [web]: { kind: "branch", name: "main" },
    };

    const built = async (saved: Flow, states = everyRepo, given = request) => {
      const t = setup({ flows: [saved] });
      const gitState = new FakeGitState(states, {
        branches: { [android]: ["main"], [ios]: ["develop"], [web]: ["main"] },
      });
      const deps = { ...t.deps, gitState };
      const started = await startBuild(saved, given, deps);
      const result =
        "kind" in started
          ? await runBuild(started, saved, given, deps).catch((error: unknown) => error)
          : started;
      const events = "kind" in started ? eventsOf(t.progress, started.pendingId) : [];
      return { ...t, gitState, started, result, events, dir: `${home}/workspaces/${firstId}` };
    };

    const sameRepoTwice = () =>
      sessionsWorkflow([
        { name: "web-a", repo: web, branch: "main" },
        { name: "web-b", repo: web, branch: "main" },
      ]);

    it("cuts one worktree per session container, from its own base in its own repo, on the dialog branch suffixed with its slug", async () => {
      const { worktree, fs, dir } = await built(twoSessionWorkflow());

      expect(worktree.calls).toEqual([
        {
          repo: android,
          base: "main",
          branch: "flowdeck/fix-login-android",
          create: true,
          path: `${dir}/android`,
        },
        {
          repo: ios,
          base: "develop",
          branch: "flowdeck/fix-login-ios",
          create: true,
          path: `${dir}/ios`,
        },
      ]);
      const manifest = JSON.parse(await fs.readFile(`${dir}/manifest.json`)) as Manifest;
      expect(
        manifest.containers
          .filter((container) => container.kind === "session")
          .map(({ slug, worktree }) => ({ slug, worktree })),
      ).toEqual([
        { slug: "android", worktree: `${dir}/android` },
        { slug: "ios", worktree: `${dir}/ios` },
      ]);
    });

    it("writes one worktree event and one build.json container per session container", async () => {
      const { fs, events, dir } = await built(twoSessionWorkflow());

      expect(events.filter((event) => event.type === "worktree")).toEqual([
        expect.objectContaining({
          status: "done",
          path: `${dir}/android`,
          branch: "flowdeck/fix-login-android",
          base: "main",
          branchCreated: true,
        }),
        expect.objectContaining({
          status: "done",
          path: `${dir}/ios`,
          branch: "flowdeck/fix-login-ios",
          base: "develop",
          branchCreated: true,
        }),
      ]);
      expect(await containersOn(fs)).toEqual([
        {
          container: "android",
          repo: android,
          base: "main",
          branch: "flowdeck/fix-login-android",
          branchCreated: true,
          worktree: `${dir}/android`,
        },
        {
          container: "ios",
          repo: ios,
          base: "develop",
          branch: "flowdeck/fix-login-ios",
          branchCreated: true,
          worktree: `${dir}/ios`,
        },
      ]);
    });

    it("writes build.json at lock: the recorded build's name, the build time and each container's worktree", async () => {
      const t = setup({ flows: [twoSessionWorkflow()] });
      const gitState = new FakeGitState(everyRepo, {
        branches: { [android]: ["main"], [ios]: ["develop"], [web]: ["main"] },
      });
      const deps = { ...t.deps, gitState };
      const started = await startBuild(twoSessionWorkflow(), request, deps);
      if (!("kind" in started)) throw new Error("the build did not start");
      const result = await runBuild(started, twoSessionWorkflow(), request, deps);
      if (!result.ok) throw new Error("the build failed");
      const dir = `${home}/workspaces/${firstId}`;

      const written = buildIdentitySchema.parse(
        JSON.parse(await t.fs.readFile(`${dir}/${buildIdentityFile}`)),
      );

      expect(written).toEqual(
        buildIdentity({
          name: result.record.name,
          createdAt: startedAt,
          worktrees: [
            {
              container: "android",
              repo: android,
              base: "main",
              branch: "flowdeck/fix-login-android",
              branchCreated: true,
              path: `${dir}/android`,
            },
            {
              container: "ios",
              repo: ios,
              base: "develop",
              branch: "flowdeck/fix-login-ios",
              branchCreated: true,
              path: `${dir}/ios`,
            },
          ],
        }),
      );
      expect(
        written.containers.map(({ container, worktree }) => ({ container, worktree })),
      ).toEqual([
        { container: "android", worktree: `${dir}/android` },
        { container: "ios", worktree: `${dir}/ios` },
      ]);
    });

    it("marks each container's pieces waiting under the container's own folder", async () => {
      const { events } = await built(twoSessionWorkflow());

      expect(
        events.filter((event) => event.type === "component" && event.status === "waiting"),
      ).toEqual([
        expect.objectContaining({
          path: "sessions/android/plugin/agents/plan.md",
          kind: "agent",
          nodeIds: ["session-1-plan"],
        }),
        expect.objectContaining({
          path: "sessions/ios/plugin/agents/plan.md",
          kind: "agent",
          nodeIds: ["session-2-plan"],
        }),
      ]);
    });

    it("cuts two worktrees on two branches in two folders for two containers on the same repo and branch", async () => {
      const { worktree, dir } = await built(sameRepoTwice());

      expect(
        worktree.calls.map(({ repo, base, branch, path }) => ({ repo, base, branch, path })),
      ).toEqual([
        {
          repo: web,
          base: "main",
          branch: "flowdeck/fix-login-web-a",
          path: `${dir}/web-a`,
        },
        {
          repo: web,
          base: "main",
          branch: "flowdeck/fix-login-web-b",
          path: `${dir}/web-b`,
        },
      ]);
    });

    it("refuses a session container whose repo is missing, naming it, before any worktree is cut", async () => {
      const { progress, fs, worktree, result } = await built(twoSessionWorkflow(), {
        [android]: { kind: "branch", name: "main" },
      });

      expect(result).toEqual({
        ok: false,
        errors: [{ rule: "build-repo", message: `${ios} does not exist.` }],
      });
      expect(progress.listPendingBuilds()).toEqual([]);
      await expectNothingDone(fs, worktree);
    });

    it("refuses a session container with no base, naming it, before any worktree is cut", async () => {
      const noBase = sessionsWorkflow([
        { name: "android", repo: android, branch: "main" },
        { name: "ios", repo: ios, branch: "" },
      ]);

      const { fs, worktree, result } = await built(noBase);

      expect(result).toEqual({
        ok: false,
        errors: [
          expect.objectContaining({
            rule: "session-settings",
            container: "session-2",
            field: "branch",
          }),
        ],
      });
      await expectNothingDone(fs, worktree);
    });

    it.each<
      [
        string,
        NonNullable<BuildRequest["branch"]>,
        { base: string; branch: string; create: boolean },
      ]
    >([
      [
        "an existing branch",
        { mode: "existing", name: "feat-y" },
        { base: "main", branch: "feat-y", create: false },
      ],
      [
        "a new branch",
        { mode: "new", name: "flowdeck/fix-login", base: "develop" },
        { base: "develop", branch: "flowdeck/fix-login", create: true },
      ],
    ])(
      "with one session, cuts %s in the dialog's repo, unsuffixed, under the session's folder",
      async (_label, branch, cut) => {
        const oneSession = sessionsWorkflow([
          { name: "web", repo: "/elsewhere", branch: "release" },
        ]);
        const t = setup({ flows: [oneSession], branches: ["main", "develop", "feat-y"] });
        const given: BuildRequest = { name: "fix-login", repo, base: "main", branch };

        const started = await startBuild(oneSession, given, t.deps);
        if ("kind" in started)
          await runBuild(started, oneSession, given, t.deps).catch(() => undefined);

        expect(t.worktree.calls).toEqual([
          { repo, ...cut, path: `${home}/workspaces/${firstId}/web` },
        ]);
      },
    );

    it("denies each session Edit on the workspace folder by both its given and its real path", async () => {
      const saved = twoSessionWorkflow();
      const t = setup({ flows: [saved] });
      t.fs.link(home, "/private/real-home");
      const gitState = new FakeGitState(everyRepo, {
        branches: { [android]: ["main"], [ios]: ["develop"], [web]: ["main"] },
      });
      const deps = { ...t.deps, gitState };
      const started = await startBuild(saved, request, deps);
      if (!("kind" in started)) throw new Error("the build did not start");
      await runBuild(started, saved, request, deps);
      const given = `/${home}/workspaces/${firstId}/workspace/**`;
      const real = `//private/real-home/workspaces/${firstId}/workspace/**`;

      for (const slug of ["android", "ios"]) {
        const settings = JSON.parse(
          await t.fs.readFile(`${home}/workspaces/${firstId}/sessions/${slug}/settings.json`),
        );
        expect(settings.permissions.deny).toEqual([`Edit(${given})`, `Edit(${real})`]);
      }
    });

    it("writes no Write path rules, which Claude Code never matches", async () => {
      const saved = twoSessionWorkflow();
      const t = setup({ flows: [saved] });
      const gitState = new FakeGitState(everyRepo, {
        branches: { [android]: ["main"], [ios]: ["develop"], [web]: ["main"] },
      });
      const deps = { ...t.deps, gitState };
      const started = await startBuild(saved, request, deps);
      if (!("kind" in started)) throw new Error("the build did not start");
      await runBuild(started, saved, request, deps);

      for (const slug of ["android", "ios"]) {
        const settings = JSON.parse(
          await t.fs.readFile(`${home}/workspaces/${firstId}/sessions/${slug}/settings.json`),
        );
        const writeRules = settings.permissions.deny.filter((rule: string) =>
          rule.startsWith("Write("),
        );

        expect(writeRules).toEqual([]);
      }
    });

    it("writes android–ios peers into their CLAUDE.md files, the pair into the workspace's and the manifest, and nothing into web's", async () => {
      const saved: Flow = {
        ...sessionsWorkflow([
          { name: "android", repo: android, branch: "main" },
          { name: "ios", repo: ios, branch: "develop" },
          { name: "web", repo: web, branch: "main" },
        ]),
        connections: [{ id: "c1", between: ["session-1", "session-2"] }],
      };
      const { fs, result, dir } = await built(saved);
      const read = (path: string) => fs.readFile(`${dir}/${path}`);

      expect(errorMessages(result as BuildResult)).toEqual([]);
      const androidMd = await read("sessions/android/CLAUDE.md");
      expect(androidMd).toContain("\n## Connected sessions\n");
      expect(androidMd).toContain("\n- ios (ios): FD_SESSION_IOS_TMUX\n");
      expect(androidMd).not.toContain("web (web)");
      const iosMd = await read("sessions/ios/CLAUDE.md");
      expect(iosMd).toContain("\n- android (android): FD_SESSION_ANDROID_TMUX\n");
      expect(await read("sessions/web/CLAUDE.md")).not.toContain("## Connected sessions");
      const workspaceMd = await read("workspace/CLAUDE.md");
      expect(workspaceMd).toContain("\n## Connected sessions\n");
      expect(workspaceMd.split("\n").filter((line) => line.includes(") and "))).toEqual([
        "- android (android) and ios (ios)",
      ]);
      expect(JSON.parse(await read("manifest.json")).connections).toEqual([["android", "ios"]]);
    });

    it("refuses a workspace with no session container", async () => {
      const { worktree, fs, result } = await built(sessionsWorkflow([]), everyRepo, {
        name: "fix-login",
      });

      expect(result).toEqual(expect.objectContaining({ ok: false }));
      expect(errorMessages(result as BuildResult)).toContain(
        "A workflow needs at least one session container to build.",
      );
      expect(worktree.calls).toEqual([]);
      expect(await builtOn(fs)).toEqual([]);
    });

    it.each<[string, () => Flow, BuildRequest]>([
      ["two session containers", twoSessionWorkflow, request],
    ])("records no repo, base or branch for a build with %s", async (_label, saved, given) => {
      const { result } = await built(saved(), everyRepo, given);

      expect(result).toEqual(
        expect.objectContaining({
          ok: true,
          record: expect.objectContaining({ repo: null, base: null, branch: null }),
        }),
      );
    });
  });

  describe("the build bridge", () => {
    const request = { name: "fix-login", repo, base: "main" };

    const sessionPart = (id: string) => ({
      nodes: [trigger(`${id}-start`), agent(`${id}-a`), output(`${id}-stop`)],
      wires: [thenWire(`${id}-start`, `${id}-a`), thenWire(`${id}-a`, `${id}-stop`)],
      container: sessionContainer([`${id}-start`, `${id}-a`, `${id}-stop`], {
        id,
        name: id,
        repo,
      }),
    });

    const workspacePart = (extra: string[] = []) => ({
      nodes: [
        trigger("workspace-start"),
        ...extra.map((id) => agent(id)),
        output("workspace-stop"),
      ],
      wires: [thenWire("workspace-start", "workspace-stop")],
      container: workspaceContainer(["workspace-start", ...extra, "workspace-stop"]),
    });

    type Part = { nodes: unknown[]; wires: unknown[]; container: unknown };

    const shaped = (...parts: Part[]): Flow => {
      const built = flow(
        parts.flatMap((part) => part.nodes),
        parts.flatMap((part) => part.wires),
        flowSettings,
        { containers: parts.map((part) => part.container) },
      );
      return built.containers.some((container) => container.kind === "workspace")
        ? canvasPath(built)
        : built;
    };

    const refusedWith = async (source: Flow) => {
      const { progress, fs, worktree, gitState, deps } = setup();
      const result = await startBuild(source, request, deps);
      expect(result).toEqual({ ok: false, errors: [expect.anything()] });
      expect(progress.listPendingBuilds()).toEqual([]);
      expect(gitState.reads).toEqual([]);
      await expectNothingDone(fs, worktree);
      return errorMessages(result)[0] ?? "";
    };

    it("refuses a library, saying a library cannot be built", async () => {
      const message = await refusedWith(shaped(sessionPart("session-1")));

      expect(message).toMatch(/library/i);
      expect(message).toMatch(/cannot be built/i);
    });

    it("builds a workspace holding an Agent", async () => {
      const saved = shaped(workspacePart(["workspace-a"]), sessionPart("session-1"));
      const { deps } = setup();

      const started = await startBuild(saved, request, deps);
      expect(errorMessages(started)).toEqual([]);
      if (!("kind" in started)) return;
      const result = await runBuild(started, saved, request, deps);

      expect(errorMessages(result)).toEqual([]);
      expect(result.ok).toBe(true);
    });

    it("builds one workspace and one session from the repo and base the request gives, written onto the session container", async () => {
      const unset = {
        ...sessionPart("session-1"),
        container: sessionContainer(["session-1-start", "session-1-a", "session-1-stop"], {
          name: "session-1",
          repo: "",
          branch: "",
        }),
      };
      const saved = shaped(workspacePart(), unset);
      const kept = structuredClone(saved);
      const { fs, worktree, gitState, deps } = setup();

      const started = await startBuild(saved, request, deps);
      if (!("kind" in started)) throw new Error(errorMessages(started).join("; "));
      const result = await runBuild(started, saved, request, deps);

      if (!result.ok) throw new Error(`build failed: ${errorMessages(result).join("; ")}`);
      expect(gitState.reads).toEqual([repo]);
      expect(worktree.calls).toEqual([expect.objectContaining({ repo, base: "main" })]);
      const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`)) as Manifest;
      expect(manifest.containers.find((container) => container.kind === "session")).toMatchObject({
        repo,
        base: "main",
      });
      expect(saved).toStrictEqual(kept);
    });
  });
});

describe("buildInputsSchema", () => {
  it.each([
    ["no branch, as saved before builds chose one", { repo, base: "main" }],
    ["a new branch", { repo, branch: { mode: "new", name: "flowdeck/fix-login", base: "main" } }],
    ["an existing branch", { repo, branch: { mode: "existing", name: "feat-y" } }],
  ])("reads inputs with %s", (_label, inputs) => {
    expect(buildInputsSchema.parse(inputs)).toEqual(inputs);
  });

  it("drops the values an older build's inputs kept", () => {
    expect(
      buildInputsSchema.parse({ values: { ticket: "FD-1", ship: false }, repo, base: "main" }),
    ).toEqual({ repo, base: "main" });
  });

  it("refuses a branch of an unknown mode", () => {
    expect(
      buildInputsSchema.safeParse({ branch: { mode: "remote", name: "feat-y" } }).success,
    ).toBe(false);
  });
});

describe("buildResumeOf", () => {
  const session: BuildEvent = {
    type: "session",
    name: "fd-build-1",
    claudeSessionId: "c1",
    buildId: "b1",
    repo: "/repo",
    base: "main",
  };
  const step = (n: 1 | 2 | 3 | 4 | 5, status: "running" | "done", round?: number): BuildEvent => ({
    type: "step",
    step: n,
    status,
    ...(round === undefined ? {} : { round }),
  });
  const laidDown: BuildEvent[] = [
    step(1, "running"),
    step(1, "done"),
    session,
    step(2, "running"),
    step(2, "done"),
  ];

  it("resumes a build left in a step-3 turn, counting the turns sent", () => {
    expect(buildResumeOf([...laidDown, step(3, "running", 2)])).toEqual({
      session,
      round: 2,
      turnsSent: 1,
    });
  });

  it.each<[string, BuildEvent[]]>([
    ["has no session yet", [step(1, "running")]],
    ["is in step 4", [...laidDown, step(3, "running"), step(3, "done"), step(4, "running")]],
    [
      "has applied a merge",
      [
        ...laidDown,
        step(3, "running"),
        { type: "merge", nodeIds: ["a", "b"], piece: "plugin/agents/a.md" },
        step(3, "running"),
      ],
    ],
  ])("does not resume a build that %s", (_, events) => {
    expect(buildResumeOf(events)).toBeUndefined();
  });
});
