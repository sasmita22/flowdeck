import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GitFolderState } from "../../../src/adapters/git/git-state.js";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import {
  createEngineHandler,
  type EngineHandlerOptions,
} from "../../../src/app/engine/engine-handler.js";
import type { EnginePush } from "../../../src/app/engine/protocol.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import {
  buildIdentityFile,
  buildIdentitySchema,
} from "../../../src/core/compiler/build-identity.js";
import { flowDataPath, type FlowData } from "../../../src/core/compiler/flow-data.js";
import { sha256Hex } from "../../../src/core/compiler/hash.js";
import { workspaceDir } from "../../../src/core/compiler/build.js";
import { flowSvg } from "../../../src/core/flow/flow-svg.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import { markerOf } from "../../../src/core/run/agent-calls.js";
import { costOf, type UsageEntry } from "../../../src/core/run/budget.js";
import { deleteBuildResultSchema } from "../../../src/core/run/delete-build.js";
import { sessionWorktree } from "../../../src/core/run/workspace.js";
import type {
  BuildAgents,
  BuildAgentsOpenSpec,
  BuildTurnResult,
} from "../../../src/ports/build-agents.js";
import type { FileSystem } from "../../../src/ports/file-system.js";
import type { FlowStore } from "../../../src/ports/flow-store.js";
import type { WorktreeAddOptions, WorktreeRemoveOptions } from "../../../src/ports/worktree.js";
import { FakeBuildAgents, type FakeBuildScript } from "../../fakes/fake-build-agents.js";
import { FakeConnectorSource } from "../../fakes/fake-connector-source.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeGitState } from "../../fakes/fake-git-state.js";
import { FakePullRequests } from "../../fakes/fake-pull-requests.js";
import { FakeRunFollower } from "../../fakes/fake-run-follower.js";
import { FakeRunLock } from "../../fakes/fake-run-lock.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";
import { FakeUsageSource } from "../../fakes/fake-usage-source.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import {
  agent,
  workspaceFlow,
  loop,
  onWorkspaceMainFlow,
  output,
  sessionsWorkflow,
  thenWire,
  trigger,
} from "../../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";
import { fakeEngineBuildOptions } from "../../fixtures/fake-build-deps.js";
import { fakeClaudeSession } from "../../fixtures/fake-claude-session.js";

const git = async (repo: string, ...args: string[]): Promise<string> =>
  (await promisify(execFile)("git", ["-C", repo, ...args])).stdout;

const worktreePaths = async (repo: string): Promise<string[]> =>
  (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));

const branches = (repo: string): Promise<string> =>
  git(repo, "branch", "--list", "--format=%(refname:short)");

const stores = (flows = new FakeFlowStore()) => ({ flows });

const gitAt = (...repos: string[]) =>
  new FakeGitState(
    Object.fromEntries(repos.map((repo) => [repo, { kind: "branch" as const, name: "main" }])),
  );

const jira = { type: "http", url: "https://mcp.example.com/jira" };

const savedFlow = () =>
  workspaceFlow(
    [trigger("start"), agent("plan"), output("stop")],
    [thenWire("start", "plan"), thenWire("plan", "stop")],
  );

const newBlueprint = () => ({ flowId: null, flow: savedFlow() });

const libraryUse = (libraryId: string) => ({
  id: "use",
  label: "Library",
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId, label: "Android App", overrides: {} },
});

const nodeLibrary = (label: string): Flow =>
  parseFlow({
    nodes: [trigger("canvas-start"), { ...agent("plan"), label }, output("canvas-stop")],
    wires: [thenWire("canvas-start", "plan"), thenWire("plan", "canvas-stop")],
    containers: [],
    settings: savedFlow().settings,
  });

const labelOf = (flow: Flow | null | undefined, nodeId: string) =>
  flow?.nodes.find((node) => node.id === nodeId)?.label;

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

const failingOpen = () => {
  throw new Error("boom");
};

const runEnvironment = (fs: NodeFileSystem, now: () => number = Date.now) => {
  const claude = fakeClaudeSession();
  return { now, startEvents: claude.startEvents };
};

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

const options = (overrides: Partial<EngineHandlerOptions> = {}): EngineHandlerOptions => {
  const fs = new NodeFileSystem();
  return {
    version: "1.2.3",
    openStores: () => stores(),
    buildProgress: new FakeBuildProgressStore(),
    runLock: new FakeRunLock(),
    runFollower: new FakeRunFollower(),
    home: "/fd-home",
    publish: () => undefined,
    prepareHooks: () => ({
      kind: "ok",
      nodePath: process.execPath,
      hookScriptPath: "/fd-home/hooks/flowdeck-hook.cjs",
      guardScriptPath: "/fd-home/hooks/flowdeck-build-guard.cjs",
      webGuardScriptPath: "/fd-home/hooks/flowdeck-web-guard.cjs",
    }),
    ...fakeEngineBuildOptions(fs),
    fs,
    connectors: new FakeConnectorSource({ jira }),
    run: runEnvironment(fs),
    worktree: new FakeWorktree(),
    gitState: new FakeGitState(),
    transcriptTurns: async () => [],
    pullRequests: new FakePullRequests(),
    claudeConfig: {
      projectsDir: "/fd-home/claude/projects",
      claudeJson: "/fd-home/claude/.claude.json",
    },
    ...overrides,
  };
};

describe("createEngineHandler", async () => {
  it("answers a version request with the injected version under the request's id", async () => {
    const handler = createEngineHandler(options({ openStores: () => stores() }));

    expect(await handler.handle({ id: 1, type: "version" })).toEqual({
      id: 1,
      ok: true,
      value: "1.2.3",
    });
  });

  it("reports the store as ready when it opens", async () => {
    const handler = createEngineHandler(options({ openStores: () => stores() }));

    expect(await handler.handle({ id: 7, type: "store-status" })).toEqual({
      id: 7,
      ok: true,
      value: { kind: "ready" },
    });
  });

  it("reports the open error as the store status instead of throwing", async () => {
    const handler = createEngineHandler(options({ openStores: failingOpen }));

    expect(await handler.handle({ id: 2, type: "store-status" })).toEqual({
      id: 2,
      ok: true,
      value: { kind: "error", message: "boom" },
    });
  });

  it("opens the store once however many status requests arrive", async () => {
    let opens = 0;
    const handler = createEngineHandler(
      options({
        openStores: () => {
          opens++;
          return stores();
        },
      }),
    );

    await handler.handle({ id: 1, type: "store-status" });
    await handler.handle({ id: 2, type: "store-status" });
    await handler.handle({ id: 3, type: "store-status" });

    expect(opens).toBe(1);
  });

  it("opens the stores once across status, save and open requests", async () => {
    let opens = 0;
    const handler = createEngineHandler(
      options({
        openStores: () => {
          opens++;
          return stores();
        },
      }),
    );

    await handler.handle({ id: 1, type: "store-status" });
    await handler.handle({ id: 2, type: "save-flow", payload: newBlueprint() });
    await handler.handle({ id: 3, type: "open-flow", payload: {} });
    await handler.handle({ id: 4, type: "save-flow", payload: newBlueprint() });

    expect(opens).toBe(1);
  });

  it("saves a valid flow payload as version 1 and keeps it in the flow store", async () => {
    const flows = new FakeFlowStore({ newId: () => "flow-a" });
    const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

    expect(await handler.handle({ id: 5, type: "save-flow", payload: newBlueprint() })).toEqual({
      id: 5,
      ok: true,
      value: { kind: "saved", flowId: "flow-a", version: 1 },
    });
    expect(flows.loadLatest()).toEqual({
      flowId: "flow-a",
      name: "Untitled",
      version: 1,
      flow: savedFlow(),
    });
  });

  it("appends the next version to the same flow on a second save", async () => {
    const flows = new FakeFlowStore({ newId: () => "flow-a" });
    const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

    await handler.handle({ id: 1, type: "save-flow", payload: newBlueprint() });

    expect(
      await handler.handle({
        id: 2,
        type: "save-flow",
        payload: { flowId: "flow-a", flow: savedFlow() },
      }),
    ).toEqual({
      id: 2,
      ok: true,
      value: { kind: "saved", flowId: "flow-a", version: 2 },
    });
  });

  it("returns an error result and saves nothing when the payload is not a flow", async () => {
    const flows = new FakeFlowStore();
    const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

    expect(
      await handler.handle({
        id: 3,
        type: "save-flow",
        payload: { flowId: null, flow: { nodes: "nope" } },
      }),
    ).toEqual({
      id: 3,
      ok: true,
      value: { kind: "error", message: expect.stringMatching(/\S/) },
    });
    expect(flows.loadLatest()).toBeNull();
  });

  it("returns the store's error as an error result when the save throws", async () => {
    const flows = new FakeFlowStore();
    flows.failNextSave(new Error("disk full"));
    const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

    expect(await handler.handle({ id: 4, type: "save-flow", payload: newBlueprint() })).toEqual({
      id: 4,
      ok: true,
      value: { kind: "error", message: "disk full" },
    });
    expect(flows.loadLatest()).toBeNull();
  });

  it("returns errors for save and open when the stores fail to open", async () => {
    const handler = createEngineHandler(options({ openStores: failingOpen }));

    expect(await handler.handle({ id: 1, type: "save-flow", payload: newBlueprint() })).toEqual({
      id: 1,
      ok: true,
      value: { kind: "error", message: "boom" },
    });
    expect(await handler.handle({ id: 2, type: "open-flow", payload: {} })).toEqual({
      id: 2,
      ok: false,
      error: "boom",
    });
    expect(await handler.handle({ id: 3, type: "store-status" })).toEqual({
      id: 3,
      ok: true,
      value: { kind: "error", message: "boom" },
    });
  });

  describe("blueprints", () => {
    const ids = (...list: string[]) => {
      const queue = [...list];
      return () => queue.shift() ?? "spare";
    };

    it("saves, lists, renames and opens blueprints, each keeping its own versions", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      const second = onWorkspaceMainFlow([agent("other")], []);

      const savedA = await handler.handle({
        id: 3,
        type: "save-flow",
        payload: { flowId: null, name: "A", flow: savedFlow() },
      });
      await handler.handle({
        id: 4,
        type: "save-flow",
        payload: { flowId: null, name: "B", flow: second },
      });
      const renamed = await handler.handle({
        id: 5,
        type: "rename-flow",
        payload: { flowId: "flow-a", name: "Weekly" },
      });

      expect(savedA).toEqual({
        id: 3,
        ok: true,
        value: { kind: "saved", flowId: "flow-a", version: 1 },
      });
      expect(renamed).toEqual({ id: 5, ok: true, value: null });
      expect(await handler.handle({ id: 6, type: "list-flows" })).toMatchObject({
        ok: true,
        value: [
          { flowId: "flow-b", name: "B", versions: 1 },
          { flowId: "flow-a", name: "Weekly", versions: 1 },
        ],
      });
      expect(
        await handler.handle({ id: 7, type: "open-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({
        id: 7,
        ok: true,
        value: { flowId: "flow-a", name: "Weekly", version: 1, flow: savedFlow() },
      });
      expect(await handler.handle({ id: 8, type: "open-flow", payload: {} })).toEqual({
        id: 8,
        ok: true,
        value: { flowId: "flow-b", name: "B", version: 1, flow: second },
      });
    });

    it("creates the blueprint by name and saves its version 1 in one request when it has no id yet", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      await handler.handle({ id: 1, type: "save-flow", payload: newBlueprint() });

      expect(
        await handler.handle({
          id: 2,
          type: "save-flow",
          payload: { flowId: null, name: "Second", flow: savedFlow() },
        }),
      ).toEqual({ id: 2, ok: true, value: { kind: "saved", flowId: "flow-b", version: 1 } });
      expect(flows.list().map(({ name, versions }) => [name, versions])).toEqual([
        ["Second", 1],
        ["Untitled", 1],
      ]);
    });

    it("leaves no empty blueprint when the first save of a new one fails", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      flows.failNextSave(new Error("disk full"));
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

      expect(
        await handler.handle({
          id: 1,
          type: "save-flow",
          payload: { flowId: null, name: "Report", flow: savedFlow() },
        }),
      ).toEqual({ id: 1, ok: true, value: { kind: "error", message: "disk full" } });
      expect(flows.list()).toEqual([]);
    });

    it("opens a blueprint never saved as its name with no version, and nothing before any blueprint", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

      expect(await handler.handle({ id: 1, type: "open-flow", payload: {} })).toEqual({
        id: 1,
        ok: true,
        value: null,
      });
      flows.create("Fresh");

      expect(
        await handler.handle({ id: 3, type: "open-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({
        id: 3,
        ok: true,
        value: { flowId: "flow-a", name: "Fresh", version: null, flow: null },
      });
    });

    describe("expand-flow", () => {
      const expand = (handler: ReturnType<typeof createEngineHandler>, flow: unknown) =>
        handler.handle({ id: 1, type: "expand-flow" as never, payload: { flow } });

      it("answers the flow with each library spliced in, and the libraries it used", async () => {
        const flows = new FakeFlowStore({ newId: ids("flow-lib") });
        flows.save(nodeLibrary("Planner"), { name: "Android" });
        const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

        const answered = await expand(handler, onWorkspaceMainFlow([libraryUse("flow-lib")], []));

        const { flow, uses } = (answered as { value: { flow: Flow; uses: unknown } }).value;
        expect(labelOf(flow, "android-app-plan")).toBe("Planner");
        expect(flow.nodes.filter((node) => node.type === "library")).toEqual([]);
        expect(uses).toEqual([{ path: "android-app", name: "Android", kind: "node-library" }]);
      });

      it("answers the problem instead when a library cannot be spliced in", async () => {
        const handler = createEngineHandler(options({ openStores: () => stores() }));

        expect(await expand(handler, onWorkspaceMainFlow([libraryUse("gone")], []))).toMatchObject({
          ok: true,
          value: { problem: "Android App names a library that does not exist" },
        });
      });

      it("answers a stored library loop with the path, naming the host's library", async () => {
        const flows = new FakeFlowStore({ newId: ids("loop-a", "loop-b") });
        const usingLibrary = (usedId: string): Flow =>
          parseFlow({
            nodes: [
              trigger("canvas-start"),
              {
                ...libraryUse(usedId),
                settings: { libraryId: usedId, label: "Uses", overrides: {} },
              },
              output("canvas-stop"),
            ],
            wires: [thenWire("canvas-start", "use"), thenWire("use", "canvas-stop")],
            containers: [],
            settings: savedFlow().settings,
          });
        flows.save(nodeLibrary("Planner"), { name: "LoopA" });
        flows.save(usingLibrary("loop-a"), { name: "LoopB" });
        flows.save(usingLibrary("loop-b"), "loop-a");
        const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

        expect(
          await expand(handler, onWorkspaceMainFlow([libraryUse("loop-a")], [])),
        ).toMatchObject({
          ok: true,
          value: { problem: "LoopA makes a loop: LoopA → LoopB → LoopA" },
        });
      });

      it("shows a library's later save the next time its user is opened, keeping only the library node in the blueprint", async () => {
        const flows = new FakeFlowStore({ newId: ids("flow-lib", "flow-host") });
        flows.save(nodeLibrary("Planner"), { name: "Android" });
        flows.save(onWorkspaceMainFlow([libraryUse("flow-lib")], []), { name: "Host" });
        const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
        const openHost = async () =>
          (
            (await handler.handle({
              id: 2,
              type: "open-flow",
              payload: { flowId: "flow-host" },
            })) as { value: { flow: Flow } }
          ).value.flow;
        const expandedLabel = async (flow: Flow) =>
          labelOf(
            ((await expand(handler, flow)) as { value: { flow: Flow } }).value.flow,
            "android-app-plan",
          );

        expect(await expandedLabel(await openHost())).toBe("Planner");
        flows.save(nodeLibrary("Reviewer"), "flow-lib");
        const reopened = await openHost();

        expect(await expandedLabel(reopened)).toBe("Reviewer");
        expect(labelOf(reopened, "android-app-plan")).toBeUndefined();
        expect(reopened.nodes.filter((node) => node.type === "library")).toHaveLength(1);
      });
    });

    it("pins a blueprint, so the list shows it pinned", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      flows.create("A");
      flows.create("B");

      expect(
        await handler.handle({
          id: 1,
          type: "pin-flow",
          payload: { flowId: "flow-a", pinned: true },
        }),
      ).toEqual({ id: 1, ok: true, value: null });
      expect(await handler.handle({ id: 2, type: "list-flows" })).toMatchObject({
        ok: true,
        value: [
          { flowId: "flow-b", pinned: false },
          { flowId: "flow-a", pinned: true },
        ],
      });
    });

    it("refuses a rename to a blank name, a save to an unknown blueprint and an unknown open", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      flows.create("A");

      expect(
        await handler.handle({
          id: 2,
          type: "rename-flow",
          payload: { flowId: "flow-a", name: " " },
        }),
      ).toEqual({ id: 2, ok: false, error: "A blueprint needs a name" });
      expect(
        await handler.handle({
          id: 3,
          type: "save-flow",
          payload: { flowId: "nope", flow: savedFlow() },
        }),
      ).toEqual({ id: 3, ok: true, value: { kind: "error", message: "No blueprint nope" } });
      expect(
        await handler.handle({ id: 4, type: "open-flow", payload: { flowId: "nope" } }),
      ).toEqual({ id: 4, ok: false, error: "No blueprint nope" });
    });

    it("deletes a blueprint, so the list leaves it out", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      flows.create("A");
      flows.create("B");

      expect(
        await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({ id: 1, ok: true, value: null });
      expect(await handler.handle({ id: 2, type: "list-flows" })).toMatchObject({
        ok: true,
        value: [{ flowId: "flow-b", name: "B" }],
      });
    });

    it("answers that a deleted blueprint was deleted, and an unknown one that it does not exist", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      flows.create("A");
      await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-a" } });

      expect(
        await handler.handle({ id: 2, type: "open-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({ id: 2, ok: false, error: "Blueprint flow-a was deleted" });
      expect(
        await handler.handle({ id: 3, type: "open-flow", payload: { flowId: "nope" } }),
      ).toEqual({ id: 3, ok: false, error: "No blueprint nope" });
    });

    it("opens the newest live blueprint when the newest one was deleted", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      const second = onWorkspaceMainFlow([agent("other")], []);
      await handler.handle({
        id: 1,
        type: "save-flow",
        payload: { flowId: null, name: "A", flow: savedFlow() },
      });
      await handler.handle({
        id: 2,
        type: "save-flow",
        payload: { flowId: null, name: "B", flow: second },
      });
      await handler.handle({ id: 3, type: "delete-flow", payload: { flowId: "flow-b" } });

      expect(await handler.handle({ id: 4, type: "open-flow", payload: {} })).toEqual({
        id: 4,
        ok: true,
        value: { flowId: "flow-a", name: "A", version: 1, flow: savedFlow() },
      });
    });

    it("refuses to rename or pin a deleted blueprint", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a") });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      flows.create("A");
      await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-a" } });

      expect(
        await handler.handle({
          id: 2,
          type: "rename-flow",
          payload: { flowId: "flow-a", name: "Weekly" },
        }),
      ).toMatchObject({ id: 2, ok: false });
      expect(
        await handler.handle({
          id: 3,
          type: "pin-flow",
          payload: { flowId: "flow-a", pinned: true },
        }),
      ).toMatchObject({ id: 3, ok: false });
    });

    const startBuilding = (progress: FakeBuildProgressStore, flowId: string) => {
      const start = progress.startPendingBuild({
        flowId,
        version: 1,
        name: `build-of-${flowId}`,
        origin: { source: { flowId, version: 1 }, blueprint: { name: "Untitled", version: 1 } },
        startedAt: 1_000,
      });
      if (start.kind !== "started") throw new Error(`the build of ${flowId} did not start`);
      return start.pendingId;
    };

    it("refuses to delete a blueprint while it is being built, and deletes it once that build has ended", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a") });
      const progress = new FakeBuildProgressStore();
      const handler = createEngineHandler(
        options({ openStores: () => stores(flows), buildProgress: progress }),
      );
      flows.create("A");
      const pendingId = startBuilding(progress, "flow-a");

      expect(
        await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({ id: 1, ok: false, error: expect.stringMatching(/\S/) });
      expect(flows.isDeleted("flow-a")).toBe(false);

      progress.endPendingBuild(pendingId, { outcome: "failed", endedAt: 2_000 });

      expect(
        await handler.handle({ id: 2, type: "delete-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({ id: 2, ok: true, value: null });
      expect(flows.isDeleted("flow-a")).toBe(true);
    });

    it("deletes a blueprint while another blueprint is being built", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-a", "flow-b") });
      const progress = new FakeBuildProgressStore();
      const handler = createEngineHandler(
        options({ openStores: () => stores(flows), buildProgress: progress }),
      );
      flows.create("A");
      flows.create("B");
      startBuilding(progress, "flow-b");

      expect(
        await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-a" } }),
      ).toEqual({ id: 1, ok: true, value: null });
      expect(flows.isDeleted("flow-a")).toBe(true);
    });

    it("refuses to delete a library a blueprint uses, naming that blueprint", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-b", "flow-a") });
      flows.save(nodeLibrary("Planner"), { name: "B" });
      flows.save(onWorkspaceMainFlow([libraryUse("flow-b")], []), { name: "A" });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

      expect(
        await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-b" } }),
      ).toEqual({
        id: 1,
        ok: false,
        error: "This library is used by A. Remove it from those blueprints before deleting it.",
      });
      expect(flows.list().map(({ flowId }) => flowId)).toContain("flow-b");
    });

    it("refuses to delete a library whose only use is off the main flow", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-b", "flow-w") });
      flows.save(nodeLibrary("Planner"), { name: "B" });
      const off = savedFlow();
      flows.save(parseFlow({ ...off, nodes: [...off.nodes, libraryUse("flow-b")] }), {
        name: "W",
      });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));

      expect(
        await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-b" } }),
      ).toEqual({ id: 1, ok: false, error: expect.stringContaining("used by W.") });
      expect(flows.list().map(({ flowId }) => flowId)).toContain("flow-b");
    });

    it("deletes a library once no blueprint uses it", async () => {
      const flows = new FakeFlowStore({ newId: ids("flow-b", "flow-a") });
      flows.save(nodeLibrary("Planner"), { name: "B" });
      flows.save(onWorkspaceMainFlow([libraryUse("flow-b")], []), { name: "A" });
      const handler = createEngineHandler(options({ openStores: () => stores(flows) }));
      await handler.handle({ id: 1, type: "delete-flow", payload: { flowId: "flow-b" } });

      flows.save(onWorkspaceMainFlow([agent("plan")], []), "flow-a");

      expect(
        await handler.handle({ id: 2, type: "delete-flow", payload: { flowId: "flow-b" } }),
      ).toEqual({ id: 2, ok: true, value: null });
      expect(flows.list().map(({ flowId }) => flowId)).toEqual(["flow-a"]);
    });

    it("names the blueprint of each build in the progress list, going or ended", async () => {
      const progress = new FakeBuildProgressStore();
      const handler = createEngineHandler(
        options({ openStores: () => stores(), buildProgress: progress }),
      );
      const going = startBuilding(progress, "flow-a");
      const ended = startBuilding(progress, "flow-b");
      progress.endPendingBuild(ended, { outcome: "failed", endedAt: 2_000 });

      const listed = await handler.handle({ id: 1, type: "build-progress-list" });

      expect(listed).toMatchObject({ ok: true });
      const entries = (listed as { value: { pendingId: string; flowId?: string }[] }).value;
      expect(entries.map(({ pendingId, flowId }) => ({ pendingId, flowId }))).toEqual(
        expect.arrayContaining([
          { pendingId: going, flowId: "flow-a" },
          { pendingId: ended, flowId: "flow-b" },
        ]),
      );
      expect(entries).toHaveLength(2);
    });
  });

  describe("runs", () => {
    describe("build-step-full-text", () => {
      const pendingStore = () => {
        const progress = new FakeBuildProgressStore();
        const started = progress.startPendingBuild({
          flowId: "flow-a",
          version: 1,
          name: "report",
          origin: {
            source: { flowId: "flow-a", version: 1 },
            blueprint: { name: "Report", version: 1 },
          },
          startedAt: 1_000,
          snapshot: { blueprintName: "Report", version: 1, svg: "<svg/>" },
        });
        if (started.kind !== "started") throw new Error("the pending build did not start");
        return { progress, pendingId: started.pendingId };
      };

      const buildFullTextOf = (progress: FakeBuildProgressStore, payload: unknown) =>
        createEngineHandler(
          options({
            openStores: () => ({ flows: unreadableFlows() }),
            buildProgress: progress,
          }),
        ).handle({ id: 8, type: "build-step-full-text", payload });

      it("answers the kept full text of a cut build step, the latest one per field", async () => {
        const { progress, pendingId } = pendingStore();
        progress.appendBuildStepText(pendingId, 3, "output", "first full output");
        progress.appendBuildStepText(pendingId, 3, "output", `${"x".repeat(5000)}END`);
        progress.appendBuildStepText(pendingId, 3, "report", "full report");
        progress.appendBuildStepText(pendingId, 4, "input", "another step's input");

        expect(await buildFullTextOf(progress, { pendingId, entryId: 3 })).toEqual({
          id: 8,
          ok: true,
          value: {
            kept: true,
            texts: { output: `${"x".repeat(5000)}END`, report: "full report" },
          },
        });
      });

      it("answers that the full text was not kept for a build step with no stored text", async () => {
        const { progress, pendingId } = pendingStore();
        progress.appendBuildStepText(pendingId, 3, "output", "kept");

        expect(await buildFullTextOf(progress, { pendingId, entryId: 4 })).toEqual({
          id: 8,
          ok: true,
          value: { kept: false },
        });
      });

      it("refuses an unknown pending build, naming it", async () => {
        const { progress } = pendingStore();

        expect(await buildFullTextOf(progress, { pendingId: "nope", entryId: 3 })).toEqual({
          id: 8,
          ok: false,
          error: "No pending build nope",
        });
      });

      it.each([
        ["no entry id", {}],
        ["an entry id that is not a whole number", { entryId: 1.5 }],
        ["an entry id that is text", { entryId: "3" }],
        ["no pending id", { pendingId: undefined, entryId: 3 }],
      ])("refuses a payload with %s", async (_label, fields) => {
        const { progress, pendingId } = pendingStore();
        progress.appendBuildStepText(pendingId, 3, "output", "kept");

        expect(await buildFullTextOf(progress, { pendingId, ...fields })).toEqual({
          id: 8,
          ok: false,
          error: expect.stringContaining("invalid_type"),
        });
      });
    });
  });

  describe("build-picture", () => {
    const pictured = () => onWorkspaceMainFlow([agent("draw")], []);

    const pictureStores = () => {
      const progress = new FakeBuildProgressStore();
      const pictured1 = progress.startPendingBuild({
        flowId: "flow-a",
        version: 1,
        name: "pictured",
        origin: {
          source: { flowId: "flow-a", version: 1 },
          blueprint: { name: "Report", version: 1 },
        },
        startedAt: 0,
        snapshot: { blueprintName: "Report", version: 1, svg: flowSvg(pictured()) },
      });
      if (pictured1.kind !== "started") throw new Error("the pending build did not start");
      progress.endPendingBuild(pictured1.pendingId, {
        outcome: "built",
        endedAt: 1,
        buildId: "b1",
      });
      const going = progress.startPendingBuild({
        flowId: "flow-a",
        version: 2,
        name: "going",
        origin: {
          source: { flowId: "flow-a", version: 2 },
          blueprint: { name: "Report", version: 2 },
        },
        startedAt: 1_000,
        snapshot: {
          blueprintName: "Report",
          version: 2,
          svg: "<svg>going</svg>",
        },
      });
      if (going.kind !== "started") throw new Error("the pending build did not start");
      return { progress, pendingId: going.pendingId };
    };

    const picture = (
      handler: ReturnType<typeof createEngineHandler>,
      id: number,
      payload: unknown,
    ) => handler.handle({ id, type: "build-picture" as never, payload });

    it("answers a build's picture and a pending build's picture from their snapshots, reading no blueprint", async () => {
      const { progress, pendingId } = pictureStores();
      const handler = createEngineHandler(
        options({
          openStores: () => ({ flows: unreadableFlows() }),
          buildProgress: progress,
        }),
      );

      expect(await picture(handler, 1, { buildId: "b1" })).toEqual({
        id: 1,
        ok: true,
        value: { svg: flowSvg(pictured()) },
      });
      expect(await picture(handler, 2, { pendingId })).toEqual({
        id: 2,
        ok: true,
        value: { svg: "<svg>going</svg>" },
      });
    });

    it("answers no picture for a flow-less build and an unknown one", async () => {
      const { progress } = pictureStores();
      const handler = createEngineHandler(
        options({
          openStores: () => ({ flows: unreadableFlows() }),
          buildProgress: progress,
        }),
      );

      expect(await picture(handler, 1, { buildId: "b2" })).toEqual({
        id: 1,
        ok: true,
        value: { svg: null },
      });
      expect(await picture(handler, 2, { buildId: "nope" })).toEqual({
        id: 2,
        ok: true,
        value: { svg: null },
      });
      expect(await picture(handler, 3, { pendingId: "nope" })).toEqual({
        id: 3,
        ok: true,
        value: { svg: null },
      });
    });
  });

  describe("builds from disk", () => {
    const diskHome = "/fd-home";
    const builtId = "0f3a9c2e-1111-2222-3333-444455556666";
    const otherId = "7b1d44aa-1111-2222-3333-444455556666";
    const bareId = "9c2e0f3a-1111-2222-3333-444455556666";
    const ws = (id: string) => `${diskHome}/workspaces/${id}`;
    const appRepo = "/work/app";
    const apiRepo = "/work/api";

    const containersOf = (id: string) => [
      {
        container: "app",
        repo: appRepo,
        base: "main",
        branch: "flowdeck/fix-login",
        branchCreated: true,
        worktree: `${ws(id)}/sessions/app/repo`,
      },
      {
        container: "api",
        repo: apiRepo,
        base: "develop",
        branch: "feat-y",
        branchCreated: false,
        worktree: `${ws(id)}/sessions/api/repo`,
      },
    ];

    const flowData: FlowData = {
      start: ["app"],
      containers: [
        { slug: "app", kind: "session", worktree: "sessions/app/repo", next: ["api"] },
        { slug: "api", kind: "session", worktree: "sessions/api/repo", next: [] },
      ],
      steps: [
        { node: "plan", type: "agent", label: "Plan", container: "app", parent: null, next: [] },
      ],
      loops: [],
      retries: 2,
    };

    const manifest = canonicalJson({
      version: 1,
      hash: "h1",
      files: { "sessions/app/CLAUDE.md": "sha-claude", "commands/plan.md": "sha-plan" },
    });

    const runState = (ticket: string, status: "running" | "stopped" | "done") =>
      canonicalJson({
        ticket,
        brief: `Fix ${ticket}`,
        repo: appRepo,
        branch: "flowdeck/fix-login",
        worktree: `${ws(builtId)}/sessions/app/repo`,
        step: null,
        sessionName: null,
        sessionId: null,
        status,
        frontier: ["plan"],
        branches: {},
        retries: {},
        failed: null,
      });

    const workspace = (id: string, name: string, createdAt: number) => ({
      [`${ws(id)}/${buildIdentityFile}`]: canonicalJson({
        name,
        createdAt,
        containers: containersOf(id),
      }),
      [`${ws(id)}/${flowDataPath}`]: canonicalJson(flowData),
      [`${ws(id)}/manifest.json`]: manifest,
      [`${ws(id)}/sessions/app/CLAUDE.md`]: "# app session\n",
      [`${ws(id)}/commands/plan.md`]: "Plan the fix.\n",
      [`${ws(id)}/sessions/app/repo/README.md`]: "app\n",
      [`${ws(id)}/sessions/app/repo/src/login.ts`]: "export {};\n",
      [`${ws(id)}/sessions/api/repo/README.md`]: "api\n",
    });

    const onDisk = (extra: Record<string, string> = {}) =>
      new FakeFileSystem({
        ...workspace(builtId, "fix-login", 1_700),
        ...workspace(otherId, "add-search", 1_800),
        [`${ws(bareId)}/${flowDataPath}`]: canonicalJson(flowData),
        [`${ws(bareId)}/manifest.json`]: manifest,
        ...extra,
      });

    const withRun = (ticket: string, status: "running" | "stopped" | "done") => ({
      [`${ws(builtId)}/runs/${ticket}/state.json`]: runState(ticket, status),
    });

    const diskHandler = (
      fs: FakeFileSystem,
      worktree = new FakeWorktree(),
      flows = new FakeFlowStore(),
    ) =>
      createEngineHandler(
        options({
          home: diskHome,
          fs,
          worktree,
          openStores: () => stores(flows),
          claudeConfig: {
            projectsDir: `${diskHome}/claude/projects`,
            claudeJson: `${diskHome}/claude/.claude.json`,
          },
        }),
      );

    const valueOf = async (
      handler: ReturnType<typeof createEngineHandler>,
      type: string,
      payload?: unknown,
    ): Promise<unknown> => {
      const response = await handler.handle({ id: 1, type: type as never, payload });
      if (!response.ok) throw new Error(`${type} failed: ${response.error}`);
      return response.value;
    };

    const refusalOf = async (
      handler: ReturnType<typeof createEngineHandler>,
      type: string,
      payload: unknown,
    ): Promise<string | undefined> => {
      const response = await handler.handle({ id: 1, type: type as never, payload });
      if (!response.ok) return response.error;
      const value = response.value as { ok?: boolean; message?: string } | null;
      return value?.ok === false ? value.message : undefined;
    };

    it("lists the builds whose workspace holds build.json and flow.json, with no build rows", async () => {
      const handler = diskHandler(onDisk());

      const listed = (await valueOf(handler, "list-builds")) as { id: string }[];

      expect(listed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: builtId,
            name: "fix-login",
            createdAt: 1_700,
            containers: containersOf(builtId),
          }),
          expect.objectContaining({ id: otherId, name: "add-search", createdAt: 1_800 }),
        ]),
      );
      expect(listed.map(({ id }) => id)).not.toContain(bareId);
      expect(listed).toHaveLength(2);
    });

    it("refuses to build under a name a build.json already holds", async () => {
      const flows = new FakeFlowStore({ newId: () => "flow-1" });
      const { flowId, version } = flows.save(savedFlow());
      const handler = diskHandler(onDisk(), new FakeWorktree(), flows);

      const response = await handler.handle({
        id: 1,
        type: "build-version",
        payload: { flowId, version, name: "fix-login" },
      });

      expect(JSON.stringify(response)).toContain("A build named fix-login already exists.");
    });

    it("answers a build's tree from its manifest.json, manifest.json itself included", async () => {
      const handler = diskHandler(onDisk());

      expect(await valueOf(handler, "build-tree", { buildId: builtId })).toEqual({
        paths: ["commands/plan.md", "manifest.json", "sessions/app/CLAUDE.md"],
      });
    });

    it("answers a build's files from its manifest.json, each read from the workspace", async () => {
      const handler = diskHandler(onDisk());

      expect(await valueOf(handler, "build-files", { buildId: builtId })).toEqual([
        { path: "commands/plan.md", sha256: "sha-plan", content: "Plan the fix.\n" },
        { path: "manifest.json", sha256: sha256Hex(manifest), content: manifest },
        { path: "sessions/app/CLAUDE.md", sha256: "sha-claude", content: "# app session\n" },
      ]);
    });

    it("answers a build's project from build.json's first container", async () => {
      const handler = diskHandler(onDisk());

      expect(await valueOf(handler, "build-project", { buildId: builtId })).toEqual({
        repoFolder: "app",
        path: `${ws(builtId)}/sessions/app/repo`,
        branch: "flowdeck/fix-login",
        branchCreated: true,
        base: "main",
        exists: true,
        dirty: false,
        unpushed: false,
      });
    });

    it("answers a build's declared variables from its flow.json", async () => {
      const variables = [
        { name: "ticket", type: "text", options: [], mode: "mandatory" },
        {
          name: "depth",
          type: "enum",
          options: ["quick", "deep"],
          mode: "optional",
          default: "quick",
        },
        { name: "dryRun", type: "true/false", options: [], mode: "optional", default: false },
      ] satisfies FlowData["variables"];
      const handler = diskHandler(
        onDisk({ [`${ws(builtId)}/${flowDataPath}`]: canonicalJson({ ...flowData, variables }) }),
      );

      expect(await valueOf(handler, "build-variables", { buildId: builtId })).toEqual(variables);
    });

    it("answers no variables for a build whose flow.json declares none", async () => {
      const handler = diskHandler(onDisk());

      expect(await valueOf(handler, "build-variables", { buildId: builtId })).toEqual([]);
    });

    it("refuses the variables of an unknown build the way it refuses its project", async () => {
      const handler = diskHandler(onDisk());

      const refusal = await refusalOf(handler, "build-variables", { buildId: "missing" });

      expect(refusal).toBe("No build missing");
      expect(refusal).toBe(await refusalOf(handler, "build-project", { buildId: "missing" }));
    });

    it("lists entries under a worktree build.json names, and refuses a path outside every worktree", async () => {
      const handler = diskHandler(onDisk());

      expect(
        await valueOf(handler, "build-entries", {
          buildId: builtId,
          path: "sessions/app/repo",
        }),
      ).toEqual([
        { name: "src", kind: "folder" },
        { name: "README.md", kind: "file" },
      ]);
      expect(
        await refusalOf(handler, "build-entries", { buildId: builtId, path: "commands" }),
      ).toBe("commands is outside the build's project");
    });

    it("answers no build for a workspace without build.json", async () => {
      const handler = diskHandler(onDisk());

      expect(await refusalOf(handler, "build-tree", { buildId: bareId })).toBe(
        `No build ${bareId}`,
      );
    });

    it("lists builds for the assistant by id and name, with no blueprint or version", async () => {
      const handler = diskHandler(onDisk());

      const listed = (await valueOf(handler, "assistant-list-builds")) as object[];

      expect(listed).toEqual(
        expect.arrayContaining([
          { id: builtId, name: "fix-login" },
          { id: otherId, name: "add-search" },
        ]),
      );
      expect(listed).toHaveLength(2);
    });

    it("reads a build for the assistant from its workspace and build.json", async () => {
      const handler = diskHandler(onDisk());

      expect(await valueOf(handler, "assistant-read-build", { id: builtId })).toMatchObject({
        repo: appRepo,
        base: "main",
        workspace: {
          path: ws(builtId),
          exists: true,
          tree: expect.arrayContaining([buildIdentityFile, "manifest.json", flowDataPath]),
        },
        worktree: {
          path: `${ws(builtId)}/sessions/app/repo`,
          exists: true,
          dirty: false,
          unpushed: false,
        },
      });
    });

    it("previews a delete with every worktree and branch build.json names", async () => {
      const handler = diskHandler(
        onDisk(withRun("FD-3", "stopped")),
        new FakeWorktree({
          dirty: [`${ws(builtId)}/sessions/api/repo`],
          unpushed: ["flowdeck/fix-login"],
        }),
      );

      expect(await valueOf(handler, "delete-preview", { buildId: builtId })).toEqual({
        dirtyWorktree: true,
        unpushedBranch: true,
        worktrees: [
          {
            path: `${ws(builtId)}/sessions/app/repo`,
            branch: "flowdeck/fix-login",
            dirtyWorktree: false,
            unpushedBranch: true,
          },
          {
            path: `${ws(builtId)}/sessions/api/repo`,
            branch: "feat-y",
            dirtyWorktree: true,
            unpushedBranch: false,
          },
        ],
      });
    });

    it("deletes a build: its worktrees, the branch it created only, and its workspace folder, with a finished run in it", async () => {
      const fs = onDisk(withRun("FD-3", "done"));
      const worktree = new FakeWorktree();
      const handler = diskHandler(fs, worktree);

      expect(await valueOf(handler, "delete-build", { buildId: builtId })).toEqual({ ok: true });

      expect(worktree.removed).toEqual([
        expect.objectContaining({
          repo: appRepo,
          branch: "flowdeck/fix-login",
          create: true,
          path: `${ws(builtId)}/sessions/app/repo`,
        }),
        expect.objectContaining({
          repo: apiRepo,
          branch: "feat-y",
          create: false,
          path: `${ws(builtId)}/sessions/api/repo`,
        }),
      ]);
      expect(worktree.deletedBranches).not.toContainEqual(
        expect.objectContaining({ branch: "feat-y" }),
      );
      expect(worktree.deletedRemoteBranches).not.toContainEqual(
        expect.objectContaining({ branch: "feat-y" }),
      );
      expect(await fs.exists(ws(builtId))).toBe(false);
      expect(await fs.exists(`${ws(otherId)}/${buildIdentityFile}`)).toBe(true);
      expect(
        ((await valueOf(handler, "list-builds")) as { id: string }[]).map(({ id }) => id),
      ).toEqual([otherId]);
    });

    it.each(["delete-build", "delete-preview"])(
      "refuses %s while a run in the build is in progress, naming the run, and removes nothing",
      async (type) => {
        const fs = onDisk({ ...withRun("FD-3", "done"), ...withRun("FD-12", "running") });
        const worktree = new FakeWorktree();
        const handler = diskHandler(fs, worktree);

        expect(await refusalOf(handler, type, { buildId: builtId })).toBe(
          "Run FD-12 is in progress; stop it before deleting",
        );
        expect(worktree.removed).toEqual([]);
        expect(await fs.exists(`${ws(builtId)}/${buildIdentityFile}`)).toBe(true);
        expect(await fs.exists(`${ws(builtId)}/runs/FD-12/state.json`)).toBe(true);
      },
    );

    describe("runs from disk", () => {
      const runDir = (ticket: string) => `${ws(builtId)}/runs/${ticket}`;
      const runIdOf = (ticket: string) => `${builtId}/${ticket}`;

      const runsHandler = (
        fs: FakeFileSystem,
        parts: {
          follower?: FakeRunFollower;
          lock?: FakeRunLock;
          pushes?: EnginePush[];
          endSession?: (name: string) => Promise<void>;
        } = {},
      ) =>
        createEngineHandler(
          options({
            home: diskHome,
            fs,
            runLock: parts.lock ?? new FakeRunLock(),
            runFollower: parts.follower ?? new FakeRunFollower(),
            publish: (push) => parts.pushes?.push(push),
            ...(parts.endSession === undefined ? {} : { endSession: parts.endSession }),
            claudeConfig: {
              projectsDir: `${diskHome}/claude/projects`,
              claudeJson: `${diskHome}/claude/.claude.json`,
            },
          }),
        );

      const runStatePushes = (pushes: readonly EnginePush[]) =>
        pushes.filter((push) => push.push === "run-state").map((push) => push.value as unknown);

      const until = async (done: () => boolean) => {
        for (let turn = 0; turn < 200 && !done(); turn++) await macrotask();
        if (!done()) throw new Error("timed out waiting");
      };

      it("follows an open run's folder and pushes its detail re-read from disk on each change, until unfollowed", async () => {
        const fs = onDisk(withRun("FD-12", "running"));
        const follower = new FakeRunFollower();
        const pushes: EnginePush[] = [];
        const handler = runsHandler(fs, { follower, pushes });

        await valueOf(handler, "follow-run", { runId: runIdOf("FD-12") });
        expect(follower.following()).toEqual([runDir("FD-12")]);

        await fs.writeFile(`${runDir("FD-12")}/state.json`, runState("FD-12", "stopped"));
        follower.push(runDir("FD-12"), { state: runState("FD-12", "stopped"), lines: [] });
        await until(() =>
          runStatePushes(pushes).some(
            (value) => (value as { status?: string }).status === "stopped",
          ),
        );

        expect(runStatePushes(pushes).at(-1)).toEqual(
          expect.objectContaining({
            runId: runIdOf("FD-12"),
            status: "stopped",
            brief: "Fix FD-12",
            steps: [{ node: "plan", state: "waiting" }],
          }),
        );

        await valueOf(handler, "unfollow-run", { runId: runIdOf("FD-12") });
        expect(follower.following()).toEqual([]);
      });

      it("follows nothing when the run is unfollowed before following it has started", async () => {
        const fs = onDisk(withRun("FD-12", "running"));
        const follower = new FakeRunFollower();
        const handler = runsHandler(fs, { follower });
        const exists = fs.exists.bind(fs);
        let open: () => void = () => undefined;
        const opened = new Promise<void>((resolve) => (open = resolve));
        vi.spyOn(fs, "exists").mockImplementationOnce(async (path) => {
          await opened;
          return exists(path);
        });

        const following = valueOf(handler, "follow-run", { runId: runIdOf("FD-12") });
        await valueOf(handler, "unfollow-run", { runId: runIdOf("FD-12") });
        open();
        await following;

        expect(follower.following()).toEqual([]);
      });

      it("follows the runs list and pushes runs-changed on each change, until unfollowed", async () => {
        const follower = new FakeRunFollower();
        const pushes: EnginePush[] = [];
        const handler = runsHandler(onDisk(withRun("FD-12", "running")), { follower, pushes });

        await valueOf(handler, "follow-runs");
        expect(follower.followingRuns()).toEqual([diskHome]);

        follower.changeRuns();
        await until(() => pushes.some((push) => (push.push as string) === "runs-changed"));

        await valueOf(handler, "unfollow-runs");
        expect(follower.followingRuns()).toEqual([]);
        follower.changeRuns();
        await macrotask();
        expect(pushes.filter((push) => (push.push as string) === "runs-changed")).toHaveLength(1);
      });

      it("follows nothing while no run page or runs page is open", async () => {
        const follower = new FakeRunFollower();
        const handler = runsHandler(onDisk(withRun("FD-12", "running")), { follower });

        await valueOf(handler, "list-runs");
        await valueOf(handler, "load-run", { runId: runIdOf("FD-12") });

        expect(follower.following()).toEqual([]);
        expect(follower.followingRuns()).toEqual([]);
      });

      it.each([
        ["no slash", "FD-12"],
        ["a parent folder", "../FD-12"],
        ["a missing workspace", "deadbeef-0000-4000-8000-000000000000/FD-12"],
        ["a run name with a slash", `${builtId}/runs/FD-12`],
        ["the reserved active name", `${builtId}/active`],
      ])("refuses a run id with %s before touching any run file", async (_, runId) => {
        const fs = onDisk(withRun("FD-12", "running"));
        const follower = new FakeRunFollower();
        const handler = runsHandler(fs, { follower });

        for (const type of ["load-run", "follow-run", "stop-run", "delete-run"]) {
          expect(await refusalOf(handler, type, { runId }), type).toEqual(expect.any(String));
        }

        expect(
          fs.calls.filter(({ path }) => path.includes("/runs/") || path.includes("..")),
        ).toEqual([]);
        expect(follower.following()).toEqual([]);
        await valueOf(handler, "follow-run", { runId: runIdOf("FD-12") });
        expect(follower.following()).toEqual([runDir("FD-12")]);
      });

      describe("stop-run and the run's container sessions", () => {
        const statePath = `${runDir("FD-12")}/state.json`;
        const stopping = (sessions?: Record<string, { name: string; sessionId: string }>) => {
          const fs = onDisk({
            [statePath]: canonicalJson({
              ...(JSON.parse(runState("FD-12", "running")) as object),
              ...(sessions === undefined ? {} : { sessions }),
            }),
            [`${ws(builtId)}/runs/active`]: "FD-12",
          });
          const ended: { name: string; status: string }[] = [];
          const handler = runsHandler(fs, {
            endSession: async (name) => {
              const { status } = JSON.parse(await fs.readFile(statePath)) as { status: string };
              ended.push({ name, status });
            },
          });
          return { fs, ended, handler };
        };

        it("ends exactly the recorded sessions once the run is stopped", async () => {
          const { ended, handler } = stopping({
            alpha: { name: "fd-ws-alpha", sessionId: "s-alpha" },
            beta: { name: "fd-ws-beta", sessionId: "s-beta" },
          });

          expect(await refusalOf(handler, "stop-run", { runId: runIdOf("FD-12") })).toBeUndefined();

          expect(ended).toEqual([
            { name: "fd-ws-alpha", status: "stopped" },
            { name: "fd-ws-beta", status: "stopped" },
          ]);
        });

        it("still ends the other sessions and answers stopped when one is already gone", async () => {
          const fs = onDisk({
            [statePath]: canonicalJson({
              ...(JSON.parse(runState("FD-12", "running")) as object),
              sessions: {
                alpha: { name: "fd-ws-alpha", sessionId: "s-alpha" },
                beta: { name: "fd-ws-beta", sessionId: "s-beta" },
              },
            }),
            [`${ws(builtId)}/runs/active`]: "FD-12",
          });
          const ended: string[] = [];
          const handler = runsHandler(fs, {
            endSession: async (name) => {
              if (name === "fd-ws-alpha") throw new Error(`Session "${name}" does not exist`);
              ended.push(name);
            },
          });

          expect(await refusalOf(handler, "stop-run", { runId: runIdOf("FD-12") })).toBeUndefined();

          expect(ended).toEqual(["fd-ws-beta"]);
        });

        it("stops a run with no sessions as before and ends nothing", async () => {
          const { fs, ended, handler } = stopping();

          expect(await refusalOf(handler, "stop-run", { runId: runIdOf("FD-12") })).toBeUndefined();

          expect(JSON.parse(await fs.readFile(statePath))).toMatchObject({ status: "stopped" });
          expect(ended).toEqual([]);
        });
      });

      it("deletes a stopped run's folder under its run lock, and the active file that names it", async () => {
        const fs = onDisk({
          ...withRun("FD-3", "done"),
          ...withRun("FD-12", "stopped"),
          [`${ws(builtId)}/runs/FD-12/events.jsonl`]: "",
          [`${ws(builtId)}/runs/active`]: "FD-12",
        });
        const lock = new FakeRunLock();
        const locked = vi.spyOn(lock, "withLock");
        const heldWhileRemoving: [string, boolean][] = [];
        const removeTree = fs.removeTree.bind(fs);
        const remove = fs.remove.bind(fs);
        vi.spyOn(fs, "removeTree").mockImplementation(async (path) => {
          heldWhileRemoving.push([path, lock.held(runDir("FD-12"))]);
          return removeTree(path);
        });
        vi.spyOn(fs, "remove").mockImplementation(async (path) => {
          heldWhileRemoving.push([path, lock.held(runDir("FD-12"))]);
          return remove(path);
        });
        const handler = runsHandler(fs, { lock });

        expect(await refusalOf(handler, "delete-run", { runId: runIdOf("FD-12") })).toBeUndefined();

        expect(locked).toHaveBeenCalledWith(runDir("FD-12"), expect.any(Function));
        expect(heldWhileRemoving).toEqual([
          [runDir("FD-12"), true],
          [`${ws(builtId)}/runs/active`, true],
        ]);
        expect(await fs.exists(runDir("FD-12"))).toBe(false);
        expect(await fs.exists(`${ws(builtId)}/runs/active`)).toBe(false);
        expect(await fs.exists(`${runDir("FD-3")}/state.json`)).toBe(true);
      });

      it("keeps the active file when it names another run", async () => {
        const fs = onDisk({
          ...withRun("FD-3", "running"),
          ...withRun("FD-12", "stopped"),
          [`${ws(builtId)}/runs/active`]: "FD-3",
        });
        const handler = runsHandler(fs);

        await valueOf(handler, "delete-run", { runId: runIdOf("FD-12") });

        expect(await fs.exists(runDir("FD-12"))).toBe(false);
        expect(await fs.readFile(`${ws(builtId)}/runs/active`)).toBe("FD-3");
      });

      it("refuses to delete a running run, naming it, and removes nothing", async () => {
        const fs = onDisk({
          ...withRun("FD-12", "running"),
          [`${ws(builtId)}/runs/active`]: "FD-12",
        });
        const handler = runsHandler(fs);

        expect(await refusalOf(handler, "delete-run", { runId: runIdOf("FD-12") })).toBe(
          "Run FD-12 is in progress; stop it before deleting",
        );
        expect(await fs.exists(`${runDir("FD-12")}/state.json`)).toBe(true);
        expect(await fs.readFile(`${ws(builtId)}/runs/active`)).toBe("FD-12");
      });
    });
  });

  describe("the first start after the build and run tables were dropped", () => {
    const home = "/fd-home";
    const old = `${home}/workspaces/old/manifest.json`;
    const current = `${home}/workspaces/new/flow.json`;
    const dropped = { applied: ["031_drop_build_and_run_tables"], existedBefore: true };

    const startedWith = async (
      fs: FakeFileSystem,
      overrides: Partial<EngineHandlerOptions> = {},
    ) => {
      const handler = createEngineHandler(
        options({
          home,
          fs,
          openStores: () => ({ ...stores(), migrations: dropped }),
          ...overrides,
        }),
      );
      await handler.startUp();
    };

    it("deletes the workspaces made before workspaces held their blueprint", async () => {
      const fs = new FakeFileSystem({ [old]: "x", [current]: "{}" });

      await startedWith(fs);

      expect(await fs.exists(old)).toBe(false);
      expect(await fs.exists(current)).toBe(true);
    });

    it("deletes nothing while another Flowdeck holds the home", async () => {
      const fs = new FakeFileSystem({ [old]: "x", [current]: "{}" });

      await startedWith(fs, { homeLock: { acquire: async () => false } });

      expect(await fs.exists(old)).toBe(true);
    });
  });

  describe("a clean start after the upgrade that wiped every build and run", () => {
    const home = "/fd-home";
    const wiped = { applied: ["022_clean_start"], existedBefore: true };
    const leftBehind = [
      `${home}/workspaces/b1/manifest.json`,
      `${home}/runs/r1/mcp.json`,
      `${home}/build-sessions/fd-build-a/settings.json`,
      `${home}/worktrees/fix-login/README.md`,
    ];
    const kept = [`${home}/bp-sessions/flow-1/settings.json`, `${home}/hooks/flowdeck-hook.cjs`];

    const homeWith = (...paths: string[]) =>
      new FakeFileSystem(Object.fromEntries(paths.map((path) => [path, "x"])));

    const startedWith = async (
      fs: FakeFileSystem,
      migrations: { applied: string[]; existedBefore: boolean },
      overrides: Partial<EngineHandlerOptions> = {},
    ) => {
      const handler = createEngineHandler(
        options({ home, fs, openStores: () => ({ ...stores(), migrations }), ...overrides }),
      );
      await handler.startUp();
    };

    const present = async (fs: FakeFileSystem, paths: string[]) =>
      (
        await Promise.all(paths.map(async (path) => ((await fs.exists(path)) ? [path] : [])))
      ).flat();

    it("removes the build and run folders under the home when this open applied it to an existing database", async () => {
      const fs = homeWith(...leftBehind, ...kept);

      await startedWith(fs, wiped);

      expect(await present(fs, leftBehind)).toEqual([]);
      expect(await present(fs, kept)).toEqual(kept);
    });

    it.each([
      [["023_containers_clean_start"]],
      [["022_clean_start", "023_containers_clean_start"]],
    ])("removes them too when this open applied %j", async (applied) => {
      const fs = homeWith(...leftBehind, ...kept);

      await startedWith(fs, { applied, existedBefore: true });

      expect(await present(fs, leftBehind)).toEqual([]);
      expect(await present(fs, kept)).toEqual(kept);
    });

    it("removes nothing when this open applied migrations but no clean start", async () => {
      const fs = homeWith(...leftBehind);

      await startedWith(fs, {
        applied: ["021_complete_deletes_and_build_texts"],
        existedBefore: true,
      });

      expect(await present(fs, leftBehind)).toEqual(leftBehind);
    });

    it("removes nothing on a database this open created", async () => {
      const fs = homeWith(...leftBehind);

      await startedWith(fs, {
        applied: ["021_complete_deletes_and_build_texts", "022_clean_start"],
        existedBefore: false,
      });

      expect(await present(fs, leftBehind)).toEqual(leftBehind);
    });

    it("removes nothing on the start after the one that applied it", async () => {
      const fs = homeWith(...leftBehind);
      await startedWith(fs, wiped);
      const madeSince = `${home}/workspaces/b2/manifest.json`;
      await fs.writeFile(madeSince, "x");

      await startedWith(fs, { applied: [], existedBefore: true });

      expect(await fs.exists(madeSince)).toBe(true);
    });

    it("removes nothing while another Flowdeck holds the home", async () => {
      const fs = homeWith(...leftBehind);

      await startedWith(fs, wiped, { homeLock: { acquire: async () => false } });

      expect(await present(fs, leftBehind)).toEqual(leftBehind);
    });

    const tmuxWith = (sockets: Record<string, string | Error>) => {
      const ended: string[] = [];
      const overrides: Partial<EngineHandlerOptions> = {
        flowdeckSessions: async () => Object.keys(sockets),
        sessionSocketPath: async (name) => {
          const socket = sockets[name];
          if (socket instanceof Error) throw socket;
          return socket;
        },
        endSession: async (name) => {
          ended.push(name);
        },
      };
      return { ended, overrides };
    };

    it("ends a tmux session of this home that the wiped runs left behind", async () => {
      const tmux = tmuxWith({ "fd-run-own": `${home}/sockets/fd-run-own.sock` });

      await startedWith(homeWith(...leftBehind), wiped, tmux.overrides);

      expect(tmux.ended).toEqual(["fd-run-own"]);
    });

    it("leaves a session of another home alone", async () => {
      const tmux = tmuxWith({
        "fd-run-own": `${home}/sockets/fd-run-own.sock`,
        "fd-run-other": "/fd-home2/sockets/fd-run-other.sock",
      });

      await startedWith(homeWith(...leftBehind), wiped, tmux.overrides);

      expect(tmux.ended).toEqual(["fd-run-own"]);
    });

    it("leaves a session alone whose socket folder only begins with this home's sockets folder name", async () => {
      const tmux = tmuxWith({
        "fd-run-own": `${home}/sockets/fd-run-own.sock`,
        "fd-run-sibling": `${home}/sockets2/x.sock`,
      });

      await startedWith(homeWith(...leftBehind), wiped, tmux.overrides);

      expect(tmux.ended).toEqual(["fd-run-own"]);
    });

    it("leaves alone a session of this home that starts after the start-up began", async () => {
      const tmux = tmuxWith({
        "fd-run-own": `${home}/sockets/fd-run-own.sock`,
        "fd-bp-late": `${home}/sockets/bp.sock`,
      });
      const running = ["fd-run-own"];
      const handler = createEngineHandler(
        options({
          home,
          fs: homeWith(...leftBehind),
          openStores: () => ({ ...stores(), migrations: wiped }),
          ...tmux.overrides,
          flowdeckSessions: async () => [...running],
        }),
      );

      const startingUp = handler.startUp();
      running.push("fd-bp-late");
      await startingUp;

      expect(tmux.ended).toEqual(["fd-run-own"]);
    });

    it("ends a session whose socket path reaches this home through a link", async () => {
      const fs = homeWith(...leftBehind);
      fs.link("/linked-home", home);
      const tmux = tmuxWith({ "fd-run-own": "/linked-home/sockets/fd-run-own.sock" });

      await startedWith(fs, wiped, tmux.overrides);

      expect(tmux.ended).toEqual(["fd-run-own"]);
    });

    it("ends nothing and removes the folders as before when no session is left", async () => {
      const fs = homeWith(...leftBehind, ...kept);
      const tmux = tmuxWith({});

      await startedWith(fs, wiped, tmux.overrides);

      expect(tmux.ended).toEqual([]);
      expect(await present(fs, leftBehind)).toEqual([]);
      expect(await present(fs, kept)).toEqual(kept);
    });

    it("still ends the other sessions and removes the folders when one session cannot be read", async () => {
      const fs = homeWith(...leftBehind);
      const tmux = tmuxWith({
        "fd-run-stale": new Error("no server running on /tmp/tmux-502/fd-run-stale"),
        "fd-run-own": `${home}/sockets/fd-run-own.sock`,
      });

      await startedWith(fs, wiped, tmux.overrides);

      expect(tmux.ended).toEqual(["fd-run-own"]);
      expect(await present(fs, leftBehind)).toEqual([]);
    });

    it("still removes the folders when the sessions cannot be listed", async () => {
      const fs = homeWith(...leftBehind);
      const tmux = tmuxWith({ "fd-run-own": `${home}/sockets/fd-run-own.sock` });

      await startedWith(fs, wiped, {
        ...tmux.overrides,
        flowdeckSessions: () => Promise.reject(new Error("permission denied")),
      });

      expect(tmux.ended).toEqual([]);
      expect(await present(fs, leftBehind)).toEqual([]);
    });

    it("ends no session while another Flowdeck holds the home", async () => {
      const tmux = tmuxWith({ "fd-run-own": `${home}/sockets/fd-run-own.sock` });

      await startedWith(homeWith(...leftBehind), wiped, {
        ...tmux.overrides,
        homeLock: { acquire: async () => false },
      });

      expect(tmux.ended).toEqual([]);
    });

    describe("on real git", () => {
      const committer = [
        "-c",
        "user.name=Flowdeck Test",
        "-c",
        "user.email=test@flowdeck.invalid",
        "-c",
        "commit.gpgsign=false",
      ];
      const gitIn = async (folder: string, ...args: string[]) =>
        (await promisify(execFile)("git", ["-C", folder, ...args])).stdout;
      const registered = async (repo: string) =>
        (await gitIn(repo, "worktree", "list", "--porcelain"))
          .split("\n")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => line.slice("worktree ".length));
      const branchesOf = (repo: string) =>
        gitIn(repo, "branch", "--list", "--format=%(refname:short)");

      let realHome: string;
      let outside: string;
      let repo: string;
      const git = new GitWorktree();

      beforeEach(async () => {
        realHome = await realpath(await mkdtemp(join(tmpdir(), "fd-clean-home-")));
        outside = await realpath(await mkdtemp(join(tmpdir(), "fd-clean-outside-")));
        const made = await createTmpRepo({ commit: true });
        repo = made.path;
      });

      afterEach(async () => {
        await rm(realHome, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
        await rm(repo, { recursive: true, force: true });
      });

      const addOn = (branch: string, path: string, create = true) =>
        git.add({ repo, base: "main", branch, path, create });

      const startedAtRealHome = async (home = realHome) => {
        const handler = createEngineHandler(
          options({
            home,
            fs: new NodeFileSystem(),
            openStores: () => ({ ...stores(), migrations: wiped }),
            worktree: git,
            gitState: new GitFolderState(),
          }),
        );
        await handler.startUp();
      };

      it("unregisters the Flowdeck worktrees it deletes and their flowdeck branches, leaving the user's worktree and branch alone", async () => {
        await addOn("flowdeck/b1", sessionWorktree(workspaceDir(realHome, "b1"), "s"));
        await addOn("flowdeck/b2", join(realHome, "workspaces", "b2", basename(repo)));
        await addOn("flowdeck/abcd1234", join(realHome, "worktrees", "abcd1234"));
        await addOn("user/wt", join(outside, "wt"));
        await gitIn(repo, "branch", "user/keep");
        await gitIn(repo, "worktree", "add", "--detach", join(outside, "gone"));
        await rm(join(outside, "gone"), { recursive: true, force: true });

        await startedAtRealHome();

        expect((await registered(repo)).sort()).toEqual(
          [repo, join(outside, "gone"), join(outside, "wt")].sort(),
        );
        expect(await branchesOf(repo)).toBe("main\nuser/keep\nuser/wt\n");
      });

      it("keeps a flowdeck branch that holds commits found nowhere else", async () => {
        const path = sessionWorktree(workspaceDir(realHome, "b1"), "s");
        await addOn("flowdeck/b1", path);
        await writeFile(join(path, "made.txt"), "made\n");
        await gitIn(path, "add", "made.txt");
        await gitIn(path, ...committer, "commit", "--quiet", "-m", "made");

        await startedAtRealHome();

        expect(await registered(repo)).toEqual([repo]);
        expect(await branchesOf(repo)).toBe("flowdeck/b1\nmain\n");
      });

      it("keeps a branch not named flowdeck/ that a Flowdeck worktree held", async () => {
        await gitIn(repo, "branch", "test/syncer-build");
        await addOn("test/syncer-build", sessionWorktree(workspaceDir(realHome, "b1"), "s"), false);

        await startedAtRealHome();

        expect(await registered(repo)).toEqual([repo]);
        expect(await branchesOf(repo)).toBe("main\ntest/syncer-build\n");
      });

      it("unregisters the Flowdeck worktrees when the home is reached through a symlink", async () => {
        const linkedHome = join(outside, "home");
        await symlink(realHome, linkedHome);
        await addOn("flowdeck/b1", sessionWorktree(workspaceDir(realHome, "b1"), "s"));
        await addOn("flowdeck/abcd1234", join(realHome, "worktrees", "abcd1234"));

        await startedAtRealHome(linkedHome);

        expect(await registered(repo)).toEqual([repo]);
        expect(await branchesOf(repo)).toBe("main\n");
      });

      it("leaves alone a user's worktree that a symlink under the home leads to", async () => {
        const users = join(outside, "wt");
        await addOn("user/wt", users);
        await writeFile(join(users, "mine.txt"), "mine\n");
        await symlink(outside, join(realHome, "worktrees"));

        await startedAtRealHome();

        expect((await registered(repo)).sort()).toEqual([repo, users].sort());
        expect(await readFile(join(users, "mine.txt"), "utf8")).toBe("mine\n");
        expect(await branchesOf(repo)).toBe("main\nuser/wt\n");
      });

      it("leaves alone a user's worktree inside the home that a symlink under the home leads to", async () => {
        const users = join(realHome, "mine", "wt");
        await addOn("user/wt", users);
        await writeFile(join(users, "mine.txt"), "mine\n");
        await symlink(join(realHome, "mine"), join(realHome, "worktrees"));

        await startedAtRealHome();

        expect((await registered(repo)).sort()).toEqual([repo, users].sort());
        expect(await readFile(join(users, "mine.txt"), "utf8")).toBe("mine\n");
        expect(await branchesOf(repo)).toBe("main\nuser/wt\n");
      });

      it("unregisters a Flowdeck worktree of a bare repo", async () => {
        const bare = join(outside, "bare.git");
        await promisify(execFile)("git", ["clone", "--quiet", "--bare", repo, bare]);
        await gitIn(
          bare,
          "worktree",
          "add",
          "-b",
          "flowdeck/b1",
          join(realHome, "workspaces", "b1", "bare"),
          "main",
        );

        await startedAtRealHome();

        expect(await registered(bare)).toEqual([bare]);
        expect(await branchesOf(bare)).toBe("main\n");
      });
    });

    const seeded = (worktree: FakeWorktree, held: Record<string, [string, string]>) => {
      for (const [path, [repo, branch]] of Object.entries(held)) {
        worktree.worktrees.set(path, { repo, base: "main", branch });
      }
      return homeWith(...Object.keys(held).map((path) => `${path}/README.md`));
    };

    it("reads each worktree's checkout before the folders are removed", async () => {
      const read: [string, boolean][] = [];
      let fs = new FakeFileSystem();
      const worktree = new (class extends FakeWorktree {
        override async checkoutAt(path: string) {
          read.push([path, await fs.exists(path)]);
          return super.checkoutAt(path);
        }
      })();
      const v12 = `${home}/workspaces/b1/sessions/s/repo`;
      const v11 = `${home}/workspaces/b2/repo`;
      const old = `${home}/worktrees/abcd1234`;
      fs = seeded(worktree, {
        [v12]: ["/repo", "flowdeck/b1"],
        [v11]: ["/repo", "flowdeck/b2"],
        [old]: ["/repo", "flowdeck/abcd1234"],
      });

      await startedWith(fs, wiped, { worktree });

      expect(read).toEqual(
        expect.arrayContaining([
          [v12, true],
          [v11, true],
          [old, true],
        ]),
      );
    });

    it("clears the other repos and still removes the folders when one repo fails", async () => {
      const worktree = new (class extends FakeWorktree {
        override async remove(options: WorktreeRemoveOptions) {
          if (options.repo === "/repo-a") throw new Error("index.lock exists");
          return super.remove(options);
        }
      })();
      const pathA = `${home}/workspaces/a/repo-a`;
      const pathB = `${home}/workspaces/b/repo-b`;
      const fs = seeded(worktree, {
        [pathA]: ["/repo-a", "flowdeck/a"],
        [pathB]: ["/repo-b", "flowdeck/b"],
      });

      await startedWith(fs, wiped, { worktree });

      expect(worktree.removed.map(({ path }) => path)).toEqual([pathB]);
      expect(worktree.deletedBranches).toEqual([{ repo: "/repo-b", branch: "flowdeck/b" }]);
      expect(await present(fs, [`${pathA}/README.md`, `${pathB}/README.md`])).toEqual([]);
    });

    it("keeps a flowdeck branch another worktree still has checked out", async () => {
      const worktree = new FakeWorktree();
      const path = `${home}/workspaces/b2/repo`;
      const fs = seeded(worktree, { [path]: ["/repo", "flowdeck/b2"] });

      await startedWith(fs, wiped, {
        worktree,
        gitState: new FakeGitState(
          {},
          { checkedOut: { "/repo": { "flowdeck/b2": "/elsewhere" } } },
        ),
      });

      expect(worktree.removed.map(({ path: removed }) => removed)).toEqual([path]);
      expect(worktree.deletedBranches).toEqual([]);
    });

    it("touches no worktree when another process holds the home", async () => {
      const read: string[] = [];
      const worktree = new (class extends FakeWorktree {
        override async checkoutAt(path: string) {
          read.push(path);
          return super.checkoutAt(path);
        }
      })();
      const fs = seeded(worktree, { [`${home}/workspaces/b2/repo`]: ["/repo", "flowdeck/b2"] });

      await startedWith(fs, wiped, { worktree, homeLock: { acquire: async () => false } });

      expect(read).toEqual([]);
      expect(worktree.removed).toEqual([]);
    });

    it("still removes the folders and ends the sessions when a folder of the home cannot be read", async () => {
      const fs = new (class extends FakeFileSystem {
        override async folders(dir: string) {
          if (dir === `${home}/workspaces/b1/sessions`)
            throw new Error("EACCES: permission denied");
          return super.folders(dir);
        }
      })(Object.fromEntries(leftBehind.map((path) => [path, "x"])));
      const tmux = tmuxWith({ "fd-run-own": `${home}/sockets/fd-run-own.sock` });

      await startedWith(fs, wiped, tmux.overrides);

      expect(await present(fs, leftBehind)).toEqual([]);
      expect(tmux.ended).toEqual(["fd-run-own"]);
    });
  });

  describe("doctor", () => {
    it("reports the installed connectors from a request with no payload, without any setting's value", async () => {
      const handler = createEngineHandler(
        options({
          connectors: new FakeConnectorSource({
            jira,
            slack: { command: "slack-mcp", env: { SLACK_TOKEN: "xoxb-secret" } },
          }),
        }),
      );

      const answer = await handler.handle({ id: 1, type: "doctor" });

      expect(answer).toEqual({
        id: 1,
        ok: true,
        value: {
          installed: [
            { name: "jira", status: "ok", settings: [] },
            { name: "slack", status: "ok", settings: [{ name: "SLACK_TOKEN", set: true }] },
          ],
        },
      });
      expect(JSON.stringify(answer)).not.toContain("xoxb-secret");
    });

    it("answers a connector source that cannot be read as an error", async () => {
      const connectors = new FakeConnectorSource();
      connectors.list = () => Promise.reject(new Error("~/.claude.json is not valid JSON"));
      const handler = createEngineHandler(options({ connectors }));

      expect(await handler.handle({ id: 1, type: "doctor" })).toEqual({
        id: 1,
        ok: false,
        error: "~/.claude.json is not valid JSON",
      });
    });
  });

  describe("run-build", () => {
    let home: string;
    let repo: TmpRepo;
    let progress: FakeBuildProgressStore;
    let flows: FakeFlowStore;
    let pushes: EnginePush[];
    let handler: ReturnType<typeof createEngineHandler>;
    let nextId: number;
    let names: number;

    const inFolder = (input: Flow, { repo, base }: { repo?: string; base?: string }): Flow => ({
      ...input,
      containers: input.containers.map((container) =>
        container.kind === "session"
          ? { ...container, repo: repo ?? "", branch: base ?? container.branch }
          : container,
      ),
    });

    const atRepo = (input: Flow): Flow => inFolder(input, { repo: repo.path });

    const twoAgents = () =>
      atRepo(onWorkspaceMainFlow([agent("write"), agent("check")], [thenWire("write", "check")]));

    const collectInto = (sink: EnginePush[]) => (push: EnginePush) => {
      sink.push(push);
    };

    const handlerWith = (overrides: Partial<EngineHandlerOptions> = {}) =>
      createEngineHandler(
        options({
          openStores: () => ({ flows }),
          buildProgress: progress,
          home,
          publish: collectInto(pushes),
          prepareHooks: () => ({
            kind: "ok",
            nodePath: process.execPath,
            hookScriptPath: `${home}/hooks/flowdeck-hook.cjs`,
            guardScriptPath: `${home}/hooks/flowdeck-build-guard.cjs`,
            webGuardScriptPath: `${home}/hooks/flowdeck-web-guard.cjs`,
          }),
          gitState: gitAt(repo.path),
          ...overrides,
        }),
      );

    type Built =
      { kind: "built"; id: string } | { kind: "error"; message: string; problems?: unknown[] };

    type BuildAnswer =
      | { kind: "started"; pendingId: string }
      | { kind: "error"; message: string; problems?: unknown[] };

    const buildEnd = (pendingId: string) =>
      vi.waitFor(
        () => {
          const ended = pushes.findLast(
            (push): push is Extract<EnginePush, { push: "build-progress" }> =>
              push.push === "build-progress" &&
              push.pendingId === pendingId &&
              push.progress.outcomeLabel !== undefined,
          );
          if (ended === undefined) throw new Error(`build ${pendingId} still going`);
          return ended;
        },
        { timeout: 5000 },
      );

    const builtFrom = async (answer: BuildAnswer): Promise<Built> => {
      if (answer.kind === "error") return answer;
      const { buildId, progress } = await buildEnd(answer.pendingId);
      if (buildId !== undefined) return { kind: "built", id: buildId };
      const failed = progress.steps.find((step) => step.status === "failed");
      return { kind: "error", message: failed?.message ?? progress.chip };
    };

    const buildLatest = async (request: Record<string, unknown> = {}): Promise<Built> => {
      const opened = await handler.handle({ id: nextId++, type: "open-flow", payload: {} });
      const { flowId, version } = (opened as { value: { flowId: string; version: number } }).value;
      const answered = await handler.handle({
        id: nextId++,
        type: "build-version",
        payload: { flowId, version, name: `build-${++names}`, ...request },
      });
      return builtFrom((answered as { value: BuildAnswer }).value);
    };

    const builtId = async (request: Record<string, unknown> = {}) => {
      const built = await buildLatest(request);
      if (built.kind !== "built") throw new Error(`did not build: ${JSON.stringify(built)}`);
      return built.id;
    };

    const runs = {
      listBuilds: () => {
        const workspaces = join(home, "workspaces");
        if (!existsSync(workspaces)) return [];
        return readdirSync(workspaces).flatMap((id) => {
          const dir = join(workspaces, id);
          if (!existsSync(join(dir, "flow.json")) || !existsSync(join(dir, "build.json"))) {
            return [];
          }
          const identity = buildIdentitySchema.parse(
            JSON.parse(readFileSync(join(dir, "build.json"), "utf8")),
          );
          const [first] = identity.containers;
          return [
            {
              id,
              dir,
              ...identity,
              branch: first?.branch,
              branchCreated: first?.branchCreated,
            },
          ];
        });
      },
      findBuild: (buildId: string) => runs.listBuilds().find((build) => build.id === buildId),
      buildWorktrees: (buildId: string) =>
        (runs.findBuild(buildId)?.containers ?? []).map(({ worktree }) => ({ path: worktree })),
    };

    const buildDirOf = (buildId: string) => {
      const built = runs.findBuild(buildId);
      if (built === undefined) throw new Error(`no build ${buildId}`);
      return built.dir;
    };

    const worktreeOf = (buildId: string) => sessionWorktree(buildDirOf(buildId), "main");

    const sessionPushes = (runId?: string) =>
      pushes.filter(
        (push) => push.push === "session" && (runId === undefined || push.runId === runId),
      );

    const expectErrorAndNoRun = async (message: string | RegExp) => {
      const result = await buildLatest();
      expect(result).toMatchObject({
        kind: "error",
        message: typeof message === "string" ? message : expect.stringMatching(message),
      });
    };

    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), "fd-home-"));
      repo = await createTmpRepo();
      progress = new FakeBuildProgressStore();
      flows = new FakeFlowStore();
      pushes = [];
      nextId = 1;
      names = 0;
      handler = handlerWith();
    });

    afterEach(async () => {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
    });

    describe("in the build's worktree", () => {
      let source: TmpRepo;

      const twoInSource = () =>
        inFolder(onWorkspaceMainFlow([agent("s1"), agent("s2")], [thenWire("s1", "s2")]), {
          repo: source.path,
          base: "main",
        });

      beforeEach(async () => {
        source = await createTmpRepo({ commit: true });
      });

      afterEach(async () => {
        await source.cleanup();
      });

      it("fails the worktree sub-step with git's message when the worktree cannot be cut, recording no build", async () => {
        handler = handlerWith({
          worktree: new FakeWorktree({ failWith: "git worktree add exploded" }),
          gitState: gitAt(source.path),
        });
        flows.save(twoInSource());

        const built = await buildLatest();

        expect(built).toMatchObject({ kind: "error" });
        const [ended] = progress.listLatestEndedPendingBuildsByName();
        expect(ended?.outcome).toBe("failed");
        const events = progress.buildEvents(ended?.id ?? "");
        expect(events.at(-1)).toMatchObject({
          type: "worktree",
          status: "failed",
          message: expect.stringMatching(/git worktree add exploded/),
        });
        expect(events).not.toContainEqual(
          expect.objectContaining({ type: "step", step: 2, status: "failed" }),
        );
        expect(runs.listBuilds()).toEqual([]);
      });
    });

    it("returns the hook preparation error", async () => {
      handler = handlerWith({
        prepareHooks: () => ({ kind: "error", message: "No executable node on PATH" }),
      });
      flows.save(twoAgents());

      await expectErrorAndNoRun("No executable node on PATH");
    });

    it("returns the validation problems of a flow that does not build, in plain words", async () => {
      flows.save(
        atRepo(onWorkspaceMainFlow([loop("retry", { settings: { cap: 0, onCap: "fail" } })], [])),
      );

      await expectErrorAndNoRun(/^retry: Loop cap 0 is not a whole number of at least 1\./);
      expect(runs.listBuilds()).toEqual([]);
    });

    it("lists every build problem with its node and field, and no rule ids", async () => {
      flows.save(
        atRepo(
          onWorkspaceMainFlow(
            [
              loop("retry", { settings: { cap: 0, onCap: "fail" } }),
              agent("body", { parent: "retry", settings: { instructions: "" } }),
            ],
            [],
          ),
        ),
      );

      const built = await buildLatest();

      expect(built).toEqual({
        kind: "error",
        message: [
          "retry: Loop cap 0 is not a whole number of at least 1.",
          "body: Write what the agent should do.",
        ].join("\n"),
        problems: [
          { node: "retry", field: "cap", text: "Loop cap 0 is not a whole number of at least 1." },
          { node: "body", field: "instructions", text: "Write what the agent should do." },
        ],
      });
    });

    it("records the build on disk with its identity and manifest", async () => {
      flows.save(twoAgents());
      flows.save(twoAgents());

      const buildId = await builtId();

      const [built] = runs.listBuilds();
      expect(built?.id).toBe(buildId);
      expect(existsSync(join(built?.dir ?? "", "manifest.json"))).toBe(true);
    });

    describe("builds", () => {
      it("builds a chosen version under a name, lists it and reads its files", async () => {
        const worktree = new FakeWorktree();
        handler = handlerWith({ worktree });
        flows.save(twoAgents());
        const v1 = twoAgents();
        flows.save({ ...v1, nodes: v1.nodes.filter((node) => node.id === "write"), wires: [] });

        const answered = await handler.handle({
          id: 1,
          type: "build-version",
          payload: { flowId: "flow-1", version: 1, name: "fix-login", base: "main" },
        });
        expect(answered).toMatchObject({ id: 1, ok: true, value: { kind: "started" } });
        const built = await builtFrom((answered as { value: BuildAnswer }).value);
        expect(built).toMatchObject({ kind: "built" });
        const id = built.kind === "built" ? built.id : "";
        const dir = buildDirOf(id);
        expect(dir).toBe(join(home, "workspaces", id));
        expect(worktree.calls).toEqual([
          {
            repo: repo.path,
            base: "main",
            branch: `flowdeck/fix-login-${id.slice(0, 8)}`,
            create: true,
            path: sessionWorktree(dir, "main"),
          },
        ]);

        const listedBuilds = await handler.handle({ id: 2, type: "list-builds" });
        expect(listedBuilds).toEqual({
          id: 2,
          ok: true,
          value: [
            expect.objectContaining({
              id,
              name: "fix-login",
              createdAt: expect.any(Number),
            }),
          ],
        });
        expect((listedBuilds as { value: object[] }).value[0]).not.toHaveProperty("old");

        const files = await handler.handle({
          id: 3,
          type: "build-files",
          payload: { buildId: id },
        });
        const listed = (files as { value: { path: string; content: string }[] }).value;
        expect(listed.map((file) => file.path)).toContain("manifest.json");
        expect(listed.find((file) => file.path === "manifest.json")?.content).toBe(
          await new NodeFileSystem().readFile(`${dir}/manifest.json`),
        );
      });

      it.each([
        { mode: "existing", branch: { mode: "existing", name: "feat-y" }, created: false },
        {
          mode: "new",
          branch: { mode: "new", name: "flowdeck/login-fix", base: "main" },
          created: true,
        },
      ])("builds on the $mode branch the request names", async ({ branch, created }) => {
        const worktree = new FakeWorktree();
        handler = handlerWith({
          worktree,
          gitState: new FakeGitState(
            { [repo.path]: { kind: "branch", name: "main" } },
            { branches: { [repo.path]: ["main", "feat-y"] } },
          ),
        });
        flows.save(twoAgents());

        const answered = await handler.handle({
          id: 1,
          type: "build-version",
          payload: { flowId: "flow-1", version: 1, name: "fix-login", branch },
        });

        const built = await builtFrom((answered as { value: BuildAnswer }).value);
        if (built.kind !== "built") throw new Error(`did not build: ${JSON.stringify(built)}`);
        expect(worktree.calls).toEqual([
          expect.objectContaining({ branch: branch.name, create: created }),
        ]);
        expect(runs.findBuild(built.id)).toMatchObject({
          branch: branch.name,
          branchCreated: created,
        });
      });

      it("ships the configured run-log script in the workspace plugin", async () => {
        flows.save(twoAgents());

        const answered = await handler.handle({
          id: 1,
          type: "build-version",
          payload: { flowId: "flow-1", version: 1, name: "fix-login", base: "main" },
        });

        const built = await builtFrom((answered as { value: BuildAnswer }).value);
        if (built.kind !== "built") throw new Error(`did not build: ${JSON.stringify(built)}`);
        const script = await new NodeFileSystem()
          .readFile(`${buildDirOf(built.id)}/workspace/plugin/hooks/flowdeck-run-log.cjs`)
          .catch(() => null);
        expect(script).toBe("flowdeck-run-log");
      });

      it("builds one version twice under two names as two builds", async () => {
        flows.save(twoAgents());

        const first = await builtId({ name: "first" });
        const second = await builtId({ name: "second" });

        expect(first).not.toBe(second);
        const listed = await handler.handle({ id: 9, type: "list-builds" });
        expect(
          (listed as { value: { id: string; name: string }[] }).value.map((b) => [b.id, b.name]),
        ).toEqual(
          expect.arrayContaining([
            [first, "first"],
            [second, "second"],
          ]),
        );
        expect(runs.findBuild(first)?.dir).not.toBe(runs.findBuild(second)?.dir);
      });

      it("leaves a loose node out of the workspace manifest", async () => {
        const main = twoAgents();
        const workspace = main.containers.find((container) => container.kind === "workspace");
        if (workspace === undefined) throw new Error("twoAgents has no workspace container");
        flows.save({
          ...main,
          nodes: [...main.nodes, agent("loose")] as Flow["nodes"],
          containers: main.containers.map((container) =>
            container === workspace
              ? { ...workspace, nodes: [...workspace.nodes, "loose"] }
              : container,
          ),
        });
        const mainIds = workspace.nodes;

        const buildId = await builtId();
        const manifest = JSON.parse(
          await new NodeFileSystem().readFile(`${buildDirOf(buildId)}/manifest.json`),
        ) as { containers: { kind: string; nodes: { id: string }[] }[] };

        expect(
          manifest.containers
            .find((container) => container.kind === "workspace")
            ?.nodes.map((node) => node.id),
        ).toEqual(mainIds);
      });

      it("answers an unsaved version, an unknown build's files and a bad payload with errors", async () => {
        flows.save(twoAgents());

        expect(
          await handler.handle({
            id: 1,
            type: "build-version",
            payload: { flowId: "flow-1", version: 5, name: "fix-login" },
          }),
        ).toEqual({
          id: 1,
          ok: true,
          value: {
            kind: "error",
            message: "flow-1 has no saved version 5",
            problems: [{ text: "flow-1 has no saved version 5" }],
          },
        });
        expect(
          await handler.handle({ id: 3, type: "build-files", payload: { buildId: "nope" } }),
        ).toEqual({ id: 3, ok: false, error: "No build nope" });
        expect(await handler.handle({ id: 4, type: "build-version", payload: {} })).toMatchObject({
          id: 4,
          ok: false,
        });
      });
    });

    describe("build-version in stages", () => {
      class HeldWorktree extends FakeWorktree {
        private gate: Promise<void> | undefined;
        private open: () => void = () => undefined;

        hold() {
          this.gate = new Promise((resolve) => {
            this.open = resolve;
          });
        }

        release() {
          this.open();
          this.gate = undefined;
        }

        override async add(options: WorktreeAddOptions): Promise<void> {
          await this.gate;
          return super.add(options);
        }
      }

      type ProgressPush = Extract<EnginePush, { push: "build-progress" }>;

      let worktree: HeldWorktree;

      const progressPushes = (pendingId: string) =>
        pushes.filter(
          (push): push is ProgressPush =>
            push.push === "build-progress" && push.pendingId === pendingId,
        );

      const answeredWithin = async (pending: Promise<unknown>, ms = 1000) =>
        Promise.race([
          pending,
          new Promise((resolve) => setTimeout(() => resolve("still building"), ms)),
        ]);

      const buildVersionOf = (flowId: string, name: string) =>
        answeredWithin(
          handler.handle({
            id: nextId++,
            type: "build-version",
            payload: { flowId, version: 1, name },
          }),
        );

      const startedPendingId = async (flowId: string, name: string) => {
        const answered = await buildVersionOf(flowId, name);
        expect(answered).toMatchObject({
          ok: true,
          value: { kind: "started", pendingId: expect.any(String) },
        });
        return (answered as { value: { pendingId: string } }).value.pendingId;
      };

      const untilBuilt = (pendingId: string) =>
        vi.waitFor(
          () => {
            expect(progressPushes(pendingId).at(-1)?.progress.chip).toBe("Built · v1");
          },
          { timeout: 3000 },
        );

      beforeEach(() => {
        worktree = new HeldWorktree();
        handler = handlerWith({ worktree });
      });

      afterEach(async () => {
        worktree.release();
        await vi.waitFor(() => {
          expect(progress.listPendingBuilds()).toEqual([]);
        });
      });

      it("answers started with the pending id before the build ends, recording no build yet", async () => {
        flows.save(twoAgents());
        worktree.hold();

        const answered = await buildVersionOf("flow-1", "fix-login");

        expect(answered).toEqual({
          id: 1,
          ok: true,
          value: { kind: "started", pendingId: expect.any(String) },
        });
        const { pendingId } = (answered as { value: { pendingId: string } }).value;
        expect(progress.listPendingBuilds()).toEqual([
          expect.objectContaining({
            id: pendingId,
            flowId: "flow-1",
            version: 1,
            name: "fix-login",
          }),
        ]);
        expect(runs.listBuilds()).toEqual([]);
      });

      it("pushes the build's progress once for each event, the last Built · v1 with the build id", async () => {
        flows.save(twoAgents());

        const pendingId = await startedPendingId("flow-1", "fix-login");
        await untilBuilt(pendingId);

        const sent = progressPushes(pendingId);
        expect(progress.buildEvents(pendingId)).toHaveLength(20);
        expect(sent.map((push) => push.progress.chip)).toEqual([
          ...Array<string>(2).fill("Building · step 1 of 5"),
          ...Array<string>(4).fill("Building · step 2 of 5"),
          ...Array<string>(8).fill("Building · step 3 of 5"),
          ...Array<string>(4).fill("Building · step 4 of 5"),
          ...Array<string>(2).fill("Building · step 5 of 5"),
          "Built · v1",
        ]);
        const [built] = runs.listBuilds();
        expect(built).toBeDefined();
        expect(sent.at(-1)?.buildId).toBe(built?.id);
      });

      it("pushes each entry with the build's name, start, events, blueprint and blueprint id", async () => {
        flows.save(twoAgents(), { name: "Nightly" });

        const pendingId = await startedPendingId("flow-1", "fix-login");
        await untilBuilt(pendingId);

        const sent = progressPushes(pendingId);
        const ended = progress.pendingBuild(pendingId);
        expect(sent.every((push) => push.flowId === "flow-1")).toBe(true);
        expect(sent.at(-1)).toMatchObject({
          pendingId,
          name: "fix-login",
          startedAt: ended?.startedAt,
          endedAt: ended?.endedAt,
          outcome: "built",
          blueprintName: "Nightly",
          blueprintVersion: 1,
          events: progress.buildEvents(pendingId),
        });
      });

      it("starts a second build of the blueprint under another name while it builds, and refuses the same name", async () => {
        flows.save(twoAgents());
        worktree.hold();
        const first = await startedPendingId("flow-1", "fix-login");

        const second = await buildVersionOf("flow-1", "fix-other");
        const again = await buildVersionOf("flow-1", "fix-login");

        expect(second).toMatchObject({
          ok: true,
          value: { kind: "started", pendingId: expect.any(String) },
        });
        expect(again).toMatchObject({
          ok: true,
          value: { kind: "error", message: "A build named fix-login is already building." },
        });
        const { pendingId: secondId } = (second as { value: { pendingId: string } }).value;
        expect(progress.listPendingBuilds().map((pending) => pending.id)).toEqual([
          first,
          secondId,
        ]);
      });

      it("lists every open build and each name's latest ended one, from the store alone", async () => {
        flows.save(twoAgents(), { name: "Nightly" });
        handler = handlerWith({ worktree: new FakeWorktree({ failWith: "git said no" }) });
        const failed = await startedPendingId("flow-1", "fix-a");
        await vi.waitFor(() => {
          expect(progressPushes(failed).at(-1)?.progress.chip).toBe("Failed");
        });
        handler = handlerWith({ worktree });
        const built = await startedPendingId("flow-1", "fix-b");
        await untilBuilt(built);
        worktree.hold();
        const open = await startedPendingId("flow-1", "fix-c");
        await vi.waitFor(() => {
          expect(progressPushes(open).at(-1)?.progress.chip).toBe("Building · step 2 of 5");
        });
        const withoutBlueprint = handlerWith({
          worktree,
          openStores: () => ({ flows: new FakeFlowStore() }),
        });

        const listed = await withoutBlueprint.handle({ id: nextId++, type: "build-progress-list" });

        expect(listed).toMatchObject({ ok: true });
        const value = (listed as { value: Record<string, unknown>[] }).value;
        expect(value.map((entry) => entry.pendingId).sort()).toEqual([failed, open].sort());
        expect(value.every((entry) => entry.flowId === "flow-1")).toBe(true);
        expect(value).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              pendingId: open,
              name: "fix-c",
              blueprintName: "Nightly",
              blueprintVersion: 1,
              progress: expect.objectContaining({ chip: "Building · step 2 of 5" }),
            }),
            expect.objectContaining({
              pendingId: failed,
              name: "fix-a",
              outcome: "failed",
              blueprintName: "Nightly",
              blueprintVersion: 1,
              events: progress.buildEvents(failed),
            }),
          ]),
        );
      });
    });

    describe("the build session", () => {
      type OpenSpec = BuildAgentsOpenSpec & { claudeSessionId?: string };
      type ProgressPush = Extract<EnginePush, { push: "build-progress" }>;

      class WatchedBuildAgents implements BuildAgents {
        readonly fake: FakeBuildAgents;
        turnsStarted = 0;
        private held = false;

        constructor(
          private readonly onOpen: (spec: OpenSpec) => void,
          script?: FakeBuildScript,
        ) {
          this.fake = new FakeBuildAgents({
            fs: new NodeFileSystem(),
            ...(script === undefined ? {} : { script }),
          });
        }

        holdTurns() {
          this.held = true;
        }

        readonly open: BuildAgents["open"] = async (spec) => {
          this.onOpen(spec);
          return this.fake.open(spec);
        };

        readonly turn: BuildAgents["turn"] = async (sessionName, text, onCall, onStep) => {
          this.turnsStarted += 1;
          if (this.held) return new Promise<BuildTurnResult>(() => undefined);
          return this.fake.turn(sessionName, text, onCall, onStep);
        };

        readonly alive: BuildAgents["alive"] = (sessionName) => this.fake.alive(sessionName);

        readonly close: BuildAgents["close"] = (sessionName) => this.fake.close(sessionName);
      }

      const usageEntries: UsageEntry[] = [
        {
          messageId: "m1",
          model: "claude-sonnet-5",
          inputTokens: 1200,
          outputTokens: 300,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheReadTokens: 0,
        },
        {
          messageId: "m2",
          model: "claude-sonnet-5",
          inputTokens: 800,
          outputTokens: 200,
          cacheWrite5mTokens: 0,
          cacheWrite1hTokens: 0,
          cacheReadTokens: 0,
        },
      ];

      let agents: WatchedBuildAgents;
      let usage: FakeUsageSource;

      const startedPendingId = async (
        name = "fix-login",
        extra: { buildModel?: string; version?: number } = {},
      ) => {
        const answered = await handler.handle({
          id: nextId++,
          type: "build-version",
          payload: { flowId: "flow-1", version: 1, name, ...extra },
        });
        expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
        return (answered as { value: { pendingId: string } }).value.pendingId;
      };

      const endPush = (pendingId: string) =>
        vi.waitFor(
          () => {
            const ended = pushes.findLast(
              (push): push is ProgressPush =>
                push.push === "build-progress" &&
                push.pendingId === pendingId &&
                push.progress.outcomeLabel !== undefined,
            );
            if (ended === undefined) throw new Error(`build ${pendingId} still going`);
            return ended;
          },
          { timeout: 3000 },
        );

      const piecesTurned = () =>
        agents.fake.turns.flatMap(({ text }) =>
          text.split("\n").flatMap((line) => {
            const marker = markerOf(line);
            return "piece" in marker ? [marker.piece] : [];
          }),
        );

      const sessionEventName = (pendingId: string) =>
        progress
          .buildEvents(pendingId)
          .flatMap((event) => (event.type === "session" ? [event.name] : []))
          .at(0);

      beforeEach(() => {
        usage = new FakeUsageSource();
        agents = new WatchedBuildAgents(({ claudeSessionId }) => {
          if (claudeSessionId !== undefined) usage.setEntries(claudeSessionId, usageEntries);
        });
        handler = handlerWith({
          buildAgents: agents,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        flows.save(twoAgents());
      });

      afterEach(async () => {
        await vi.waitFor(() => {
          expect(progress.listPendingBuilds()).toEqual([]);
        });
      });

      it("opens the build session with the build model the request names, and records it on the session event", async () => {
        const pendingId = await startedPendingId("fix-login", { buildModel: "haiku" });
        await endPush(pendingId);

        expect(agents.fake.opened.map((spec) => spec.model)).toEqual(["haiku"]);
        expect(
          progress
            .buildEvents(pendingId)
            .flatMap((event) => (event.type === "session" ? [event] : [])),
        ).toEqual([expect.objectContaining({ model: "haiku" })]);
      });

      it("opens the build session with the blueprint's own build model when the request names none", async () => {
        const blueprint = twoAgents();
        const { version } = flows.save(
          { ...blueprint, settings: { ...blueprint.settings, buildModel: "opus" } },
          "flow-1",
        );

        const pendingId = await startedPendingId("fix-login", { version });
        await endPush(pendingId);

        expect(agents.fake.opened.map((spec) => spec.model)).toEqual(["opus"]);
      });

      it("announces the build session under the pending id", async () => {
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        const name = sessionEventName(pendingId);
        expect(name).toMatch(/^fd-build-/);
        expect(sessionPushes(pendingId)).toContainEqual({
          push: "session",
          runId: pendingId,
          value: name,
        });
      });

      it("stops a build mid-turn: closes its session, removes its workspace, ends it stopped and keeps its events", async () => {
        agents.holdTurns();
        const pendingId = await startedPendingId();
        await vi.waitFor(() => {
          expect(agents.turnsStarted).toBe(1);
        });
        const [opened] = agents.fake.opened;
        if (opened === undefined) throw new Error("the build session never opened");
        expect(await new NodeFileSystem().exists(opened.workspaceDir)).toBe(true);
        expect(await new NodeFileSystem().exists(opened.settingsPath)).toBe(true);
        const eventsBefore = progress.buildEvents(pendingId);

        const stopped = await Promise.race([
          handler.handle({ id: nextId++, type: "build-stop", payload: { pendingId } }),
          new Promise((resolve) => setTimeout(() => resolve("still stopping"), 1000)),
        ]);

        expect(stopped).toMatchObject({ ok: true });
        const ended = await endPush(pendingId);
        expect(ended.progress).toMatchObject({ chip: "Failed", outcomeLabel: "Stopped" });
        expect(progress.listPendingBuilds()).toEqual([]);
        expect(agents.fake.closed).toEqual([opened.sessionName]);
        expect(await new NodeFileSystem().exists(opened.workspaceDir)).toBe(false);
        expect(await new NodeFileSystem().exists(dirname(opened.settingsPath))).toBe(false);
        expect(progress.buildEvents(pendingId).slice(0, eventsBefore.length)).toEqual(eventsBefore);
        expect(runs.listBuilds()).toEqual([]);
      });

      describe("going builds at quit, the only work quit waits for", () => {
        const quitAnswer = async (type: "going-runs" | "stop-going-runs") => {
          const answered = await handler.handle({ id: nextId++, type });
          expect(answered).toMatchObject({ ok: true });
          return (answered as { value: unknown }).value;
        };

        const heldBuild = async () => {
          agents.holdTurns();
          const pendingId = await startedPendingId();
          await vi.waitFor(() => {
            expect(agents.turnsStarted).toBe(1);
          });
          const [opened] = agents.fake.opened;
          if (opened === undefined) throw new Error("the build session never opened");
          return { pendingId, sessionName: opened.sessionName };
        };

        it("lists a build it is driving and leaves it going", async () => {
          const { pendingId } = await heldBuild();

          expect(await quitAnswer("going-runs")).toStrictEqual({ pendingIds: [pendingId] });
          expect(agents.fake.closed).toEqual([]);
          expect(progress.pendingBuild(pendingId)?.endedAt).toBeUndefined();

          await handler.handle({ id: nextId++, type: "build-stop", payload: { pendingId } });
        });

        it("stops a build it is driving the way Stop does before it answers", async () => {
          const { pendingId, sessionName } = await heldBuild();

          expect(await quitAnswer("stop-going-runs")).toStrictEqual({ pendingIds: [pendingId] });
          expect(agents.fake.closed).toEqual([sessionName]);
          expect(progress.pendingBuild(pendingId)?.outcome).toBe("stopped");
          expect((await endPush(pendingId)).progress).toMatchObject({ outcomeLabel: "Stopped" });
        });

        it("lists nothing when nothing is going", async () => {
          expect(await quitAnswer("going-runs")).toStrictEqual({ pendingIds: [] });
        });
      });

      it("stops a build before its session opens: leaves neither its settings folder nor its workspace", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const asked: string[] = [];
        const writes = new NodeFileSystem();
        const fs: FileSystem = Object.assign(Object.create(writes) as NodeFileSystem, {
          writeFile: async (path: string, content: string) => {
            if (path.startsWith(join(home, "workspaces"))) {
              asked.push(path);
              await gate;
            }
            await writes.writeFile(path, content);
          },
        });
        handler = handlerWith({
          buildAgents: agents,
          fs,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId();
        await vi.waitFor(() => {
          expect(asked).toHaveLength(1);
        });

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        release();
        expect(await stopping).toMatchObject({ ok: true });
        await new Promise((resolve) => setTimeout(resolve, 100));

        expect(progress.buildEvents(pendingId).some((entry) => entry.type === "session")).toBe(
          false,
        );
        expect(await readdir(join(home, "workspaces")).catch(() => [])).toEqual([]);
        expect(await readdir(join(home, "build-sessions")).catch(() => [])).toEqual([]);
        expect(agents.fake.opened).toEqual([]);
      });

      it("records the build session's transcript cost after each turn, read under its Claude session id", async () => {
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        const [opened] = agents.fake.opened as OpenSpec[];
        const claudeSessionId = opened?.claudeSessionId;
        expect(claudeSessionId).toEqual(expect.any(String));
        expect(claudeSessionId).not.toBe(opened?.sessionName);
        expect(usage.calls).toContain(claudeSessionId);
        const costs = progress.buildEvents(pendingId).filter((event) => event.type === "cost");
        expect(costs).toHaveLength(agents.fake.turns.length);
        expect(costs.at(-1)).toMatchObject({
          inputTokens: 2000,
          outputTokens: 500,
          usd: costOf(usageEntries),
        });
      });

      it("folds each agent call of the build session into the build's Activity, owned by its piece", async () => {
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        const pieces = piecesTurned();
        expect(pieces.length).toBeGreaterThan(0);
        const activity = progress.buildActivity(pendingId);
        const ownerById = new Map(activity.map((entry) => [entry.id, entry.nodeId]));
        expect([...ownerById.values()].sort()).toEqual([...pieces].sort());
      });

      it("folds a build agent's own steps and report into its piece's Activity, and none into another piece", async () => {
        const writePiece = "workspace/plugin/agents/write.md";
        const checkPiece = "workspace/plugin/agents/check.md";
        const read = {
          agent_id: "ag-write",
          agent_type: "general-purpose",
          tool_name: "Read",
          tool_use_id: "read-write",
          tool_input: { file_path: "/work/plugin/agents/write.md" },
          flowdeck_hook_at: 20,
        };
        agents = new WatchedBuildAgents(() => undefined, {
          steps: {
            [writePiece]: [
              { kind: "PreToolUse", payload: read },
              {
                kind: "PostToolUse",
                payload: { ...read, tool_response: "body", duration_ms: 3 },
              },
            ],
          },
          reports: { [writePiece]: "Wrote the write piece." },
        });
        handler = handlerWith({
          buildAgents: agents,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        expect(piecesTurned()).toEqual(expect.arrayContaining([writePiece, checkPiece]));
        const latest = [
          ...new Map(progress.buildActivity(pendingId).map((entry) => [entry.id, entry])).values(),
        ];
        const stepsOf = (piece: string) =>
          latest.flatMap((entry) =>
            entry.kind === "tool" && entry.nodeId === piece
              ? [[entry.toolUseId, entry.result, entry.durationMs]]
              : [],
          );
        expect(stepsOf(writePiece)).toEqual([["read-write", "ok", 3]]);
        expect(stepsOf(checkPiece)).toEqual([]);
        const finishes = latest.flatMap((entry) =>
          entry.kind === "subagent" && entry.state === "finished"
            ? [[entry.nodeId, entry.report]]
            : [],
        );
        expect(finishes).toEqual(
          expect.arrayContaining([
            [writePiece, "Wrote the write piece."],
            [checkPiece, undefined],
          ]),
        );
      });

      it("pushes each build activity entry under its pending id, and answers build-activity with them", async () => {
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        const stored = progress.buildActivity(pendingId);
        expect(stored.length).toBeGreaterThan(0);
        const pushed = pushes.flatMap((push) =>
          push.push === "build-activity" && push.pendingId === pendingId ? [push.entry] : [],
        );
        expect(pushed).toEqual(stored);
        const answered = await handler.handle({
          id: nextId++,
          type: "build-activity",
          payload: { pendingId },
        });
        expect(answered).toMatchObject({ ok: true, value: stored });
      });

      it("ends a build that asks with its questions on the last progress push", async () => {
        const questions = [{ nodeId: "s1", text: "Who writes notes.md?", otherNodeId: "s2" }];
        agents = new WatchedBuildAgents(() => undefined, { questions });
        handler = handlerWith({
          buildAgents: agents,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId();

        const ended = await endPush(pendingId);

        expect(ended.progress.chip).toBe("Needs you");
        expect(ended.progress.questions).toEqual(questions);
      });

      it("lists a build that ended asking, with its questions, after the engine restarts", async () => {
        const questions = [{ nodeId: "s1", text: "Who writes notes.md?", otherNodeId: "s2" }];
        agents = new WatchedBuildAgents(() => undefined, { questions });
        handler = handlerWith({
          buildAgents: agents,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId();
        await endPush(pendingId);

        const restarted = handlerWith({
          buildAgents: agents,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const listed = await restarted.handle({ id: nextId++, type: "build-progress-list" });

        expect(listed).toMatchObject({
          ok: true,
          value: [
            {
              pendingId,
              outcome: "needs-you",
              progress: expect.objectContaining({ chip: "Needs you", questions }),
            },
          ],
        });
      });

      it("stops a build whose worktree is already cut: removes the worktree and its branch too", async () => {
        const added: WorktreeAddOptions[] = [];
        const source = await createTmpRepo({ commit: true });
        onTestFinished(() => source.cleanup());
        const git = new GitWorktree();
        let releaseCut: () => void = () => undefined;
        const cutGate = new Promise<void>((resolve) => {
          releaseCut = resolve;
        });
        handler = handlerWith({
          buildAgents: agents,
          gitState: gitAt(source.path),
          run: { ...runEnvironment(new NodeFileSystem()), usage },
          worktree: {
            add: async (options) => {
              await git.add(options);
              added.push(options);
              await cutGate;
            },
            remove: (options) => git.remove(options),
            isDirty: (path) => git.isDirty(path),
            hasUnpushed: (repo, branch, base) => git.hasUnpushed(repo, branch, base),
            deleteBranch: (repo, branch) => git.deleteBranch(repo, branch),
            branchTip: (repo, branch) => git.branchTip(repo, branch),
            deleteRemoteBranch: (repo, branch, tip) => git.deleteRemoteBranch(repo, branch, tip),
            checkoutAt: (path) => git.checkoutAt(path),
            switchBranch: (path, branch) => git.switchBranch(path, branch),
          },
        });
        const saved = flows.save(
          inFolder(twoAgents(), { repo: source.path, base: "main" }),
          "flow-1",
        );
        const answered = await handler.handle({
          id: nextId++,
          type: "build-version",
          payload: { ...saved, name: "cut-then-stop" },
        });
        expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
        const { pendingId } = (answered as { value: { pendingId: string } }).value;
        await vi.waitFor(() => {
          expect(added).toHaveLength(1);
        });
        const [cut] = added;
        if (cut === undefined) throw new Error("no worktree was cut");
        const cutPath = await realpath(cut.path);
        expect(await worktreePaths(cut.repo)).toContain(cutPath);

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        releaseCut();

        expect(await stopping).toMatchObject({ ok: true });
        const ended = await endPush(pendingId);
        expect(ended.progress).toMatchObject({ outcomeLabel: "Stopped" });
        expect(await worktreePaths(cut.repo)).not.toContain(cutPath);
        expect((await branches(cut.repo)).split("\n")).not.toContain(cut.branch);
      });

      it("records no build when its worktree is cut only after a stop, and removes that worktree and branch", async () => {
        const source = await createTmpRepo({ commit: true });
        onTestFinished(() => source.cleanup());
        const git = new GitWorktree();
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const asked: WorktreeAddOptions[] = [];
        const settled: WorktreeAddOptions[] = [];
        handler = handlerWith({
          buildAgents: agents,
          gitState: gitAt(source.path),
          run: { ...runEnvironment(new NodeFileSystem()), usage },
          worktree: {
            add: async (options) => {
              asked.push(options);
              await gate;
              await git.add(options);
              settled.push(options);
            },
            remove: (options) => git.remove(options),
            isDirty: (path) => git.isDirty(path),
            hasUnpushed: (repo, branch, base) => git.hasUnpushed(repo, branch, base),
            deleteBranch: (repo, branch) => git.deleteBranch(repo, branch),
            branchTip: (repo, branch) => git.branchTip(repo, branch),
            deleteRemoteBranch: (repo, branch, tip) => git.deleteRemoteBranch(repo, branch, tip),
            checkoutAt: (path) => git.checkoutAt(path),
            switchBranch: (path, branch) => git.switchBranch(path, branch),
          },
        });
        const saved = flows.save(
          inFolder(twoAgents(), { repo: source.path, base: "main" }),
          "flow-1",
        );
        const answered = await handler.handle({
          id: nextId++,
          type: "build-version",
          payload: { ...saved, name: "stop-then-cut" },
        });
        expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
        const { pendingId } = (answered as { value: { pendingId: string } }).value;
        await vi.waitFor(() => {
          expect(asked).toHaveLength(1);
        });
        const [cut] = asked;
        if (cut === undefined) throw new Error("no worktree was asked for");

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        release();
        expect(await stopping).toMatchObject({ ok: true });
        await vi.waitFor(() => {
          expect(settled).toHaveLength(1);
        });

        await vi.waitFor(async () => {
          expect((await branches(cut.repo)).split("\n")).not.toContain(cut.branch);
        });
        expect(runs.listBuilds()).toEqual([]);
        expect(
          pushes.findLast(
            (push): push is ProgressPush =>
              push.push === "build-progress" && push.pendingId === pendingId,
          )?.progress.outcomeLabel,
        ).toBe("Stopped");
        expect(await worktreePaths(cut.repo)).toHaveLength(1);
        expect(await new NodeFileSystem().exists(cut.path)).toBe(false);
      });

      it("opens no build session when Stop lands during the worktree cut, and removes the workspace and worktree", async () => {
        const source = await createTmpRepo({ commit: true });
        onTestFinished(() => source.cleanup());
        const git = new GitWorktree();
        let releaseAdd: () => void = () => undefined;
        const addGate = new Promise<void>((resolve) => {
          releaseAdd = resolve;
        });
        const asked: WorktreeAddOptions[] = [];
        handler = handlerWith({
          buildAgents: agents,
          gitState: gitAt(source.path),
          run: { ...runEnvironment(new NodeFileSystem()), usage },
          worktree: {
            add: async (options) => {
              asked.push(options);
              await addGate;
              await git.add(options);
            },
            remove: (options) => git.remove(options),
            isDirty: (path) => git.isDirty(path),
            hasUnpushed: (repo, branch, base) => git.hasUnpushed(repo, branch, base),
            deleteBranch: (repo, branch) => git.deleteBranch(repo, branch),
            branchTip: (repo, branch) => git.branchTip(repo, branch),
            deleteRemoteBranch: (repo, branch, tip) => git.deleteRemoteBranch(repo, branch, tip),
            checkoutAt: (path) => git.checkoutAt(path),
            switchBranch: (path, branch) => git.switchBranch(path, branch),
          },
        });
        const saved = flows.save(
          inFolder(twoAgents(), { repo: source.path, base: "main" }),
          "flow-1",
        );
        const answered = await handler.handle({
          id: nextId++,
          type: "build-version",
          payload: { ...saved, name: "cut-while-stopping" },
        });
        expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
        const { pendingId } = (answered as { value: { pendingId: string } }).value;
        await vi.waitFor(() => {
          expect(asked).toHaveLength(1);
        });
        const [cut] = asked;
        if (cut === undefined) throw new Error("no worktree was asked for");

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        releaseAdd();

        expect(await stopping).toMatchObject({ ok: true });
        const ended = await endPush(pendingId);
        expect(ended.progress).toMatchObject({ outcomeLabel: "Stopped" });
        expect(
          progress.listLatestEndedPendingBuildsByName().find((pending) => pending.id === pendingId)
            ?.outcome,
        ).toBe("stopped");
        expect(agents.fake.opened).toEqual([]);
        expect(sessionEventName(pendingId)).toBeUndefined();
        expect(runs.listBuilds()).toEqual([]);
        expect(await worktreePaths(cut.repo)).toHaveLength(1);
        expect((await branches(cut.repo)).split("\n")).not.toContain(cut.branch);
        expect(await new NodeFileSystem().exists(dirname(cut.path))).toBe(false);
      });

      it("keeps a build recorded before a stop: its workspace stays and it ends built", async () => {
        let releaseClose: () => void = () => undefined;
        const closeGate = new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
        const closing: string[] = [];
        handler = handlerWith({
          buildAgents: {
            open: agents.open,
            turn: agents.turn,
            alive: agents.alive,
            close: async (sessionName) => {
              closing.push(sessionName);
              if (closing.length === 1) await closeGate;
              return agents.close(sessionName);
            },
          },
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("recorded-then-stopped");
        await vi.waitFor(() => {
          expect(closing).toHaveLength(1);
        });
        const [recorded] = runs.listBuilds();
        if (recorded === undefined) throw new Error("the build was not recorded before the stop");

        const stopped = await handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        releaseClose();

        expect(stopped).toMatchObject({ ok: true });
        await vi.waitFor(() => {
          expect(progress.listPendingBuilds()).toEqual([]);
        });
        expect(runs.listBuilds().map((build) => build.id)).toEqual([recorded.id]);
        expect(await new NodeFileSystem().exists(workspaceDir(home, recorded.id))).toBe(true);
        expect(progress.pendingBuild(pendingId)?.outcome).toBe("built");
        expect(progress.listLatestEndedPendingBuildsByName()).toEqual([]);
        const ended = await endPush(pendingId);
        expect(ended.progress.outcomeLabel).not.toBe("Stopped");
      });

      const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

      it("stops a build while its session opens: sends no turn after the stop and closes the session", async () => {
        let releaseOpen: () => void = () => undefined;
        const openGate = new Promise<void>((resolve) => {
          releaseOpen = resolve;
        });
        const opening: string[] = [];
        handler = handlerWith({
          buildAgents: {
            open: async (spec) => {
              opening.push(spec.sessionName);
              await openGate;
              return agents.open(spec);
            },
            turn: agents.turn,
            alive: agents.alive,
            close: agents.close,
          },
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("stop-while-opening");
        await vi.waitFor(() => {
          expect(opening).toHaveLength(1);
        });

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        releaseOpen();

        expect(await stopping).toMatchObject({ ok: true });
        const ended = await endPush(pendingId);
        expect(ended.progress).toMatchObject({ outcomeLabel: "Stopped" });
        await settle();
        expect(agents.turnsStarted).toBe(0);
        expect(agents.fake.closed).toEqual(opening);
        expect(await agents.alive(opening[0] ?? "")).toBe(false);
      });

      it("ends a stopped build stopped and pushes Stopped even when its cleanup throws", async () => {
        agents.holdTurns();
        let closes = 0;
        handler = handlerWith({
          buildAgents: {
            open: agents.open,
            turn: agents.turn,
            alive: agents.alive,
            close: async (sessionName) => {
              closes += 1;
              if (closes === 1) throw new Error("close failed");
              return agents.close(sessionName);
            },
          },
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("cleanup-throws");
        await vi.waitFor(() => {
          expect(agents.turnsStarted).toBe(1);
        });
        const [opened] = agents.fake.opened;
        if (opened === undefined) throw new Error("the build session never opened");

        const stopped = await handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });

        expect(stopped).toMatchObject({ ok: false, error: "close failed" });
        const ended = await endPush(pendingId);
        expect(ended.progress).toMatchObject({ outcomeLabel: "Stopped" });
        expect(progress.listPendingBuilds()).toEqual([]);
        expect(
          progress.listLatestEndedPendingBuildsByName().find((pending) => pending.id === pendingId)
            ?.outcome,
        ).toBe("stopped");
        expect(await new NodeFileSystem().exists(opened.workspaceDir)).toBe(false);
      });

      it("pushes Built · v1 with the build id when the session of a recorded build fails to close", async () => {
        handler = handlerWith({
          buildAgents: {
            open: agents.open,
            turn: agents.turn,
            alive: agents.alive,
            close: () => Promise.reject(new Error("close failed")),
          },
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("close-throws");

        const ended = await endPush(pendingId);

        const [built] = runs.listBuilds();
        if (built === undefined) throw new Error("the build was not recorded");
        expect(ended.progress.chip).toBe("Built · v1");
        expect(ended.buildId).toBe(built.id);
        expect(progress.pendingBuild(pendingId)?.outcome).toBe("built");
        expect(progress.listLatestEndedPendingBuildsByName()).toEqual([]);
      });

      it("pushes Failed and leaves no open build when the build session fails to open", async () => {
        handler = handlerWith({
          buildAgents: {
            open: () => Promise.reject(new Error("open failed")),
            turn: agents.turn,
            alive: agents.alive,
            close: agents.close,
          },
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("open-throws");

        const ended = await endPush(pendingId);

        expect(ended.progress).toMatchObject({ chip: "Failed", outcomeLabel: "Failed" });
        expect(progress.listPendingBuilds()).toEqual([]);
        expect(
          progress.listLatestEndedPendingBuildsByName().find((pending) => pending.id === pendingId)
            ?.outcome,
        ).toBe("failed");
        expect(runs.listBuilds()).toEqual([]);
      });

      it("appends no build events after a stop", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const asked: string[] = [];
        const writes = new NodeFileSystem();
        const fs: FileSystem = Object.assign(Object.create(writes) as NodeFileSystem, {
          writeFile: async (path: string, content: string) => {
            if (path.startsWith(join(home, "workspaces"))) {
              asked.push(path);
              await gate;
            }
            await writes.writeFile(path, content);
          },
        });
        handler = handlerWith({
          buildAgents: agents,
          fs,
          run: { ...runEnvironment(new NodeFileSystem()), usage },
        });
        const pendingId = await startedPendingId("no-events-after-stop");
        await vi.waitFor(() => {
          expect(asked).toHaveLength(1);
        });
        const eventsAtStop = progress.buildEvents(pendingId);

        const stopping = handler.handle({
          id: nextId++,
          type: "build-stop",
          payload: { pendingId },
        });
        release();
        expect(await stopping).toMatchObject({ ok: true });
        await endPush(pendingId);
        await settle();

        expect(progress.buildEvents(pendingId)).toEqual(eventsAtStop);
      });

      describe("delete-pending-build", () => {
        const deletePendingBuild = async (id: string) => {
          const response = await handler.handle({
            id: nextId++,
            type: "delete-pending-build",
            payload: { id },
          });
          expect(response).toMatchObject({ ok: true });
        };

        const progressIds = async () => {
          const listed = await handler.handle({ id: nextId++, type: "build-progress-list" });
          return (listed as { value: { pendingId: string }[] }).value.map(
            (entry) => entry.pendingId,
          );
        };

        const heldBuild = async () => {
          agents.holdTurns();
          const pendingId = await startedPendingId();
          await vi.waitFor(() => {
            expect(agents.turnsStarted).toBe(1);
          });
          const [opened] = agents.fake.opened;
          if (opened === undefined) throw new Error("the build session never opened");
          return { pendingId, opened };
        };

        it("stops a building row's build first, then removes the row and leaves no session or workspace folder", async () => {
          const { pendingId, opened } = await heldBuild();

          await deletePendingBuild(pendingId);

          expect(agents.fake.closed).toEqual([opened.sessionName]);
          expect(progress.pendingBuild(pendingId)).toBeNull();
          expect(await progressIds()).not.toContain(pendingId);
          expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual(
            [],
          );
          expect(await new NodeFileSystem().exists(dirname(opened.settingsPath))).toBe(false);
          expect(await new NodeFileSystem().exists(opened.workspaceDir)).toBe(false);
        });

        it("removes the build-sessions folder a building row's stop left behind", async () => {
          class KeepsFirstSessionFolder extends NodeFileSystem {
            private kept = false;

            override async removeTree(path: string, keep?: { keep?: string[] }): Promise<void> {
              if (!this.kept && path.startsWith(join(home, "build-sessions"))) {
                this.kept = true;
                return;
              }
              return super.removeTree(path, keep);
            }
          }
          const fs = new KeepsFirstSessionFolder();
          handler = handlerWith({
            buildAgents: agents,
            fs,
            run: { ...runEnvironment(fs), usage },
          });
          const { pendingId, opened } = await heldBuild();

          await deletePendingBuild(pendingId);

          expect(await progressIds()).not.toContain(pendingId);
          expect(await new NodeFileSystem().exists(dirname(opened.settingsPath))).toBe(false);
        });

        it.each(["needs-you", "failed", "stopped"] as const)(
          "removes a row that ended %s, stopping nothing",
          async (outcome) => {
            const start = progress.startPendingBuild({
              flowId: "flow-1",
              version: 1,
              name: `ended-${outcome}`,
              origin: {
                source: { flowId: "flow-1", version: 1 },
                blueprint: { name: "Untitled", version: 1 },
              },
              startedAt: 1_000,
            });
            if (start.kind !== "started") throw new Error("the ended build did not start");
            progress.endPendingBuild(start.pendingId, { outcome, endedAt: 2_000 });
            expect(await progressIds()).toContain(start.pendingId);

            await deletePendingBuild(start.pendingId);

            expect(await progressIds()).not.toContain(start.pendingId);
            expect(progress.listLatestEndedPendingBuildsByName()).toEqual([]);
            expect(progress.pendingBuild(start.pendingId)).toBeNull();
            expect(agents.fake.closed).toEqual([]);
          },
        );

        it("refuses an unknown pending build, naming it, and removes nothing", async () => {
          const kept = progress.startPendingBuild({
            flowId: "flow-1",
            version: 1,
            name: "kept",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: { name: "Untitled", version: 1 },
            },
            startedAt: 1_000,
          });
          if (kept.kind !== "started") throw new Error("the kept build did not start");
          progress.endPendingBuild(kept.pendingId, { outcome: "failed", endedAt: 2_000 });

          const response = await handler.handle({
            id: 9,
            type: "delete-pending-build",
            payload: { id: ".." },
          });

          expect(response).toEqual({ id: 9, ok: false, error: "No pending build .." });
          expect(await progressIds()).toContain(kept.pendingId);
        });

        describe("an ended row whose build left its worktree", () => {
          const keptPath = (name: string) => `/fd-home/workspaces/b-${name}/sessions/main/app`;
          const sessionFolder = (name: string) => `/fd-home/build-sessions/fd-build-${name}`;

          const endedRow = (name: string, { session = true } = {}) => {
            const start = progress.startPendingBuild({
              flowId: "flow-1",
              version: 1,
              name,
              origin: {
                source: { flowId: "flow-1", version: 1 },
                blueprint: { name: "Untitled", version: 1 },
              },
              startedAt: 1_000,
            });
            if (start.kind !== "started") throw new Error("the ended build did not start");
            if (session) {
              progress.appendBuildEvent(start.pendingId, {
                type: "worktree",
                status: "done",
                repo: "/repos/app",
                base: "main",
                branch: `flowdeck/${name}`,
                branchCreated: true,
                path: keptPath(name),
              });
              progress.appendBuildEvent(start.pendingId, {
                type: "session",
                name: `fd-build-${name}`,
                claudeSessionId: `claude-${name}`,
                buildId: `b-${name}`,
                repo: "/repos/app",
                base: "main",
                branch: `flowdeck/${name}`,
                branchCreated: true,
              });
            }
            progress.endPendingBuild(start.pendingId, { outcome: "failed", endedAt: 2_000 });
            return start.pendingId;
          };

          const leftOnDisk = (...names: string[]) =>
            new FakeFileSystem(
              Object.fromEntries(
                names.flatMap((name) => [
                  [`${keptPath(name)}/work.txt`, "kept\n"],
                  [`${sessionFolder(name)}/settings.json`, "{}"],
                ]),
              ),
            );

          const preview = (id: string) =>
            handler.handle({ id: nextId++, type: "delete-pending-preview", payload: { id } });

          it("previews the uncommitted or unpushed work deleting it would lose", async () => {
            handler = handlerWith({
              home: "/fd-home",
              fs: leftOnDisk("dirty", "unpushed"),
              worktree: new FakeWorktree({
                dirty: [keptPath("dirty")],
                unpushed: ["flowdeck/unpushed", "flowdeck/torn-down"],
              }),
            });
            const dirty = endedRow("dirty");
            const unpushed = endedRow("unpushed");
            const tornDown = endedRow("torn-down");
            const sessionless = endedRow("sessionless", { session: false });

            expect(await preview(dirty)).toMatchObject({
              ok: true,
              value: { dirtyWorktree: true, unpushedBranch: false },
            });
            expect(await preview(unpushed)).toMatchObject({
              ok: true,
              value: { dirtyWorktree: false, unpushedBranch: true },
            });
            expect(await preview(tornDown)).toMatchObject({
              ok: true,
              value: { dirtyWorktree: false, unpushedBranch: false },
            });
            expect(await preview(sessionless)).toMatchObject({
              ok: true,
              value: { dirtyWorktree: false, unpushedBranch: false },
            });
            expect(progress.pendingBuild(dirty)).not.toBeNull();
          });

          it("removes the kept worktree with its work, the workspace and the session folder", async () => {
            const fs = leftOnDisk("kept");
            const worktree = new FakeWorktree({
              dirty: [keptPath("kept")],
              unpushed: ["flowdeck/kept"],
            });
            handler = handlerWith({ home: "/fd-home", fs, worktree });
            const id = endedRow("kept");

            await deletePendingBuild(id);

            expect(worktree.removed).toEqual([
              expect.objectContaining({ path: keptPath("kept"), force: true }),
            ]);
            expect(await fs.exists("/fd-home/workspaces/b-kept")).toBe(false);
            expect(await fs.exists(sessionFolder("kept"))).toBe(false);
            expect(progress.pendingBuild(id)).toBeNull();
            expect(progress.buildEvents(id)).toEqual([]);
          });

          it("touches no folder for a row whose build never opened a session", async () => {
            const fs = new FakeFileSystem();
            handler = handlerWith({ home: "/fd-home", fs, worktree: new FakeWorktree() });
            const id = endedRow("sessionless", { session: false });

            await deletePendingBuild(id);

            expect(fs.calls.filter((call) => call.method === "removeTree")).toEqual([]);
            expect(progress.pendingBuild(id)).toBeNull();
          });
        });
      });

      describe("build-rebuild", () => {
        const question = { nodeId: "write", text: "Who writes notes.md?", otherNodeId: "check" };
        const questions = [question];
        const firstAnswer = { ...question, answer: "write writes notes.md; check reads it." };
        const secondAnswer = {
          nodeId: "check",
          text: "Should check fail on an empty notes.md?",
          answer: "Yes, an empty notes.md fails the check.",
        };

        const asking = () => {
          agents = new WatchedBuildAgents(() => undefined, { questions });
          handler = handlerWith({
            buildAgents: agents,
            run: { ...runEnvironment(new NodeFileSystem()), usage },
          });
        };

        const rebuild = (payload: unknown) =>
          handler.handle({ id: nextId++, type: "build-rebuild" as never, payload });

        const rebuiltPendingId = async (pendingId: string, answers: unknown[]) => {
          const answered = await rebuild({ pendingId, answers });
          expect(answered).toMatchObject({
            ok: true,
            value: { kind: "started", pendingId: expect.any(String) },
          });
          return (answered as { value: { pendingId: string } }).value.pendingId;
        };

        const stepThreeTurnOf = (sessionIndex: number) => {
          const sessionName = agents.fake.opened[sessionIndex]?.sessionName;
          return agents.fake.turns.find((turn) => turn.sessionName === sessionName)?.text ?? "";
        };

        const firstRequest = () => ({ repo: repo.path, base: "main", buildModel: "haiku" });

        const askedBuild = async () => {
          const answered = await handler.handle({
            id: nextId++,
            type: "build-version",
            payload: {
              flowId: "flow-1",
              version: 1,
              name: "fix-login",
              ...firstRequest(),
            },
          });
          expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
          const { pendingId } = (answered as { value: { pendingId: string } }).value;
          expect((await endPush(pendingId)).progress.chip).toBe("Needs you");
          return pendingId;
        };

        const refusal = (response: unknown) => {
          const answered = response as
            { ok: true; value?: { kind?: string } } | { ok: false; error?: unknown } | undefined;
          if (answered === undefined) return false;
          return answered.ok
            ? answered.value?.kind === "error"
            : typeof answered.error === "string";
        };

        it("starts a new build of the same blueprint, version and name, with the old inputs and the answers so far, and leaves the old build as it was", async () => {
          asking();
          const asked = await askedBuild();
          const askedRow = progress
            .listLatestEndedPendingBuildsByName()
            .find((row) => row.id === asked);

          const first = await rebuiltPendingId(asked, [firstAnswer]);
          await endPush(first);

          expect(first).not.toBe(asked);
          expect(progress.pendingBuild(asked)).toEqual(askedRow);
          expect(progress.pendingBuild(first)).toMatchObject({
            flowId: "flow-1",
            version: 1,
            name: "fix-login",
            outcome: "needs-you",
            origin: { request: { ...firstRequest(), answers: [firstAnswer] } },
          });
          expect(agents.fake.opened.map((spec) => spec.model)).toEqual(["haiku", "haiku"]);
          expect(stepThreeTurnOf(0)).not.toContain(firstAnswer.answer);
          expect(stepThreeTurnOf(1)).toContain(firstAnswer.text);
          expect(stepThreeTurnOf(1)).toContain(firstAnswer.answer);

          const second = await rebuiltPendingId(first, [secondAnswer]);
          await endPush(second);

          expect(progress.pendingBuild(second)).toMatchObject({
            name: "fix-login",
            origin: {
              request: { ...firstRequest(), answers: [firstAnswer, secondAnswer] },
            },
          });
          expect(stepThreeTurnOf(2)).toContain(firstAnswer.answer);
          expect(stepThreeTurnOf(2)).toContain(secondAnswer.answer);
        });

        it("starts the rebuild from the blueprint version the asked build names, under its snapshot's name, and gives it the same snapshot", async () => {
          asking();
          const asked = await askedBuild();
          const askedSnapshot = progress.buildSnapshot({ pendingId: asked });
          expect(askedSnapshot).not.toBeNull();
          flows.rename("flow-1", "Renamed since");
          const saved = flows.load({ flowId: "flow-1", version: 1 });
          if (saved === null) throw new Error("version 1 is not saved");
          flows.save(
            { ...saved.flow, nodes: saved.flow.nodes.filter((node) => node.id !== "check") },
            "flow-1",
          );
          const loaded = vi.spyOn(flows, "load");

          const first = await rebuiltPendingId(asked, [firstAnswer]);
          await endPush(first);

          expect(loaded).toHaveBeenCalledWith({ flowId: "flow-1", version: 1 });
          expect(progress.buildSnapshot({ pendingId: first })).toEqual({
            ...askedSnapshot,
            pendingId: first,
            buildId: null,
          });
          expect(progress.pendingBuild(first)).toMatchObject({
            flowId: "flow-1",
            version: 1,
            name: "fix-login",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: {
                name: askedSnapshot?.blueprintName,
                version: askedSnapshot?.version,
              },
              request: { ...firstRequest(), answers: [firstAnswer] },
            },
          });
          expect(stepThreeTurnOf(1)).toContain(firstAnswer.answer);
        });

        it("rebuilds from the flow the asked build froze, not from the library's later save", async () => {
          asking();
          const library = flows.save(nodeLibrary("Planner"), { name: "Android" });
          const host = atRepo(
            onWorkspaceMainFlow(
              [agent("write"), agent("check"), libraryUse(library.flowId)],
              [thenWire("write", "check"), thenWire("check", "use")],
            ),
          );
          const { version } = flows.save(host, "flow-1");
          const answered = await handler.handle({
            id: nextId++,
            type: "build-version",
            payload: {
              flowId: "flow-1",
              version,
              name: "fix-login",
              ...firstRequest(),
            },
          });
          expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
          const asked = (answered as { value: { pendingId: string } }).value.pendingId;
          expect((await endPush(asked)).progress.chip).toBe("Needs you");
          flows.save(nodeLibrary("Reviewer"), library.flowId);

          const first = await rebuiltPendingId(asked, [firstAnswer]);
          await endPush(first);

          expect(
            labelOf(progress.buildSnapshot({ pendingId: asked })?.flow, "android-app-plan"),
          ).toBe("Planner");
          expect(
            labelOf(progress.buildSnapshot({ pendingId: first })?.flow, "android-app-plan"),
          ).toBe("Planner");
        });

        it.each([
          { blueprints: "has no such version", load: () => null },
          { blueprints: "cannot be read", load: unreadable },
        ])(
          "refuses the rebuild and starts nothing when the blueprint store $blueprints",
          async ({ load }) => {
            asking();
            const asked = await askedBuild();
            vi.spyOn(flows, "load").mockImplementation(load);

            const refused = await rebuild({ pendingId: asked, answers: [firstAnswer] });

            expect(refusal(refused)).toBe(true);
            await settle();
            expect(progress.listPendingBuilds()).toEqual([]);
            expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual([
              asked,
            ]);
            expect(agents.fake.opened).toHaveLength(1);
          },
        );

        it("keeps a built build's list entry and a needs-you rebuild working after its blueprint is deleted", async () => {
          const ended = await endPush(await startedPendingId("kept"));
          const { buildId } = ended;
          if (buildId === undefined) throw new Error("the build did not end built");
          asking();
          const asked = await askedBuild();

          expect(
            await handler.handle({
              id: nextId++,
              type: "delete-flow",
              payload: { flowId: "flow-1" },
            }),
          ).toMatchObject({ ok: true });

          const listed = await handler.handle({ id: nextId++, type: "list-builds" });
          expect((listed as { value: unknown[] }).value).toContainEqual(
            expect.objectContaining({ id: buildId, name: "kept" }),
          );
          const rebuilt = await rebuiltPendingId(asked, [firstAnswer]);
          await endPush(rebuilt);
          expect(progress.pendingBuild(rebuilt)).toMatchObject({ flowId: "flow-1", version: 1 });
        });

        it("refuses a needs-you build that has no snapshot, naming it, and starts nothing", async () => {
          await handler.handle({ id: nextId++, type: "store-status" });
          const start = progress.startPendingBuild({
            flowId: "flow-1",
            version: 1,
            name: "no-snapshot",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: { name: "Untitled", version: 1 },
              request: { ...firstRequest() },
            },
            startedAt: 1_000,
          });
          if (start.kind !== "started") throw new Error("the old build did not start");
          progress.endPendingBuild(start.pendingId, {
            outcome: "needs-you",
            endedAt: 2_000,
            report: { version: 1, questions },
          });

          const refused = await rebuild({ pendingId: start.pendingId, answers: [firstAnswer] });

          expect(refusal(refused)).toBe(true);
          expect(refused).toMatchObject({ error: expect.stringContaining("no-snapshot") });
          await settle();

          expect(progress.listPendingBuilds()).toEqual([]);
          expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual([
            start.pendingId,
          ]);
          expect(agents.fake.opened).toEqual([]);
        });

        it("refuses a needs-you build whose snapshot predates declared variables, naming it, and starts nothing", async () => {
          asking();
          const asked = await askedBuild();
          const current = progress.buildSnapshot({ pendingId: asked })?.flow;
          if (current === undefined) throw new Error("the asked build kept no snapshot flow");
          const oldSettings = { ...current.settings };
          delete oldSettings.variables;
          const start = progress.startPendingBuild({
            flowId: "flow-1",
            version: 1,
            name: "old-snapshot",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: { name: "Untitled", version: 1 },
              request: { ...firstRequest() },
            },
            startedAt: 3_000,
            snapshot: {
              blueprintName: "Untitled",
              version: 1,
              svg: "<svg/>",
              flow: { ...current, settings: oldSettings },
            },
          });
          if (start.kind !== "started") throw new Error("the old build did not start");
          progress.endPendingBuild(start.pendingId, {
            outcome: "needs-you",
            endedAt: 4_000,
            report: { version: 1, questions },
          });
          const opened = agents.fake.opened.length;

          const refused = await rebuild({ pendingId: start.pendingId, answers: [firstAnswer] });

          expect(refused).toMatchObject({
            ok: false,
            error: expect.stringContaining(
              "Build old-snapshot was started before this version; build the blueprint again",
            ),
          });
          await settle();

          expect(progress.listPendingBuilds()).toEqual([]);
          expect(agents.fake.opened).toHaveLength(opened);
        });

        it("refuses an unknown build, an empty answer, and no answers, starting nothing", async () => {
          asking();
          const asked = await askedBuild();
          const opened = agents.fake.opened.length;

          for (const payload of [
            { pendingId: "missing", answers: [firstAnswer] },
            { pendingId: asked, answers: [{ ...firstAnswer, answer: "   " }] },
            { pendingId: asked, answers: [] },
          ]) {
            expect(refusal(await rebuild(payload)), JSON.stringify(payload)).toBe(true);
          }
          await settle();

          expect(progress.listPendingBuilds()).toEqual([]);
          expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual([
            asked,
          ]);
          expect(agents.fake.opened).toHaveLength(opened);
        });

        it("refuses a build that ended built, starting nothing", async () => {
          const built = await startedPendingId("built-already");
          expect((await endPush(built)).progress.chip).toBe("Built · v1");
          const opened = agents.fake.opened.length;

          expect(refusal(await rebuild({ pendingId: built, answers: [firstAnswer] }))).toBe(true);
          await settle();

          expect(progress.listPendingBuilds()).toEqual([]);
          expect(progress.pendingBuild(built)?.outcome).toBe("built");
          expect(progress.listLatestEndedPendingBuildsByName()).toEqual([]);
          expect(agents.fake.opened).toHaveLength(opened);
        });

        it("refuses a build still going, starting nothing", async () => {
          agents.holdTurns();
          const going = await startedPendingId("still-going");
          try {
            await vi.waitFor(() => {
              expect(agents.turnsStarted).toBe(1);
            });

            expect(refusal(await rebuild({ pendingId: going, answers: [firstAnswer] }))).toBe(true);
            await settle();

            expect(progress.listPendingBuilds().map((open) => open.id)).toEqual([going]);
            expect(agents.fake.opened).toHaveLength(1);
          } finally {
            await handler.handle({
              id: nextId++,
              type: "build-stop",
              payload: { pendingId: going },
            });
          }
        });

        it("refuses a build that asked before builds kept their inputs, starting nothing", async () => {
          const start = progress.startPendingBuild({
            flowId: "flow-1",
            version: 1,
            name: "asked-before",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: { name: "Untitled", version: 1 },
            },
            startedAt: 1_000,
          });
          if (start.kind !== "started") throw new Error("the old build did not start");
          progress.endPendingBuild(start.pendingId, {
            outcome: "needs-you",
            endedAt: 2_000,
            report: { version: 1, questions },
          });

          expect(
            refusal(await rebuild({ pendingId: start.pendingId, answers: [firstAnswer] })),
          ).toBe(true);
          await settle();

          expect(progress.listPendingBuilds()).toEqual([]);
          expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual([
            start.pendingId,
          ]);
          expect(agents.fake.opened).toEqual([]);
        });

        it.each(["failed", "stopped"] as const)(
          "refuses a build that ended %s although it kept its inputs and its questions, starting nothing",
          async (outcome) => {
            const start = progress.startPendingBuild({
              flowId: "flow-1",
              version: 1,
              name: `ended-${outcome}`,
              origin: {
                source: { flowId: "flow-1", version: 1 },
                blueprint: { name: "Untitled", version: 1 },
                request: { ...firstRequest() },
              },
              startedAt: 1_000,
            });
            if (start.kind !== "started") throw new Error("the ended build did not start");
            progress.endPendingBuild(start.pendingId, {
              outcome,
              endedAt: 2_000,
              report: {
                version: 1,
                questions: [{ nodeId: firstAnswer.nodeId, text: firstAnswer.text }],
                merges: [],
                keptApart: [],
                mixedJobs: [],
                pieces: [],
                needs: [],
                shared: [],
              },
            });

            const refused = await rebuild({ pendingId: start.pendingId, answers: [firstAnswer] });

            expect(refusal(refused)).toBe(true);
            expect(refused).toMatchObject({
              error: expect.stringContaining("did not end needing answers"),
            });
            await settle();

            expect(progress.listPendingBuilds()).toEqual([]);
            expect(progress.listLatestEndedPendingBuildsByName().map((ended) => ended.id)).toEqual([
              start.pendingId,
            ]);
            expect(agents.fake.opened).toEqual([]);
          },
        );

        it("keeps the request's branch in its origin and builds the rebuild on it", async () => {
          asking();
          const branch = { mode: "new", name: "flowdeck/notes", base: "main" };
          const answered = await handler.handle({
            id: nextId++,
            type: "build-version",
            payload: {
              flowId: "flow-1",
              version: 1,
              name: "fix-login",
              ...firstRequest(),
              branch,
            },
          });
          const { pendingId: asked } = (answered as { value: { pendingId: string } }).value;
          expect((await endPush(asked)).progress.chip).toBe("Needs you");
          expect(progress.pendingBuild(asked)?.origin).toMatchObject({
            request: { ...firstRequest(), branch },
          });

          const rebuilt = await rebuiltPendingId(asked, [firstAnswer]);
          await endPush(rebuilt);

          expect(progress.pendingBuild(rebuilt)?.origin).toMatchObject({
            request: { ...firstRequest(), branch, answers: [firstAnswer] },
          });
          expect(
            progress.buildEvents(rebuilt).find((event) => event.type === "session"),
          ).toMatchObject({ branch: "flowdeck/notes", branchCreated: true });
        });

        it("keeps a build-version request's inputs in its origin, and takes no answers from it", async () => {
          const answered = await handler.handle({
            id: nextId++,
            type: "build-version",
            payload: {
              flowId: "flow-1",
              version: 1,
              name: "no-answers",
              ...firstRequest(),
              answers: [firstAnswer],
            },
          });
          expect(answered).toMatchObject({ ok: true, value: { kind: "started" } });
          const { pendingId } = (answered as { value: { pendingId: string } }).value;
          await endPush(pendingId);

          const ended = progress.pendingBuild(pendingId);
          const request = (ended?.origin as { request?: unknown } | undefined)?.request;
          expect(request).toEqual({ ...firstRequest() });
          expect(stepThreeTurnOf(0)).not.toContain(firstAnswer.answer);
        });
      });
    });

    describe("delete-build", () => {
      const deleteBuild = async (buildId: string) => {
        const response = await handler.handle({
          id: nextId++,
          type: "delete-build",
          payload: { buildId },
        });
        expect(response).toMatchObject({ ok: true });
        return (response as { value: unknown }).value;
      };

      it("removes the folder of the build's last build session when it deletes the build", async () => {
        flows.save(twoAgents());
        const buildId = await builtId();
        const pendingId = pushes.findLast(
          (push): push is Extract<EnginePush, { push: "build-progress" }> =>
            push.push === "build-progress" && push.buildId === buildId,
        )?.pendingId;
        if (pendingId === undefined) throw new Error(`no build progress names ${buildId}`);
        const session = progress
          .buildEvents(pendingId)
          .findLast((event) => event.type === "session");
        if (session?.type !== "session") throw new Error(`build ${buildId} has no session`);
        const sessionFolder = join(home, "build-sessions", session.name);
        const otherFolder = join(home, "build-sessions", "fd-build-other");
        await mkdir(sessionFolder, { recursive: true });
        await writeFile(join(sessionFolder, "settings.json"), "{}");
        await mkdir(otherFolder, { recursive: true });

        expect(await deleteBuild(buildId)).toEqual({ ok: true });

        await expect(stat(sessionFolder)).rejects.toThrow();
        expect(await readdir(join(home, "build-sessions"))).toEqual(["fd-build-other"]);
      });

      it("removes the build's Claude project folders and .claude.json entries from the configured Claude config", async () => {
        const workspace = "/fd-home/workspaces/build-claude";
        const projectFolder = "-fd-home-workspaces-build-claude";
        const fs = new FakeFileSystem({
          [`/claude/projects/${projectFolder}/s.jsonl`]: "{}",
          [`/claude/projects/${projectFolder}-app/s.jsonl`]: "{}",
          ["/claude/projects/-work-app/s.jsonl"]: "{}",
          ["/claude/.claude.json"]: JSON.stringify({
            numStartups: 3,
            projects: { [workspace]: {}, [`${workspace}/app`]: {}, "/work/app": {} },
          }),
          [`${workspace}/${flowDataPath}`]: "{}",
          [`${workspace}/${buildIdentityFile}`]: JSON.stringify({
            name: "claude",
            createdAt: 1,
            containers: [],
          }),
        });
        handler = handlerWith({
          home: "/fd-home",
          fs,
          claudeConfig: {
            projectsDir: "/claude/projects",
            claudeJson: "/claude/.claude.json",
          },
        });
        expect(await deleteBuild("build-claude")).toEqual({ ok: true });

        expect(await fs.folders("/claude/projects")).toEqual(["-work-app"]);
        expect(JSON.parse(await fs.readFile("/claude/.claude.json"))).toEqual({
          numStartups: 3,
          projects: { "/work/app": {} },
        });
      });

      it("asks the configured pull requests source before deleting a branch it made, keeping one with an open PR", async () => {
        const worktree = new FakeWorktree();
        const pullRequests = new FakePullRequests({ "flowdeck/pr": "open" });
        handler = handlerWith({
          home: "/fd-home",
          fs: new FakeFileSystem({
            [`/fd-home/workspaces/build-pr/${flowDataPath}`]: "{}",
            [`/fd-home/workspaces/build-pr/${buildIdentityFile}`]: JSON.stringify({
              name: "pr",
              createdAt: 1,
              containers: [
                {
                  container: "main",
                  repo: "/repos/app",
                  base: "main",
                  branch: "flowdeck/pr",
                  branchCreated: true,
                  worktree: "/fd-home/workspaces/build-pr/sessions/main/app",
                },
              ],
            }),
          }),
          worktree,
          pullRequests,
        });

        expect(await deleteBuild("build-pr")).toEqual({
          ok: true,
          kept: [{ kind: "branch", branch: "flowdeck/pr", reason: "open-pr" }],
        });

        expect(pullRequests.calls).toEqual([{ repo: "/repos/app", branch: "flowdeck/pr" }]);
        expect(worktree.deletedRemoteBranches).toEqual([]);
      });

      it("previews whether deleting the build loses work in its worktree", async () => {
        const source = await createTmpRepo({ commit: true });
        try {
          handler = handlerWith({ worktree: new GitWorktree(), gitState: gitAt(source.path) });
          flows.save(inFolder(twoAgents(), { repo: source.path, base: "main" }));
          const buildId = await builtId();
          const preview = () =>
            handler.handle({ id: nextId++, type: "delete-preview", payload: { buildId } });

          expect(await preview()).toMatchObject({
            ok: true,
            value: { dirtyWorktree: false, unpushedBranch: false },
          });
          await writeFile(join(worktreeOf(buildId), "work.txt"), "kept\n");
          expect(await preview()).toMatchObject({
            ok: true,
            value: { dirtyWorktree: true, unpushedBranch: false },
          });
          expect(runs.listBuilds().map((build) => build.id)).toEqual([buildId]);
        } finally {
          await source.cleanup();
        }
      });

      it("deletes the build and removes a worktree that holds work", async () => {
        const source = await createTmpRepo({ commit: true });
        try {
          handler = handlerWith({ worktree: new GitWorktree(), gitState: gitAt(source.path) });
          flows.save(inFolder(twoAgents(), { repo: source.path, base: "main" }));
          const buildId = await builtId();
          const worktree = worktreeOf(buildId);
          await writeFile(join(worktree, "work.txt"), "kept\n");

          expect(await deleteBuild(buildId)).toEqual({ ok: true });
          await expect(stat(worktree)).rejects.toThrow();
          expect(await handler.handle({ id: nextId++, type: "list-builds" })).toMatchObject({
            value: [],
          });
        } finally {
          await source.cleanup();
        }
      });
    });

    describe("a build with a worktree per session container", () => {
      const twoSessions = () =>
        sessionsWorkflow([
          { name: "android", repo: repo.path, branch: "main" },
          { name: "ios", repo: repo.path, branch: "main" },
        ]);

      const containerWorktrees = (buildId: string) => {
        const dir = buildDirOf(buildId);
        return [sessionWorktree(dir, "android"), sessionWorktree(dir, "ios")];
      };

      const answer = async (type: string, payload: unknown) => {
        const response = await handler.handle({
          id: nextId++,
          type: type as Parameters<typeof handler.handle>[0]["type"],
          payload,
        });
        expect(response).toMatchObject({ ok: true });
        return (response as { value: unknown }).value;
      };

      const pendingIdOf = (buildId: string) => {
        const pendingId = pushes.findLast(
          (push): push is Extract<EnginePush, { push: "build-progress" }> =>
            push.push === "build-progress" && push.buildId === buildId,
        )?.pendingId;
        if (pendingId === undefined) throw new Error(`no build progress names ${buildId}`);
        return pendingId;
      };

      it("reports every worktree it had to keep when it deletes the build", async () => {
        const worktree = new FakeWorktree();
        handler = handlerWith({ worktree });
        flows.save(twoSessions());
        const buildId = await builtId();
        const worktrees = containerWorktrees(buildId);
        vi.spyOn(worktree, "remove").mockResolvedValue({ worktree: "kept", branch: "kept" });

        const result = await answer("delete-build", { buildId });

        const reported = JSON.stringify(deleteBuildResultSchema.parse(result));
        for (const path of worktrees) expect(reported).toContain(path);
      });

      describe("a pending build it left", () => {
        const dir = "/fd-home/workspaces/b-two";
        const left = [`${dir}/sessions/android/app`, `${dir}/sessions/ios/app`] as const;

        const endedRow = () => {
          const start = progress.startPendingBuild({
            flowId: "flow-1",
            version: 1,
            name: "two",
            origin: {
              source: { flowId: "flow-1", version: 1 },
              blueprint: { name: "Untitled", version: 1 },
            },
            startedAt: 1_000,
          });
          if (start.kind !== "started") throw new Error("the ended build did not start");
          for (const [container, path] of [
            ["android", left[0]],
            ["ios", left[1]],
          ] as const) {
            progress.appendBuildEvent(start.pendingId, {
              type: "worktree",
              status: "done",
              repo: "/repos/app",
              base: "main",
              branch: `flowdeck/two-${container}`,
              branchCreated: true,
              path,
            });
          }
          progress.appendBuildEvent(start.pendingId, {
            type: "session",
            name: "fd-build-two",
            claudeSessionId: "claude-two",
            buildId: "b-two",
            repo: "",
            base: "",
          });
          progress.endPendingBuild(start.pendingId, { outcome: "failed", endedAt: 2_000 });
          return start.pendingId;
        };

        const leftOnDisk = () =>
          new FakeFileSystem(
            Object.fromEntries(left.map((path) => [`${path}/work.txt`, "kept\n"])),
          );

        it("previews the work any of its worktrees holds", async () => {
          handler = handlerWith({
            home: "/fd-home",
            fs: leftOnDisk(),
            worktree: new FakeWorktree({ dirty: [left[1] ?? ""] }),
          });
          const id = endedRow();

          expect(await answer("delete-pending-preview", { id })).toMatchObject({
            dirtyWorktree: true,
          });
        });

        it("removes every worktree its rows name, and its folder", async () => {
          const fs = leftOnDisk();
          const worktree = new FakeWorktree();
          handler = handlerWith({ home: "/fd-home", fs, worktree });
          const id = endedRow();

          await answer("delete-pending-build", { id });

          expect(worktree.removed).toEqual(
            left.map((path) => expect.objectContaining({ repo: "/repos/app", path, force: true })),
          );
          expect(await fs.exists(dir)).toBe(false);
          expect(progress.pendingBuild(id)).toBeNull();
        });
      });

      describe("read in the container layout", () => {
        const builtWithWork = async (blueprint: Flow) => {
          flows.save(blueprint);
          const buildId = await builtId();
          const dir = buildDirOf(buildId);
          const worktrees = runs.buildWorktrees(buildId).map((row) => row.path);
          for (const path of worktrees) await writeFile(join(path, "work.txt"), "kept\n");
          return { buildId, dir, worktrees };
        };

        const insideAny = (worktrees: string[], dir: string) => (path: string) =>
          worktrees.some((worktree) => join(dir, path).startsWith(`${worktree}/`));

        it("names the session container's worktree as the build's project", async () => {
          const { buildId } = await builtWithWork(twoAgents());

          expect(await answer("build-project", { buildId })).toMatchObject({
            path: worktreeOf(buildId),
            exists: true,
          });
        });

        it("lists the worktree's files by its path under the build", async () => {
          const { buildId, dir } = await builtWithWork(twoAgents());

          expect(
            await answer("build-entries", { buildId, path: relative(dir, worktreeOf(buildId)) }),
          ).toEqual([{ name: "work.txt", kind: "file" }]);
        });

        it("reads the build with its worktree, listing the build without walking into it", async () => {
          const { buildId, dir, worktrees } = await builtWithWork(twoAgents());

          const read = (await answer("assistant-read-build", { id: buildId })) as {
            workspace: { tree: string[] };
            worktree: unknown;
          };

          expect(worktrees).toEqual([worktreeOf(buildId)]);
          expect(read.worktree).toMatchObject({ path: worktreeOf(buildId), exists: true });
          expect(read.workspace.tree).toEqual(
            expect.arrayContaining(["workspace/CLAUDE.md", "sessions/main/CLAUDE.md"]),
          );
          expect(read.workspace.tree.filter(insideAny(worktrees, dir))).toEqual([]);
        });

        it("lists a pending build's whole folder without any of its worktrees", async () => {
          const { buildId, dir, worktrees } = await builtWithWork(twoSessions());

          const tree = (await answer("pending-build-tree", {
            pendingId: pendingIdOf(buildId),
          })) as {
            paths: string[];
          };

          expect(worktrees).toEqual(containerWorktrees(buildId));
          expect(tree.paths).toEqual(
            expect.arrayContaining([
              "workspace/CLAUDE.md",
              "sessions/android/CLAUDE.md",
              "sessions/ios/CLAUDE.md",
            ]),
          );
          expect(tree.paths.filter(insideAny(worktrees, dir))).toEqual([]);
        });
      });
    });
  });
});

describe("workspace-info", () => {
  const ask = (gitState: FakeGitState, payload: unknown) =>
    createEngineHandler(options({ gitState })).handle({ id: 9, type: "workspace-info", payload });

  it("answers the repository's git state and the default branch when no base is set", async () => {
    const gitState = new FakeGitState(
      { "/code/shop": { kind: "branch", name: "fd-demo" } },
      { defaultBranches: { "/code/shop": "dev" } },
    );

    expect(await ask(gitState, { buildConfig: { repo: "/code/shop" } })).toEqual({
      id: 9,
      ok: true,
      value: { state: { kind: "branch", name: "fd-demo" }, base: "dev" },
    });
    expect(gitState.reads).toEqual(["/code/shop"]);
  });

  it("answers the base the build configuration sets", async () => {
    const gitState = new FakeGitState(
      { "/code/shop": { kind: "branch", name: "fd-demo" } },
      { defaultBranches: { "/code/shop": "dev" } },
    );

    expect(await ask(gitState, { buildConfig: { repo: "/code/shop", base: "main" } })).toEqual({
      id: 9,
      ok: true,
      value: { state: { kind: "branch", name: "fd-demo" }, base: "main" },
    });
  });

  it("answers no repository with no state and reads no git", async () => {
    const gitState = new FakeGitState();

    expect(await ask(gitState, { buildConfig: {} })).toEqual({
      id: 9,
      ok: true,
      value: null,
    });
    expect(gitState.reads).toEqual([]);
  });

  it("refuses a payload that is not a build configuration and reads no git", async () => {
    const gitState = new FakeGitState();

    expect(await ask(gitState, { buildConfig: { repo: 5 } })).toMatchObject({
      id: 9,
      ok: false,
    });
    expect(gitState.reads).toEqual([]);
  });

  it("answers a git failure as an error instead of throwing", async () => {
    const gitState = new FakeGitState({}, { failWith: "spawn git ENOENT" });

    expect(await ask(gitState, { buildConfig: { repo: "/code/shop" } })).toEqual({
      id: 9,
      ok: false,
      error: "spawn git ENOENT",
    });
  });
});

describe("list-branches", () => {
  const ask = (gitState: FakeGitState, payload: unknown) =>
    createEngineHandler(options({ gitState })).handle({ id: 7, type: "list-branches", payload });

  it("answers a repository with its local branches", async () => {
    const gitState = new FakeGitState({}, { branches: { "/code/shop": ["dev", "main"] } });

    expect(await ask(gitState, { repo: "/code/shop" })).toEqual({
      id: 7,
      ok: true,
      value: ["dev", "main"],
    });
  });

  it("answers a git failure and a bad payload as errors", async () => {
    const failing = new FakeGitState({}, { failWith: "/code/shop is not a git repository" });

    expect(await ask(failing, { repo: "/code/shop" })).toEqual({
      id: 7,
      ok: false,
      error: "/code/shop is not a git repository",
    });
    expect(await ask(new FakeGitState(), {})).toMatchObject({ id: 7, ok: false });
  });
});

describe("checked-out-branches", () => {
  const ask = (gitState: FakeGitState, payload: unknown) =>
    createEngineHandler(options({ gitState })).handle({
      id: 8,
      type: "checked-out-branches" as never,
      payload,
    });

  it("answers a repository with each checked-out branch and the folder it is checked out in", async () => {
    const checkedOut = { main: "/code/shop", "feat-y": "/work/feat-y" };
    const gitState = new FakeGitState({}, { checkedOut: { "/code/shop": checkedOut } });

    expect(await ask(gitState, { repo: "/code/shop" })).toEqual({
      id: 8,
      ok: true,
      value: checkedOut,
    });
  });

  it("answers a git failure and a bad payload as errors", async () => {
    const failing = new FakeGitState({}, { failWith: "/code/shop is not a git repository" });

    expect(await ask(failing, { repo: "/code/shop" })).toEqual({
      id: 8,
      ok: false,
      error: "/code/shop is not a git repository",
    });
    expect(await ask(new FakeGitState(), {})).toMatchObject({ id: 8, ok: false });
  });
});

describe("doctor-worktrees", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "fd-home-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("lists the per-run worktree folders an earlier Flowdeck left, and removes none", async () => {
    await mkdir(join(home, "worktrees", "1a2b3c4d"), { recursive: true });
    await mkdir(join(home, "worktrees", "5e6f7a8b"), { recursive: true });
    await writeFile(join(home, "worktrees", "5e6f7a8b", "work.txt"), "kept\n");
    const handler = createEngineHandler(options({ home }));

    const answer = await handler.handle({ id: 3, type: "doctor-worktrees" });

    expect(answer).toEqual({
      id: 3,
      ok: true,
      value: [join(home, "worktrees", "1a2b3c4d"), join(home, "worktrees", "5e6f7a8b")],
    });
    expect((await stat(join(home, "worktrees", "1a2b3c4d"))).isDirectory()).toBe(true);
    expect((await stat(join(home, "worktrees", "5e6f7a8b", "work.txt"))).isFile()).toBe(true);
  });

  it("lists nothing when no worktree folder was left", async () => {
    const handler = createEngineHandler(options({ home }));

    expect(await handler.handle({ id: 4, type: "doctor-worktrees" })).toEqual({
      id: 4,
      ok: true,
      value: [],
    });
  });
});

describe("default-branch", () => {
  const ask = (gitState: FakeGitState, payload: unknown) =>
    createEngineHandler(options({ gitState })).handle({ id: 6, type: "default-branch", payload });

  it("answers a repository's default branch through the git state", async () => {
    const gitState = new FakeGitState({}, { defaultBranches: { "/code/shop": "dev" } });

    expect(await ask(gitState, { repo: "/code/shop" })).toEqual({ id: 6, ok: true, value: "dev" });
  });

  it("answers a git failure and a bad payload as errors", async () => {
    const failing = new FakeGitState({}, { failWith: "/code/shop is not a git repository" });

    expect(await ask(failing, { repo: "/code/shop" })).toEqual({
      id: 6,
      ok: false,
      error: "/code/shop is not a git repository",
    });
    expect(await ask(new FakeGitState(), {})).toMatchObject({ id: 6, ok: false });
  });
});
