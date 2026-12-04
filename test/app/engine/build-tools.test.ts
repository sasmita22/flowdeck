import { describe, expect, it } from "vitest";
import {
  createEngineHandler,
  type EngineHandler,
  type EngineHandlerOptions,
} from "../../../src/app/engine/engine-handler.js";
import { buildIdentityFile } from "../../../src/core/compiler/build-identity.js";
import { flowDataPath } from "../../../src/core/compiler/flow-data.js";
import { FakeConnectorSource } from "../../fakes/fake-connector-source.js";
import { FakeEventSource } from "../../fakes/fake-event-source.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeGitState } from "../../fakes/fake-git-state.js";
import { FakePullRequests } from "../../fakes/fake-pull-requests.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";
import { FakeRunFollower } from "../../fakes/fake-run-follower.js";
import { FakeRunLock } from "../../fakes/fake-run-lock.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import { fakeEngineBuildOptions } from "../../fixtures/fake-build-deps.js";

const home = "/fd";
const runTime = Date.UTC(2026, 0, 2);

type DiskBuild = {
  id: string;
  name: string;
  branch: string;
  branchCreated: boolean;
  worktree: string;
};

const diskBuild = (id: string, name: string): DiskBuild => ({
  id,
  name,
  branch: `flowdeck/${name}-${id.slice(0, 8)}`,
  branchCreated: true,
  worktree: `${home}/workspaces/${id}/app`,
});

const identityFiles = ({ id, name, branch, branchCreated, worktree }: DiskBuild) => ({
  [`${home}/workspaces/${id}/${flowDataPath}`]: "{}",
  [`${home}/workspaces/${id}/${buildIdentityFile}`]: JSON.stringify({
    name,
    createdAt: 1,
    containers: [
      { container: "main", repo: "/repos/app", base: "main", branch, branchCreated, worktree },
    ],
  }),
});

const lockedPaths = [
  "CLAUDE.md",
  "manifest.json",
  "plugin/agents/a.md",
  "plugin/templates/h.md",
].sort();

const live = diskBuild("live1234abcd", "keep");
const liveDir = `${home}/workspaces/${live.id}`;
const liveWorktree = live.worktree;
const liveBranch = live.branch;

const workspaceFiles = {
  ...identityFiles(live),
  [`${liveDir}/CLAUDE.md`]: "# rules",
  [`${liveDir}/settings.json`]: "{}",
  [`${liveDir}/manifest.json`]: JSON.stringify({
    files: { "CLAUDE.md": "c", "plugin/agents/a.md": "a", "plugin/templates/h.md": "h" },
  }),
  [`${liveDir}/plugin/.claude-plugin/plugin.json`]: "{}",
  [`${liveDir}/plugin/commands/p1.md`]: "do it",
  [`${liveWorktree}/.git`]: "gitdir: /repos/app/.git/worktrees/app",
  [`${liveWorktree}/src/index.ts`]: "export {};",
};

const setup = ({
  files = workspaceFiles,
  worktree = new FakeWorktree({ dirty: [liveWorktree], unpushed: [liveBranch] }),
  builds = [],
  fs = new FakeFileSystem({
    ...identityFiles(live),
    ...Object.assign({}, ...builds.map(identityFiles)),
    ...files,
  }),
  preparePending = () => undefined,
}: {
  files?: Record<string, string>;
  fs?: FakeFileSystem;
  worktree?: FakeWorktree;
  builds?: DiskBuild[];
  preparePending?: (progress: FakeBuildProgressStore) => void;
} = {}) => {
  const progress = new FakeBuildProgressStore();
  preparePending(progress);
  const options: EngineHandlerOptions = {
    version: "1.2.3",
    openStores: () => ({ flows: new FakeFlowStore() }),
    buildProgress: progress,
    runLock: new FakeRunLock(),
    runFollower: new FakeRunFollower(),
    home,
    publish: () => undefined,
    prepareHooks: () => ({
      kind: "ok",
      nodePath: "/usr/local/bin/node",
      hookScriptPath: `${home}/hooks/flowdeck-hook.cjs`,
      guardScriptPath: `${home}/hooks/flowdeck-build-guard.cjs`,
      webGuardScriptPath: `${home}/hooks/flowdeck-web-guard.cjs`,
    }),
    ...fakeEngineBuildOptions(fs),
    fs,
    connectors: new FakeConnectorSource(),
    run: {
      now: () => runTime,
      startEvents: async () => ({ events: new FakeEventSource(), stop: async () => undefined }),
    } as EngineHandlerOptions["run"],
    worktree,
    gitState: new FakeGitState(),
    pullRequests: new FakePullRequests(),
    claudeConfig: {
      projectsDir: `${home}/claude/projects`,
      claudeJson: `${home}/claude/.claude.json`,
    },
    transcriptTurns: async () => [],
  };
  return createEngineHandler(options);
};

let nextId = 1;

const send = (handler: EngineHandler, type: string, payload?: unknown) =>
  handler.handle({
    id: nextId++,
    type: type as Parameters<EngineHandler["handle"]>[0]["type"],
    payload,
  });

const call = async (handler: EngineHandler, type: string, payload?: unknown) => {
  const response = await send(handler, type, payload);
  if (!response.ok) throw new Error(response.error);
  return response.value;
};

describe("engine build tools", () => {
  const onFeatY: DiskBuild = {
    ...diskBuild("feat1234abcd", "feat"),
    branch: "feat-y",
    branchCreated: false,
  };
  const featSetup = () =>
    setup({
      files: {
        ...workspaceFiles,
        [`${onFeatY.worktree}/.git`]: "gitdir: /repos/app/.git/worktrees/app",
      },
      worktree: new FakeWorktree({ unpushed: ["feat-y"] }),
      builds: [onFeatY],
    });

  describe("assistant-list-builds", () => {
    it("lists every build on disk by id and name", async () => {
      const listed = (await call(
        setup({ builds: [onFeatY] }),
        "assistant-list-builds",
      )) as unknown[];

      expect(listed).toHaveLength(2);
      expect(listed).toEqual(
        expect.arrayContaining([
          { id: live.id, name: "keep" },
          { id: onFeatY.id, name: "feat" },
        ]),
      );
    });

    it("leaves the list-builds answer in its own shape", async () => {
      const listed = (await call(setup(), "list-builds")) as { id: string }[];

      expect(listed.map(({ id }) => id)).toEqual([live.id]);
      expect(listed.find(({ id }) => id === live.id)).toMatchObject({
        name: "keep",
        containers: [expect.objectContaining({ worktree: liveWorktree })],
      });
    });
  });

  describe("assistant-read-build", () => {
    it("reports the repo, base, workspace tree without the repo folder, and the worktree's state", async () => {
      const read = (await call(setup(), "assistant-read-build", { id: live.id })) as {
        workspace: { tree: string[] };
      };

      expect(read).toMatchObject({ repo: "/repos/app", base: "main" });
      expect(read).toMatchObject({
        workspace: { path: liveDir, exists: true },
        worktree: { path: liveWorktree, exists: true, dirty: true, unpushed: true },
      });
      expect([...read.workspace.tree].sort()).toEqual(
        [
          "CLAUDE.md",
          buildIdentityFile,
          flowDataPath,
          "manifest.json",
          "plugin/.claude-plugin/plugin.json",
          "plugin/commands/p1.md",
          "settings.json",
        ].sort(),
      );
    });

    it("lists the workspace without walking into the repo folder", async () => {
      const fs = new FakeFileSystem(workspaceFiles);

      await call(setup({ fs }), "assistant-read-build", { id: live.id });

      expect(fs.calls.filter((call) => call.method === "list")).toEqual([
        { method: "list", path: liveDir, skip: [liveWorktree] },
      ]);
    });

    it("reports a clean, pushed worktree as not dirty and not unpushed", async () => {
      const read = await call(setup({ worktree: new FakeWorktree() }), "assistant-read-build", {
        id: live.id,
      });

      expect(read).toMatchObject({
        worktree: { path: liveWorktree, exists: true, dirty: false, unpushed: false },
      });
    });

    it("reports a missing checkout as gone, with no git state", async () => {
      const read = await call(setup({ files: {} }), "assistant-read-build", { id: live.id });

      expect(read).toMatchObject({
        repo: "/repos/app",
        workspace: { path: liveDir, exists: true },
        worktree: { path: liveWorktree, exists: false, dirty: null, unpushed: null },
      });
    });

    it("asks git about the branch the build stored, not one made from its name", async () => {
      const read = await call(featSetup(), "assistant-read-build", { id: onFeatY.id });

      expect(read).toMatchObject({
        worktree: { path: onFeatY.worktree, exists: true, dirty: false, unpushed: true },
      });
    });

    it("answers an unknown id with an error", async () => {
      const response = await send(setup(), "assistant-read-build", { id: "nope" });

      expect(response).toMatchObject({ ok: false, error: expect.stringContaining("nope") });
    });
  });

  describe("build-tree", () => {
    it("answers a build's locked paths from its manifest.json", async () => {
      const tree = (await call(setup(), "build-tree", { buildId: live.id })) as {
        paths: string[];
      };

      expect(tree).toEqual({ paths: expect.any(Array) });
      expect([...tree.paths].sort()).toEqual(lockedPaths);
    });

    it("refuses an unknown build without listing a workspace", async () => {
      const fs = new FakeFileSystem(workspaceFiles);
      const handler = setup({ fs });
      const before = fs.calls.length;

      const response = await send(handler, "build-tree", { buildId: "nope" });

      expect(response).toMatchObject({ ok: false, error: expect.stringContaining("nope") });
      expect(
        fs.calls
          .slice(before)
          .filter((call) => call.method === "list" || call.method === "entries"),
      ).toEqual([]);
    });
  });

  describe("build-project", () => {
    it("names the repo folder, checkout, branch, base and the checkout's git state", async () => {
      const project = await call(setup(), "build-project", { buildId: live.id });

      expect(project).toEqual({
        repoFolder: "app",
        path: liveWorktree,
        branch: liveBranch,
        branchCreated: true,
        base: "main",
        exists: true,
        dirty: true,
        unpushed: true,
      });
    });

    it("reports a clean, pushed checkout as not dirty and not unpushed", async () => {
      const project = await call(setup({ worktree: new FakeWorktree() }), "build-project", {
        buildId: live.id,
      });

      expect(project).toMatchObject({ exists: true, dirty: false, unpushed: false });
    });

    it("reports an existing branch as not created, with unpushed as git reports it", async () => {
      const project = await call(featSetup(), "build-project", { buildId: onFeatY.id });

      expect(project).toMatchObject({
        path: onFeatY.worktree,
        branch: "feat-y",
        branchCreated: false,
        exists: true,
        unpushed: true,
      });
    });

    it("reports a missing checkout as not existing", async () => {
      const project = await call(setup({ files: {} }), "build-project", { buildId: live.id });

      expect(project).toMatchObject({
        repoFolder: "app",
        path: liveWorktree,
        branch: liveBranch,
        exists: false,
      });
    });

    it("gives a missing checkout no git state rather than clean and pushed", async () => {
      const project = await call(setup({ files: {} }), "build-project", { buildId: live.id });

      expect(project).toMatchObject({ exists: false, dirty: null, unpushed: null });
    });

    it("refuses an unknown build", async () => {
      const response = await send(setup(), "build-project", { buildId: "nope" });

      expect(response).toMatchObject({ ok: false, error: expect.stringContaining("nope") });
    });
  });

  describe("build-entries", () => {
    it("lists the checkout's top level when asked for the repo folder", async () => {
      const fs = new FakeFileSystem(workspaceFiles);

      const entries = await call(setup({ fs }), "build-entries", { buildId: live.id, path: "app" });

      expect(entries).toEqual([
        { name: "src", kind: "folder" },
        { name: ".git", kind: "file" },
      ]);
      expect(fs.calls.filter((call) => call.method === "entries")).toEqual([
        { method: "entries", path: liveWorktree },
      ]);
    });

    it("lists one folder below the checkout", async () => {
      const entries = await call(setup(), "build-entries", { buildId: live.id, path: "app/src" });

      expect(entries).toEqual([{ name: "index.ts", kind: "file" }]);
    });

    it.each([
      ["the parent of the build", "../"],
      ["a path climbing out through the checkout", "app/../.."],
      ["an absolute path", "/etc"],
      ["the build root, above the checkout", ""],
      ["a build folder beside the checkout", "plugin"],
      ["a folder whose name starts with the checkout's", "apple"],
    ])("refuses %s without reading it", async (_, path) => {
      const fs = new FakeFileSystem(workspaceFiles);

      const response = await send(setup({ fs }), "build-entries", { buildId: live.id, path });

      expect(response).toMatchObject({ ok: false });
      expect(fs.calls.filter((call) => call.method === "entries")).toEqual([]);
    });

    it("lists the checkout's top level when the worktree path has a doubled slash", async () => {
      const doubled: DiskBuild = {
        ...diskBuild("dbl1234abcde", "dbl"),
        worktree: `${home}//workspaces/dbl1234abcde/app`,
      };
      const fs = new FakeFileSystem({
        ...identityFiles(live),
        ...identityFiles(doubled),
        [`${home}/workspaces/dbl1234abcde/app/src/index.ts`]: "export {};",
      });

      const entries = await call(setup({ fs }), "build-entries", {
        buildId: doubled.id,
        path: "app",
      });

      expect(entries).toEqual([{ name: "src", kind: "folder" }]);
    });

    it("refuses an unknown build without reading it", async () => {
      const fs = new FakeFileSystem(workspaceFiles);

      const response = await send(setup({ fs }), "build-entries", { buildId: "nope", path: "app" });

      expect(response).toMatchObject({ ok: false });
      expect(fs.calls.filter((call) => call.method === "entries")).toEqual([]);
    });
  });

  describe("pending-build-tree", () => {
    const pendingDir = `${home}/workspaces/pend1234abcd`;
    const pendingWorktree = `${pendingDir}/app`;
    const pendingFiles = {
      [`${pendingDir}/CLAUDE.md`]: "# rules",
      [`${pendingDir}/plugin/agents/a.md`]: "agent",
      [`${pendingWorktree}/.git`]: "gitdir: /repos/app/.git/worktrees/app",
      [`${pendingWorktree}/src/index.ts`]: "export {};",
    };

    const startPending = (progress: FakeBuildProgressStore, laidDown: boolean) => {
      const started = progress.startPendingBuild({
        flowId: "flow-1",
        version: 2,
        name: "pend",
        origin: {},
        startedAt: 1,
      });
      if (started.kind !== "started") throw new Error("pending build did not start");
      if (laidDown) {
        progress.appendBuildEvent(started.pendingId, {
          type: "worktree",
          status: "done",
          path: pendingWorktree,
          branch: "flowdeck/pend",
          base: "main",
        });
      }
      return started.pendingId;
    };

    const pendingSetup = (laidDown: boolean, files: Record<string, string>) => {
      let pendingId = "";
      const handler = setup({
        files,
        preparePending: (progress) => {
          pendingId = startPending(progress, laidDown);
        },
      });
      return { handler, pendingId: () => pendingId };
    };

    it("answers null before the checkout is laid down", async () => {
      const { handler, pendingId } = pendingSetup(false, pendingFiles);

      const response = await send(handler, "pending-build-tree", { pendingId: pendingId() });

      expect(response).toMatchObject({ ok: true, value: null });
    });

    it("lists the workspace without the checkout once it is laid down", async () => {
      const { handler, pendingId } = pendingSetup(true, pendingFiles);

      const tree = await call(handler, "pending-build-tree", { pendingId: pendingId() });

      expect(tree).toEqual({ paths: ["CLAUDE.md", "plugin/agents/a.md"] });
    });

    it("leaves the checkout out when the home ends in a slash", async () => {
      let pendingId = "";
      const handler = setup({
        files: pendingFiles,
        preparePending: (progress) => {
          const started = progress.startPendingBuild({
            flowId: "flow-1",
            version: 2,
            name: "pend",
            origin: {},
            startedAt: 1,
          });
          if (started.kind !== "started") throw new Error("pending build did not start");
          pendingId = started.pendingId;
          progress.appendBuildEvent(pendingId, {
            type: "worktree",
            status: "done",
            path: `${home}//workspaces/pend1234abcd/app`,
            branch: "flowdeck/pend",
            base: "main",
          });
        },
      });

      const tree = await call(handler, "pending-build-tree", { pendingId });

      expect(tree).toEqual({ paths: ["CLAUDE.md", "plugin/agents/a.md"] });
    });

    it("lists the workspace of the latest checkout laid down", async () => {
      const laterDir = `${home}/workspaces/later1234ab`;
      let pendingId = "";
      const handler = setup({
        files: {
          ...pendingFiles,
          [`${laterDir}/manifest.json`]: "{}",
          [`${laterDir}/app/src/index.ts`]: "export {};",
        },
        preparePending: (progress) => {
          pendingId = startPending(progress, true);
          progress.appendBuildEvent(pendingId, {
            type: "worktree",
            status: "done",
            path: `${laterDir}/app`,
            branch: "flowdeck/pend",
            base: "main",
          });
        },
      });

      const tree = await call(handler, "pending-build-tree", { pendingId });

      expect(tree).toEqual({ paths: ["manifest.json"] });
    });

    it("answers null when the workspace folder is gone", async () => {
      const { handler, pendingId } = pendingSetup(true, {});

      const response = await send(handler, "pending-build-tree", { pendingId: pendingId() });

      expect(response).toMatchObject({ ok: true, value: null });
    });
  });
});
