import { describe, expect, it, vi } from "vitest";
import type { FlowdeckBridge } from "../../../src/app/preload/bridge.js";
import {
  blueprintKindLabel,
  buildDeleteRefusal,
  createLibraryStore,
  pinnedFirst,
  selectBuildCards,
  selectPicture,
  type LibraryBridge,
} from "../../../src/app/renderer/library-store.js";
import { runBuildOptions, runsOfBuild } from "../../../src/app/renderer/run-store.js";
import type { WorkspaceRunSummary } from "../../../src/core/run/listing.js";

const report = {
  flowId: "flow-a",
  name: "Report",
  createdAt: "2026-01-01T00:00:00.000Z",
  versions: 2,
  lastSavedAt: "2026-01-02T00:00:00.000Z",
  kind: "workflow" as const,
  buildConfig: { repo: "/code/shop" },
  variables: [],
  inputs: [],
  outputs: [],
  sessions: [],
  uses: [],
  pinned: false,
};

const flows = [report];

const builds = [
  { id: "b-fix", name: "fix-login", createdAt: 7, containers: [] },
  { id: "b-idle", name: "idle", createdAt: 6, containers: [] },
  { id: "b-gap", name: "gap", createdAt: 5, containers: [] },
  { id: "0123456789", name: "old", createdAt: 4, containers: [] },
];

const picture = '<svgxmlns="http://www.w3.org/2000/svg"><rect data-kind="background"/></svg>';

const project = {
  repoFolder: "shop",
  path: "/fd/workspaces/b-fix/shop",
  branch: "flowdeck/fix-login-b-fix",
  branchCreated: true,
  base: "main",
  exists: true,
  dirty: false,
  unpushed: false,
};

const shopEntries = [
  { name: "src", kind: "folder" },
  { name: "README.md", kind: "file" },
];

const fakeBridge = () =>
  ({
    listFlows: vi.fn(async () => flows),
    listBuilds: vi.fn(async () => builds),
    renameFlow: vi.fn(async () => null),
    pinFlow: vi.fn(async () => null),
    deleteFlow: vi.fn(async () => null),
    buildFiles: vi.fn(async () => [
      { path: "commands/p1.md", sha256: "c", content: "do the thing" },
      { path: "manifest.json", sha256: "m", content: "{}" },
    ]),
    openFlow: vi.fn(async () => ({
      flowId: "flow-a",
      name: "Report",
      version: 2,
      flow: {
        nodes: [],
        wires: [],
        containers: [],
        settings: { buildModel: "sonnet", permissionMode: "default" },
      },
    })),
    doctor: vi.fn(async () => ({ installed: [] })),
    doctorWorktrees: vi.fn(async () => []),
    buildPicture: vi.fn(async (key: { pendingId: string } | { buildId: string }) =>
      "buildId" in key ? { svg: picture } : { svg: null },
    ),
    buildTree: vi.fn(async () => ({ paths: ["commands/p1.md", "manifest.json"] })),
    buildProject: vi.fn(async () => project),
    buildEntries: vi.fn(async ({ path }: { buildId: string; path: string }) =>
      path === "shop" ? shopEntries : [{ name: "x.ts", kind: "file" }],
    ),
    pendingBuildTree: vi.fn(async () => ({ paths: ["CLAUDE.md", "plugin/agents/a.md"] })),
  }) satisfies LibraryBridge & Partial<FlowdeckBridge>;

describe("createLibraryStore", () => {
  it("loads blueprints and builds together", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().refresh();

    expect(library.getState()).toMatchObject({ flows, builds, loaded: true, error: null });
  });

  it("holds the error and keeps what it had when a list cannot be read", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().refresh();
    bridge.listBuilds.mockRejectedValueOnce(new Error("engine exited"));

    await library.getState().refresh();

    expect(library.getState()).toMatchObject({ builds, error: "engine exited" });
  });

  it("renames a blueprint and reloads the lists, or holds the error", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await expect(library.getState().rename("flow-a", "Weekly")).resolves.toBe(true);
    expect(bridge.renameFlow).toHaveBeenCalledWith({ flowId: "flow-a", name: "Weekly" });
    expect(bridge.listFlows).toHaveBeenCalledTimes(1);

    bridge.renameFlow.mockRejectedValueOnce(new Error("A blueprint needs a name"));
    await expect(library.getState().rename("flow-a", "")).resolves.toBe(false);
    expect(library.getState().error).toBe("A blueprint needs a name");
  });

  it("pins a blueprint and reloads the lists", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().pin("flow-a", true);

    expect(bridge.pinFlow).toHaveBeenCalledWith({ flowId: "flow-a", pinned: true });
    expect(bridge.listFlows).toHaveBeenCalledTimes(1);
    expect(bridge.pinFlow.mock.invocationCallOrder[0]).toBeLessThan(
      bridge.listFlows.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("asks before deleting a blueprint, and forgets the question on cancel without calling the engine", () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    library.getState().askDelete(report);
    expect(library.getState().confirmingDelete).toEqual({ flowId: "flow-a", name: "Report" });

    library.getState().cancelDelete();
    expect(library.getState().confirmingDelete).toBeNull();
    expect(bridge.deleteFlow).not.toHaveBeenCalled();
    expect(bridge.listFlows).not.toHaveBeenCalled();
  });

  it("deletes a blueprint, reloads the lists without it and closes the question", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().refresh();
    library.getState().askDelete(report);
    bridge.listFlows.mockResolvedValueOnce([]);

    await expect(library.getState().delete("flow-a")).resolves.toBe(true);

    expect(bridge.deleteFlow).toHaveBeenCalledWith({ flowId: "flow-a" });
    expect(bridge.deleteFlow.mock.invocationCallOrder[0]).toBeLessThan(
      bridge.listFlows.mock.invocationCallOrder[1] ?? 0,
    );
    expect(library.getState().flows).toEqual([]);
    expect(library.getState().confirmingDelete).toBeNull();
  });

  it("holds the error, closes the question and answers false when the delete is refused", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().refresh();
    library.getState().askDelete(report);
    bridge.deleteFlow.mockRejectedValueOnce(new Error("Blueprint flow-a was deleted"));

    await expect(library.getState().delete("flow-a")).resolves.toBe(false);

    expect(library.getState().error).toBe("Blueprint flow-a was deleted");
    expect(library.getState().confirmingDelete).toBeNull();
    expect(bridge.listFlows).toHaveBeenCalledTimes(1);
  });

  it("opens a build's files by its id with the manifest first and shows it", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().openFiles("b-fix");

    expect(bridge.buildFiles).toHaveBeenCalledWith({ buildId: "b-fix" });
    expect(library.getState().files).toEqual({
      buildId: "b-fix",
      list: [
        { path: "manifest.json", sha256: "m", content: "{}" },
        { path: "commands/p1.md", sha256: "c", content: "do the thing" },
      ],
      selected: "manifest.json",
    });
    library.getState().selectFile("commands/p1.md");
    expect(library.getState().files?.selected).toBe("commands/p1.md");
  });

  it("lists the connectors installed on this Mac, asking for no blueprint's needs", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().diagnose();

    expect(bridge.doctor).toHaveBeenCalledWith();
    expect(bridge.openFlow).not.toHaveBeenCalled();
    expect(library.getState().doctor).toEqual({ installed: [] });
  });
});

describe("cards", () => {
  const summary = (
    buildId: string,
    ticket: string,
    status: WorkspaceRunSummary["status"],
  ): WorkspaceRunSummary => ({
    id: `${buildId}/${ticket}`,
    buildName: builds.find((build) => build.id === buildId)?.name ?? buildId,
    ticket,
    status,
    step: null,
  });

  const runs = [
    summary("b-fix", "FD-1", "done"),
    summary("b-fix", "FD-2", "running"),
    summary("b-idle", "FD-3", "stopped"),
  ];

  it("gives each build card the run of that build that is in progress, or none", () => {
    expect(selectBuildCards({ builds, runs })).toEqual([
      { ...builds[0], run: { id: "b-fix/FD-2", ticket: "FD-2", status: "running" } },
      { ...builds[1], run: null },
      { ...builds[2], run: null },
      { ...builds[3], run: null },
    ]);
  });

  it("refuses a build's delete naming its run in progress, and allows it with none", () => {
    const [busy, idle] = selectBuildCards({ builds, runs });

    expect(busy && buildDeleteRefusal(busy)).toBe("Stop run FD-2 first");
    expect(idle && buildDeleteRefusal(idle)).toBeNull();
  });

  it("offers each build of a listed run once, named from the build", () => {
    expect(runBuildOptions(runs)).toEqual([
      { buildId: "b-fix", label: "fix-login" },
      { buildId: "b-idle", label: "idle" },
    ]);
  });

  it("keeps every run with no build chosen, and only the chosen build's runs otherwise", () => {
    expect(runsOfBuild(runs, undefined).map((run) => run.id)).toEqual([
      "b-fix/FD-1",
      "b-fix/FD-2",
      "b-idle/FD-3",
    ]);
    expect(runsOfBuild(runs, "b-fix").map((run) => run.id)).toEqual(["b-fix/FD-1", "b-fix/FD-2"]);
    expect(runsOfBuild(runs, "b-gap")).toEqual([]);
  });
});

describe("pictures", () => {
  it("has no picture for a build until it is asked for, then keeps the one the engine gives", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    expect(selectPicture(library.getState(), { buildId: "b-fix" })).toBeUndefined();

    await library.getState().loadPicture({ buildId: "b-fix" });

    expect(bridge.buildPicture).toHaveBeenCalledTimes(1);
    expect(bridge.buildPicture).toHaveBeenCalledWith({ buildId: "b-fix" });
    expect(selectPicture(library.getState(), { buildId: "b-fix" })).toBe(picture);
  });

  it("keeps a pending build's answer apart from a build with the same id, and keeps a null answer", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().loadPicture({ buildId: "b-fix" });

    expect(selectPicture(library.getState(), { pendingId: "b-fix" })).toBeUndefined();

    await library.getState().loadPicture({ pendingId: "b-fix" });

    expect(bridge.buildPicture).toHaveBeenLastCalledWith({ pendingId: "b-fix" });
    expect(selectPicture(library.getState(), { pendingId: "b-fix" })).toBeNull();
    expect(selectPicture(library.getState(), { buildId: "b-fix" })).toBe(picture);
  });
});

describe("pinnedFirst", () => {
  const card = (flowId: string, pinned: boolean) => ({
    flowId,
    name: flowId,
    createdAt: "2026-01-01T00:00:00.000Z",
    versions: 1,
    lastSavedAt: "2026-01-02T00:00:00.000Z",
    kind: "workflow" as const,
    buildConfig: null,
    variables: [],
    sessions: [],
    uses: [],
    pinned,
  });

  it("puts pinned blueprints first and keeps the given order within each group", () => {
    expect(
      pinnedFirst([
        card("a", false),
        card("b", true),
        card("c", false),
        card("d", true),
        card("e", false),
      ]).map((flow) => flow.flowId),
    ).toEqual(["b", "d", "a", "c", "e"]);
  });

  it("leaves a list with nothing pinned as it was", () => {
    expect(pinnedFirst([card("a", false), card("b", false)]).map((flow) => flow.flowId)).toEqual([
      "a",
      "b",
    ]);
  });
});

describe("build tree and project", () => {
  it("loads a live build's tree, files and project together", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().openFiles("b-fix");

    expect(bridge.buildTree).toHaveBeenCalledWith({ buildId: "b-fix" });
    expect(bridge.buildFiles).toHaveBeenCalledWith({ buildId: "b-fix" });
    expect(bridge.buildProject).toHaveBeenCalledWith({ buildId: "b-fix" });
    expect(library.getState().tree).toEqual({
      buildId: "b-fix",
      paths: ["commands/p1.md", "manifest.json"],
    });
    expect(library.getState().project).toEqual({ buildId: "b-fix", ...project });
    expect(library.getState().files?.selected).toBe("manifest.json");
  });

  it("reads each project folder once, one level at a time, for the open build", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().openFiles("b-fix");

    await library.getState().expandProjectFolder("shop");
    await library.getState().expandProjectFolder("shop");
    await library.getState().expandProjectFolder("shop/src");

    expect(bridge.buildEntries.mock.calls).toEqual([
      [{ buildId: "b-fix", path: "shop" }],
      [{ buildId: "b-fix", path: "shop/src" }],
    ]);
    expect(library.getState().projectEntries).toEqual({
      shop: shopEntries,
      "shop/src": [{ name: "x.ts", kind: "file" }],
    });
  });

  it("keeps the open build's project when an earlier build's answers arrive late", async () => {
    const bridge = fakeBridge();
    let answerProject: (value: typeof project) => void = () => undefined;
    bridge.buildProject.mockImplementationOnce(
      () => new Promise<typeof project>((resolve) => (answerProject = resolve)),
    );
    const library = createLibraryStore({ bridge });
    const first = library.getState().openFiles("b-fix");
    await vi.waitFor(() => expect(bridge.buildProject).toHaveBeenCalledTimes(1));

    await library.getState().openFiles("b-other");
    answerProject({ ...project, repoFolder: "late" });
    await first;

    expect(library.getState().project).toEqual({ buildId: "b-other", ...project });
    expect(library.getState().files?.buildId).toBe("b-other");
  });

  it("drops a project folder answer that arrives after another build opened", async () => {
    const bridge = fakeBridge();
    let answerEntries: (value: typeof shopEntries) => void = () => undefined;
    bridge.buildEntries.mockImplementationOnce(
      () => new Promise<typeof shopEntries>((resolve) => (answerEntries = resolve)),
    );
    const library = createLibraryStore({ bridge });
    await library.getState().openFiles("b-fix");
    const expanding = library.getState().expandProjectFolder("shop");

    await library.getState().openFiles("b-other");
    answerEntries(shopEntries);
    await expanding;

    expect(library.getState().projectEntries).toEqual({});
  });

  it("keeps a pending build's workspace paths, or null before its checkout is laid down", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().loadPendingTree("pending-1");

    expect(bridge.pendingBuildTree).toHaveBeenCalledWith({ pendingId: "pending-1" });
    expect(library.getState().pendingTrees).toEqual({
      "pending-1": ["CLAUDE.md", "plugin/agents/a.md"],
    });

    bridge.pendingBuildTree.mockResolvedValueOnce(null as never);
    await library.getState().loadPendingTree("pending-2");

    expect(library.getState().pendingTrees).toEqual({
      "pending-1": ["CLAUDE.md", "plugin/agents/a.md"],
      "pending-2": null,
    });
  });

  it("shows no project for a build without one", async () => {
    const bridge = fakeBridge();
    bridge.buildProject.mockResolvedValueOnce(null as never);
    const library = createLibraryStore({ bridge });

    await library.getState().openFiles("b-fix");

    expect(library.getState()).toMatchObject({ project: null, error: null });
    expect(library.getState().files?.selected).toBe("manifest.json");
  });

  it("forgets the last build's project folders when another build opens", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().openFiles("b-fix");
    await library.getState().expandProjectFolder("shop");

    await library.getState().openFiles("b-other");
    await library.getState().expandProjectFolder("shop");

    expect(bridge.buildEntries.mock.calls).toEqual([
      [{ buildId: "b-fix", path: "shop" }],
      [{ buildId: "b-other", path: "shop" }],
    ]);
  });

  it("reads no project folder while no build is open", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });

    await library.getState().expandProjectFolder("shop");

    expect(bridge.buildEntries).not.toHaveBeenCalled();
  });

  it("holds the error and reads the folder again when a project folder cannot be read", async () => {
    const bridge = fakeBridge();
    const library = createLibraryStore({ bridge });
    await library.getState().openFiles("b-fix");
    bridge.buildEntries.mockRejectedValueOnce(new Error("shop is outside the build's project"));

    await library.getState().expandProjectFolder("shop");

    expect(library.getState()).toMatchObject({
      projectEntries: {},
      error: "shop is outside the build's project",
    });

    await library.getState().expandProjectFolder("shop");

    expect(library.getState()).toMatchObject({
      projectEntries: { shop: shopEntries },
      error: null,
    });
  });

  it("holds the error when a build's tree cannot be read", async () => {
    const bridge = fakeBridge();
    bridge.buildTree.mockRejectedValueOnce(new Error("No build b-fix"));
    const library = createLibraryStore({ bridge });

    await library.getState().openFiles("b-fix");

    expect(library.getState()).toMatchObject({ tree: null, error: "No build b-fix" });
    expect(bridge.buildFiles).not.toHaveBeenCalled();
  });

  it("holds the error when a pending build's workspace cannot be read", async () => {
    const bridge = fakeBridge();
    bridge.pendingBuildTree.mockRejectedValueOnce(new Error("engine exited"));
    const library = createLibraryStore({ bridge });

    await library.getState().loadPendingTree("pending-1");

    expect(library.getState()).toMatchObject({ pendingTrees: {}, error: "engine exited" });
  });
});

describe("blueprintKindLabel", () => {
  it("names each of the four kinds in plain words", () => {
    expect(blueprintKindLabel).toEqual({
      workflow: "Workflow",
      "node-library": "Node library",
      "session-library": "Session library",
      incomplete: "Incomplete",
    });
  });
});

describe("build cards from disk", () => {
  const diskBuilds = [
    {
      id: "ws-fix",
      name: "fix-login",
      createdAt: 7,
      containers: [
        {
          container: "app",
          repo: "/code/shop",
          base: "main",
          branch: "flowdeck/fix-login",
          branchCreated: true,
          worktree: "/fd/workspaces/ws-fix/sessions/app/repo",
        },
      ],
    },
    { id: "ws-search", name: "add-search", createdAt: 6, containers: [] },
  ];

  const loaded = async () => {
    const bridge = fakeBridge();
    bridge.listBuilds.mockResolvedValue(diskBuilds as never);
    const library = createLibraryStore({ bridge });
    await library.getState().refresh();
    return library.getState();
  };

  it("loads the builds as the engine reads them from their workspaces", async () => {
    const state = await loaded();

    expect(state.error).toBeNull();
    expect(state.builds).toEqual(diskBuilds);
  });

  it("gives each build card its name, date and containers, and no blueprint line or link", async () => {
    const cards = selectBuildCards({ ...(await loaded()), runs: [] });

    expect(cards).toEqual([
      expect.objectContaining({
        id: "ws-fix",
        name: "fix-login",
        createdAt: 7,
        containers: diskBuilds[0]?.containers,
      }),
      expect.objectContaining({
        id: "ws-search",
        name: "add-search",
        createdAt: 6,
        containers: [],
      }),
    ]);
    for (const card of cards) {
      for (const gone of [
        "blueprint",
        "blueprintName",
        "blueprintVersion",
        "version",
        "source",
        "flowId",
      ]) {
        expect(card).not.toHaveProperty(gone);
      }
    }
  });
});
