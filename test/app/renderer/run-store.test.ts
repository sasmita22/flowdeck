import { describe, expect, it, vi } from "vitest";
import type { FlowdeckBridge } from "../../../src/app/preload/bridge.js";
import { createCanvasStore } from "../../../src/app/renderer/canvas/store.js";
import {
  createRunStore,
  losesWork,
  needsSessionSetup,
  selectBuildRefusal,
  selectCanBuild,
  selectDeleteWorktrees,
  selectExistingBranches,
  selectKeptNote,
  selectKeptNotes,
  selectLiveRun,
  selectRunningCount,
  variableGroups,
} from "../../../src/app/renderer/run-store.js";
import { createSaveStore, type SaveBridge } from "../../../src/app/renderer/save-store.js";
import type { BuildConfig, Flow } from "../../../src/core/flow/schema.js";
import { blueprintVariables, type FoundVariable } from "../../../src/core/flow/variables.js";
import { unknownLibraries } from "../../../src/core/flow/libraries.js";
import { recommendedBranch } from "../../../src/core/run/branch-name.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  onMainFlow,
  output,
  sessionContainer,
  thenWire,
  trigger,
  workspaceContainer,
} from "../../fixtures/flow-builders.js";
import { flowSummary } from "../../fixtures/flow-summary.js";

type RunBridge = Pick<
  FlowdeckBridge,
  | "buildVersion"
  | "onRunState"
  | "stopRun"
  | "deleteBuild"
  | "deleteRun"
  | "deletePendingBuild"
  | "deletePreview"
  | "deletePendingPreview"
  | "defaultBranch"
  | "listBranches"
  | "checkedOutBranches"
  | "openFlow"
  | "expandFlow"
  | "listRuns"
  | "loadRun"
  | "followRun"
  | "unfollowRun"
  | "followRuns"
  | "unfollowRuns"
  | "onRunsChanged"
>;

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const configured = (buildConfig: BuildConfig, buildModel = "sonnet"): Flow => {
  const base = onMainFlow(
    [branch("decide", "ship"), agent("plan", { settings: { instructions: "Say {{ticket}}." } })],
    [thenWire("decide", "plan")],
  );
  return {
    ...base,
    containers: base.containers.map((container) =>
      container.kind === "session"
        ? { ...container, repo: buildConfig.repo ?? "", branch: buildConfig.base ?? "" }
        : container,
    ),
    settings: { ...base.settings, buildModel },
  };
};

const shopRepo: BuildConfig = { repo: "/code/shop" };

const found: FoundVariable[] = [
  { name: "ship", kind: "yes-no", nodeIds: ["decide"] },
  { name: "ticket", kind: "text", nodeIds: ["plan"] },
];

const fromCard = { flowId: "flow-b", version: 4, buildConfig: shopRepo, variables: found };

const built = { kind: "built", id: "b-0f3a9c2e", hash: "h1", dir: "/fd/workspaces/b-0f3a9c2e" };

const setup = async (
  options: {
    latest?: Flow | null;
    defaultBranch?: string;
    built?: Flow;
    branches?: string[];
    checkedOut?: Record<string, string>;
    expanded?: (flow: unknown) => unknown;
  } = {},
) => {
  const calls: string[] = [];
  let pushListener: (value: unknown) => void = () => undefined;

  const saveBridge = {
    saveFlow: vi.fn<(flow: unknown) => Promise<unknown>>(async () => {
      calls.push("saveFlow");
      return { kind: "saved", flowId: "flow-1", version: 2 };
    }),
    openFlow: vi.fn<(payload: { flowId?: string }) => Promise<unknown>>(async () =>
      options.latest === undefined || options.latest === null
        ? null
        : { flowId: "flow-1", name: "Untitled", version: 1, flow: options.latest },
    ),
    renameFlow: vi.fn<(payload: { flowId: string; name: string }) => Promise<unknown>>(
      async () => null,
    ),
    setDirty: vi.fn<(dirty: boolean) => void>(),
    onCloseRequest: vi.fn(() => () => {}),
    answerClose: vi.fn<(answer: "close" | "cancel") => void>(),
    onRunQuitRequest: vi.fn(() => () => {}),
    answerRunQuit: vi.fn<(answer: "keep" | "stop" | "cancel") => void>(),
  } satisfies SaveBridge;

  const bridge = {
    buildVersion: vi.fn<FlowdeckBridge["buildVersion"]>(async () => {
      calls.push("buildVersion");
      return built;
    }),
    onRunState: vi.fn((listener: (value: unknown) => void) => {
      calls.push("onRunState");
      pushListener = listener;
      return () => {};
    }),
    stopRun: vi.fn<FlowdeckBridge["stopRun"]>(async () => ({ stopped: true })),
    deleteBuild: vi.fn<FlowdeckBridge["deleteBuild"]>(async () => ({ ok: true })),
    deleteRun: vi.fn<FlowdeckBridge["deleteRun"]>(async () => undefined),
    deletePendingBuild: vi.fn<FlowdeckBridge["deletePendingBuild"]>(async () => undefined),
    deletePreview: vi.fn<FlowdeckBridge["deletePreview"]>(async () => ({
      dirtyWorktree: false,
      unpushedBranch: false,
    })),
    deletePendingPreview: vi.fn<FlowdeckBridge["deletePendingPreview"]>(async () => ({
      dirtyWorktree: false,
      unpushedBranch: false,
    })),
    listRuns: vi.fn<FlowdeckBridge["listRuns"]>(async () => []),
    loadRun: vi.fn<FlowdeckBridge["loadRun"]>(async () => null),
    followRun: vi.fn<FlowdeckBridge["followRun"]>(async () => null),
    unfollowRun: vi.fn<FlowdeckBridge["unfollowRun"]>(async () => null),
    followRuns: vi.fn<FlowdeckBridge["followRuns"]>(async () => null),
    unfollowRuns: vi.fn<FlowdeckBridge["unfollowRuns"]>(async () => null),
    onRunsChanged: vi.fn<FlowdeckBridge["onRunsChanged"]>(() => () => {}),
    defaultBranch: vi.fn<FlowdeckBridge["defaultBranch"]>(async () => {
      calls.push("defaultBranch");
      return options.defaultBranch ?? "main";
    }),
    listBranches: vi.fn<FlowdeckBridge["listBranches"]>(async () => options.branches ?? ["main"]),
    checkedOutBranches: vi.fn<FlowdeckBridge["checkedOutBranches"]>(
      async () => options.checkedOut ?? {},
    ),
    expandFlow: vi.fn<FlowdeckBridge["expandFlow"]>(async ({ flow: sent }) =>
      options.expanded === undefined ? { flow: sent, uses: [] } : options.expanded(sent),
    ),
    openFlow: vi.fn<FlowdeckBridge["openFlow"]>(async ({ flowId }) => ({
      flowId,
      name: "Untitled",
      version: 4,
      flow:
        options.built ??
        options.latest ??
        flow([agent("agent-1")], [], flowSettings, {
          containers: [sessionContainer(["agent-1"])],
        }),
    })),
  } satisfies RunBridge;

  const canvas = createCanvasStore({ ready: false });
  const save = createSaveStore({ bridge: saveBridge, canvas });
  await save.getState().open();
  const run = createRunStore({ bridge, save, canvas });
  const push = (value: unknown) => pushListener(value);

  return { bridge, saveBridge, canvas, save, run, calls, push };
};

const makeDirty = (canvas: ReturnType<typeof createCanvasStore>) =>
  canvas.getState().drop("gate", { x: 200, y: 0 });

describe("the Build dialog", () => {
  it("opens from the canvas on the saved version, prefilled with the blueprint's repo, base and defaults", async () => {
    const { bridge, run, calls } = await setup({
      latest: configured({ ...shopRepo, base: "dev" }),
    });

    await run.getState().openBuild();

    expect(calls).toEqual([]);
    expect(bridge.defaultBranch).not.toHaveBeenCalled();
    expect(run.getState().buildDialog).toEqual({
      flowId: "flow-1",
      version: 1,
      name: "",
      repo: "/code/shop",
      base: "dev",
      variables: found,
      values: { ship: false },
      buildModel: "sonnet",
      branches: ["main"],
      checkedOut: {},
      branchMode: "new",
      branchName: "flowdeck/",
      branchNameEdited: false,
      existingBranch: null,
      error: null,
      problem: null,
      ignored: [],
      target: {
        repoOverride: true,
        existingBranch: true,
        branch: true,
        sessions: [{ name: "main", repo: "/code/shop", branch: "dev" }],
      },
      step: "form",
    });
  });

  it("saves a dirty canvas first and opens on the version that save made", async () => {
    const { canvas, run, calls } = await setup({ latest: configured(shopRepo) });
    makeDirty(canvas);

    await run.getState().openBuild();

    expect(calls).toEqual(["saveFlow", "defaultBranch"]);
    expect(run.getState().buildDialog).toMatchObject({ flowId: "flow-1", version: 2 });
  });

  it("opens nothing and holds the save error when the save fails", async () => {
    const { saveBridge, canvas, run } = await setup({ latest: configured(shopRepo) });
    makeDirty(canvas);
    saveBridge.saveFlow.mockResolvedValueOnce({ kind: "error", message: "disk full" });

    await run.getState().openBuild();

    expect(run.getState().buildDialog).toBeNull();
    expect(run.getState().error).toBe("disk full");
  });

  it("opens nothing and shows no error when the save warning is cancelled", async () => {
    const { saveBridge, canvas, save, run } = await setup({ latest: configured(shopRepo) });
    canvas
      .getState()
      .setLibraries(
        [flowSummary("w1", "workflow", ["flow-1"]), flowSummary("flow-1", "node-library", [])],
        "flow-1",
      );
    makeDirty(canvas);

    const opening = run.getState().openBuild();
    await vi.waitFor(() => expect(save.getState().saveWarning).toEqual({ count: 1 }));
    save.getState().answerSaveWarning("cancel");
    await opening;

    expect(saveBridge.saveFlow).not.toHaveBeenCalled();
    expect(run.getState().buildDialog).toBeNull();
    expect(run.getState().error).toBeNull();
  });

  it("opens for a blueprint's latest version, starting from the repo's default branch when it names no base", async () => {
    const { bridge, canvas, run, calls } = await setup({
      defaultBranch: "trunk",
      built: configured(shopRepo),
    });
    makeDirty(canvas);

    await run.getState().openBuild(fromCard);

    expect(calls).toEqual(["defaultBranch"]);
    expect(bridge.defaultBranch).toHaveBeenCalledWith({ repo: "/code/shop" });
    expect(run.getState().buildDialog).toMatchObject({
      flowId: "flow-b",
      version: 4,
      repo: "/code/shop",
      base: "trunk",
      variables: found,
      values: { ship: false },
    });
  });

  it("leaves the base empty when the blueprint names no repo", async () => {
    const { bridge, run } = await setup({ built: configured({}) });

    await run
      .getState()
      .openBuild({ flowId: "flow-b", version: 4, buildConfig: {}, variables: [] });

    expect(bridge.defaultBranch).not.toHaveBeenCalled();
    expect(run.getState().buildDialog).toMatchObject({ repo: "", base: "" });
  });

  it("cannot build until the name, repo, base and every text value are set", async () => {
    const { run } = await setup();
    await run.getState().openBuild(fromCard);
    const canBuild = () => selectCanBuild(run.getState());

    expect(canBuild()).toBe(false);
    run.getState().editBuild({ name: "fix-login" });
    expect(canBuild()).toBe(false);
    run.getState().setValue("ticket", "FD-1");
    expect(canBuild()).toBe(true);
    run.getState().setValue("ticket", "");
    expect(canBuild()).toBe(false);
    run.getState().setValue("ticket", "FD-1");
    run.getState().editBuild({ base: "" });
    expect(canBuild()).toBe(false);
    run.getState().editBuild({ base: "main", repo: "" });
    expect(canBuild()).toBe(false);
  });

  it("is false with no dialog open", async () => {
    const { run } = await setup();

    expect(selectCanBuild(run.getState())).toBe(false);
  });

  it("builds with the name, repo, base and values, and closes", async () => {
    const { bridge, run } = await setup({ built: configured(shopRepo) });
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });
    run.getState().setValue("ticket", "FD-1");

    await expect(run.getState().confirmBuild()).resolves.toBe("b-0f3a9c2e");

    expect(bridge.buildVersion).toHaveBeenCalledWith({
      flowId: "flow-b",
      version: 4,
      name: "fix-login",
      repo: "/code/shop",
      base: "main",
      branch: { mode: "new", name: "flowdeck/fix-login", base: "main" },
      values: { ship: false, ticket: "FD-1" },
      buildModel: "sonnet",
    });
    expect(run.getState()).toMatchObject({ buildDialog: null, error: null });
  });

  it("builds with the build model given in the dialog", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login", buildModel: "haiku" });
    run.getState().setValue("ticket", "FD-1");

    await run.getState().confirmBuild();

    expect(bridge.buildVersion).toHaveBeenCalledWith(
      expect.objectContaining({ name: "fix-login", buildModel: "haiku" }),
    );
  });

  it("starts the build model field from the blueprint's build model, opened from the canvas", async () => {
    const { run } = await setup({ latest: configured(shopRepo, "opus") });

    await run.getState().openBuild();

    expect(run.getState().buildDialog?.buildModel).toBe("opus");
  });

  it("starts the build model field from the blueprint's build model, opened from its card", async () => {
    const { run } = await setup({ built: configured(shopRepo, "haiku") });

    await run.getState().openBuild(fromCard);

    expect(run.getState().buildDialog?.buildModel).toBe("haiku");
  });

  it("asks for the same found variables from the canvas and from the blueprint's card", async () => {
    const { run } = await setup({ latest: configured(shopRepo) });
    const asked = () =>
      run.getState().buildDialog?.variables.map(({ name, kind }) => ({ name, kind }));

    await run.getState().openBuild();
    const fromCanvas = asked();
    run.getState().cancelBuild();
    await run.getState().openBuild(fromCard);

    expect(fromCanvas).toEqual([
      { name: "ship", kind: "yes-no" },
      { name: "ticket", kind: "text" },
    ]);
    expect(asked()).toEqual(fromCanvas);
    expect(run.getState().buildDialog?.values).toEqual({ ship: false });
  });

  it("refuses to build while a text value is empty, naming it, and builds nothing", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });

    expect(selectCanBuild(run.getState())).toBe(false);
    expect(selectBuildRefusal(run.getState())).toBe("Give a value for ticket");
    await expect(run.getState().confirmBuild()).resolves.toBeNull();
    expect(bridge.buildVersion).not.toHaveBeenCalled();

    run.getState().setValue("ticket", "FD-1");

    expect(selectBuildRefusal(run.getState())).toBeNull();
    expect(selectCanBuild(run.getState())).toBe(true);
  });

  it("can build a blueprint with no found variables", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild({ ...fromCard, variables: [] });
    run.getState().editBuild({ name: "fix-login" });

    expect(selectCanBuild(run.getState())).toBe(true);
    expect(selectBuildRefusal(run.getState())).toBeNull();
    await run.getState().confirmBuild();
    expect(bridge.buildVersion).toHaveBeenCalledWith(expect.objectContaining({ values: {} }));
  });

  it("does not build while it cannot", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);

    await expect(run.getState().confirmBuild()).resolves.toBeNull();

    expect(bridge.buildVersion).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a name that is not kebab-case",
      '"Fix Login" is not a build name: use lowercase letters, digits and single hyphens, like fix-login.',
    ],
    ["a name already taken", "A build named fix-login already exists."],
    ["a folder that is not a git repo", "/code/shop is not a git repository."],
  ])("stays open on %s and shows the refusal", async (_case, message) => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });
    run.getState().setValue("ticket", "FD-1");
    bridge.buildVersion.mockResolvedValueOnce({ kind: "error", message });

    await expect(run.getState().confirmBuild()).resolves.toBeNull();

    expect(run.getState().buildDialog).toMatchObject({ name: "fix-login", error: message });
  });

  it("clears the refusal once the name is edited", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });
    run.getState().setValue("ticket", "FD-1");
    bridge.buildVersion.mockResolvedValueOnce({ kind: "error", message: "taken" });
    await run.getState().confirmBuild();

    run.getState().editBuild({ name: "fix-login-2" });

    expect(run.getState().buildDialog?.error).toBeNull();
  });

  it("closes with no error on a started build and answers its pending id", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });
    run.getState().setValue("ticket", "FD-1");
    bridge.buildVersion.mockResolvedValueOnce({ kind: "started", pendingId: "pb-7" });

    await expect(run.getState().confirmBuild()).resolves.toBe("pb-7");

    expect(run.getState()).toMatchObject({
      buildDialog: null,
      error: null,
      problems: null,
      starting: false,
    });
  });

  it("stays open and shows the problems of a refused build", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });
    run.getState().setValue("ticket", "FD-1");
    const problems = [{ node: "agent-1", field: "text", text: "Write the prompt." }];
    bridge.buildVersion.mockResolvedValueOnce({ kind: "error", message: "Not built", problems });

    await expect(run.getState().confirmBuild()).resolves.toBeNull();

    expect(run.getState()).toMatchObject({
      buildDialog: { name: "fix-login", error: "Not built" },
      problems,
      starting: false,
    });
  });

  it("cancel closes it without building", async () => {
    const { bridge, run } = await setup();
    await run.getState().openBuild(fromCard);

    run.getState().cancelBuild();

    expect(run.getState().buildDialog).toBeNull();
    expect(bridge.buildVersion).not.toHaveBeenCalled();
  });
});

const labelled = (source: Flow, labels: Record<string, string>): Flow => ({
  ...source,
  nodes: source.nodes.map((node) => ({ ...node, label: labels[node.id] ?? node.label })),
});

const withLooseNodes = (): Flow =>
  labelled(
    flow(
      [trigger("start"), agent("a"), output("stop"), agent("b"), agent("c"), agent("d")],
      [thenWire("start", "a"), thenWire("a", "stop"), thenWire("c", "d")],
    ),
    { b: "B", c: "C", d: "" },
  );

const looseNodes = [
  { id: "b", label: "B" },
  { id: "c", label: "C" },
  { id: "d", label: "Agent" },
];

describe("the Build dialog's confirm step", () => {
  const ready = async (built: Flow) => {
    const opened = await setup({ built });
    await opened.run.getState().openBuild(fromCard);
    opened.run.getState().editBuild({ name: "fix-login" });
    opened.run.getState().setValue("ticket", "FD-1");
    return opened;
  };

  it("lists the nodes off the main flow of the saved version the canvas builds", async () => {
    const { bridge, run } = await setup({ latest: withLooseNodes() });

    await run.getState().openBuild();

    expect(bridge.openFlow).toHaveBeenCalledWith({ flowId: "flow-1" });
    expect(run.getState().buildDialog).toMatchObject({ ignored: looseNodes, step: "form" });
  });

  it("reads the blueprint's saved version when opened from the Blueprints page", async () => {
    const { bridge, run } = await setup({ built: withLooseNodes() });

    await run.getState().openBuild(fromCard);

    expect(bridge.openFlow).toHaveBeenCalledWith({ flowId: "flow-b" });
    expect(run.getState().buildDialog).toMatchObject({
      flowId: "flow-b",
      version: 4,
      ignored: looseNodes,
      step: "form",
    });
  });

  it("asks to confirm before building when nodes are ignored", async () => {
    const { bridge, run } = await ready(withLooseNodes());

    await expect(run.getState().confirmBuild()).resolves.toBeNull();

    expect(bridge.buildVersion).not.toHaveBeenCalled();
    expect(run.getState().buildDialog).toMatchObject({ name: "fix-login", step: "confirm" });
  });

  it("builds once on Build anyway", async () => {
    const { bridge, run } = await ready(withLooseNodes());
    await run.getState().confirmBuild();

    await expect(run.getState().confirmBuild()).resolves.toBe("b-0f3a9c2e");

    expect(bridge.buildVersion).toHaveBeenCalledTimes(1);
    expect(run.getState().buildDialog).toBeNull();
  });

  it("builds nothing on Cancel", async () => {
    const { bridge, run } = await ready(withLooseNodes());
    await run.getState().confirmBuild();
    expect(run.getState().buildDialog).toMatchObject({ step: "confirm" });

    run.getState().cancelBuild();

    expect(run.getState().buildDialog).toBeNull();
    expect(bridge.buildVersion).not.toHaveBeenCalled();
  });

  it("builds straight away when every node is on the main flow", async () => {
    const { bridge, run } = await ready(onMainFlow([agent("a")], []));
    expect(run.getState().buildDialog).toMatchObject({ ignored: [], step: "form" });

    await expect(run.getState().confirmBuild()).resolves.toBe("b-0f3a9c2e");

    expect(bridge.buildVersion).toHaveBeenCalledTimes(1);
  });
});

describe("the Build dialog on a workflow with two session containers", () => {
  const twoSessions = (): Flow =>
    flow(
      [
        trigger("w-start"),
        output("w-stop"),
        trigger("s"),
        agent("a"),
        output("t"),
        trigger("u"),
        agent("b"),
        output("v"),
        { ...agent("loose"), label: "Loose" },
      ],
      [
        thenWire("w-start", "w-stop"),
        thenWire("s", "a"),
        thenWire("a", "t"),
        thenWire("u", "b"),
        thenWire("b", "v"),
      ],
      flowSettings,
      {
        containers: [
          workspaceContainer(["w-start", "w-stop"]),
          sessionContainer(["s", "a", "t"], { repo: "/code/shop", branch: "dev" }),
          sessionContainer(["u", "b", "v", "loose"], {
            id: "session-2",
            name: "web",
            repo: "/code/blog",
            branch: "main",
          }),
        ],
      },
    );

  it("takes the repo and base from the first session container", async () => {
    const { run } = await setup({ latest: twoSessions() });

    await run.getState().openBuild();

    expect(run.getState().buildDialog).toMatchObject({ repo: "/code/shop", base: "dev" });
  });

  it("lists as ignored only what no container's own Start reaches", async () => {
    const { run } = await setup({ built: twoSessions() });

    await run.getState().openBuild(fromCard);

    expect(run.getState().buildDialog?.ignored).toEqual([{ id: "loose", label: "Loose" }]);
  });

  it("carries the build target of the saved version", async () => {
    const { run } = await setup({ built: twoSessions() });

    await run.getState().openBuild(fromCard);

    expect(run.getState().buildDialog?.target).toEqual({
      repoOverride: false,
      existingBranch: false,
      branch: true,
      sessions: [
        { name: "main", repo: "/code/shop", branch: "dev" },
        { name: "web", repo: "/code/blog", branch: "main" },
      ],
    });
  });

  it("builds without a repo or base and sends only a new branch name", async () => {
    const { bridge, run } = await setup({ built: onMainFlowTwoSessions() });
    await run.getState().openBuild({ ...fromCard, buildConfig: {}, variables: [] });
    run.getState().editBuild({ name: "fix-login", branchMode: "existing" });

    expect(selectCanBuild(run.getState())).toBe(true);
    await expect(run.getState().confirmBuild()).resolves.toBe("b-0f3a9c2e");

    const sent = bridge.buildVersion.mock.calls[0]?.[0];
    expect(sent).not.toHaveProperty("repo");
    expect(sent).not.toHaveProperty("base");
    expect(sent?.branch).toEqual({ mode: "new", name: "flowdeck/fix-login", base: "" });
  });

  const onMainFlowTwoSessions = (): Flow => {
    const withLoose = twoSessions();
    return {
      ...withLoose,
      nodes: withLoose.nodes.filter((node) => node.id !== "loose"),
      containers: withLoose.containers.map((container) => ({
        ...container,
        nodes: container.nodes.filter((id) => id !== "loose"),
      })),
    };
  };
});

describe("the Build dialog on a workspace with no session container", () => {
  const workspaceOnly = (): Flow =>
    flow([trigger("w-start"), output("w-stop")], [thenWire("w-start", "w-stop")], flowSettings, {
      containers: [workspaceContainer(["w-start", "w-stop"])],
    });

  it("builds with no repo and no branch, and sends neither", async () => {
    const { bridge, run } = await setup({ built: workspaceOnly() });
    await run.getState().openBuild({ ...fromCard, buildConfig: {}, variables: [] });
    run.getState().editBuild({ name: "notes" });

    expect(selectCanBuild(run.getState())).toBe(true);
    await expect(run.getState().confirmBuild()).resolves.toBe("b-0f3a9c2e");

    const sent = bridge.buildVersion.mock.calls[0]?.[0];
    expect(sent).not.toHaveProperty("repo");
    expect(sent).not.toHaveProperty("base");
    expect(sent).not.toHaveProperty("branch");
  });
});

describe("the Build dialog's repository", () => {
  const settle = () => new Promise((done) => setTimeout(done, 0));

  const opened = async () => {
    const ready = await setup({ built: configured({ repo: "/a", base: "dev" }) });
    await ready.run.getState().openBuild({
      flowId: "flow-b",
      version: 4,
      buildConfig: { repo: "/a", base: "dev" },
      variables: [],
    });
    ready.bridge.defaultBranch.mockClear();
    return { ...ready, flowBefore: ready.canvas.getState().flow };
  };

  const dialogOf = (run: Awaited<ReturnType<typeof opened>>["run"]) => run.getState().buildDialog;

  it("clears the base at once on a new repository, then starts from that repository's default branch", async () => {
    const { run, bridge, canvas, flowBefore } = await opened();
    const reply = deferred<unknown>();
    bridge.defaultBranch.mockReturnValueOnce(reply.promise);

    run.getState().editBuild({ repo: "/b" });

    expect(dialogOf(run)).toMatchObject({ repo: "/b", base: "" });
    expect(bridge.defaultBranch).toHaveBeenCalledExactlyOnceWith({ repo: "/b" });
    reply.resolve("main");
    await settle();
    expect(dialogOf(run)).toMatchObject({ repo: "/b", base: "main" });
    expect(canvas.getState().flow).toBe(flowBefore);
  });

  it("keeps the base and asks nothing when the same repository is set again", async () => {
    const { run, bridge, canvas, flowBefore } = await opened();

    run.getState().editBuild({ repo: "/a" });
    await settle();

    expect(dialogOf(run)).toMatchObject({ repo: "/a", base: "dev" });
    expect(bridge.defaultBranch).not.toHaveBeenCalled();
    expect(canvas.getState().flow).toBe(flowBefore);
  });

  it("ignores the default branch of a repository that was replaced before it answered", async () => {
    const { run, bridge, canvas, flowBefore } = await opened();
    const forB = deferred<unknown>();
    const forC = deferred<unknown>();
    bridge.defaultBranch.mockReturnValueOnce(forB.promise).mockReturnValueOnce(forC.promise);

    run.getState().editBuild({ repo: "/b" });
    run.getState().editBuild({ repo: "/c" });
    forB.resolve("b-main");
    await settle();

    expect(dialogOf(run)).toMatchObject({ repo: "/c", base: "" });
    forC.resolve("c-main");
    await settle();
    expect(dialogOf(run)).toMatchObject({ repo: "/c", base: "c-main" });
    expect(canvas.getState().flow).toBe(flowBefore);
  });

  it("leaves the base empty when the default branch cannot be read", async () => {
    const { run, bridge, canvas, flowBefore } = await opened();
    bridge.defaultBranch.mockRejectedValueOnce(new Error("/b is not a git repository"));

    run.getState().editBuild({ repo: "/b" });
    await settle();

    expect(dialogOf(run)).toMatchObject({ repo: "/b", base: "" });
    expect(canvas.getState().flow).toBe(flowBefore);
  });

  it("keeps a branch picked before the default branch answered", async () => {
    const { run, bridge, canvas, flowBefore } = await opened();
    const reply = deferred<unknown>();
    bridge.defaultBranch.mockReturnValueOnce(reply.promise);

    run.getState().editBuild({ repo: "/b" });
    run.getState().editBuild({ base: "dev" });
    reply.resolve("main");
    await settle();

    expect(dialogOf(run)).toMatchObject({ repo: "/b", base: "dev" });
    expect(canvas.getState().flow).toBe(flowBefore);
  });
});

describe("the Build dialog's branch", () => {
  const opened = async (
    branches: string[] = ["main", "feat-y", "flowdeck/fix-login"],
    checkedOut: Record<string, string> = { main: "/code/shop" },
  ) => {
    const ready = await setup({ branches, checkedOut, built: configured(shopRepo) });
    await ready.run.getState().openBuild(fromCard);
    return ready;
  };

  const dialogOf = (run: Awaited<ReturnType<typeof opened>>["run"]) => run.getState().buildDialog;

  it("opens on a new branch named by the recommendation for the build name and the repository's local branches", async () => {
    const { run, bridge } = await opened();

    expect(bridge.listBranches).toHaveBeenCalledWith({ repo: "/code/shop" });
    expect(bridge.checkedOutBranches).toHaveBeenCalledWith({ repo: "/code/shop" });
    expect(dialogOf(run)).toMatchObject({
      branchMode: "new",
      branchName: recommendedBranch("", ["main", "feat-y", "flowdeck/fix-login"]),
      branchNameEdited: false,
    });
  });

  it("follows the build name with the recommendation, past a branch that exists", async () => {
    const { run } = await opened();

    run.getState().editBuild({ name: "fix-login" });
    expect(dialogOf(run)?.branchName).toBe("flowdeck/fix-login-2");
    run.getState().editBuild({ name: "fix-signup" });
    expect(dialogOf(run)?.branchName).toBe("flowdeck/fix-signup");
  });

  it.each([
    ["an edited name", "mine"],
    ["a cleared name", ""],
  ])("stops following the build name after %s", async (_case, edited) => {
    const { run } = await opened();
    run.getState().editBuild({ name: "fix-signup" });

    run.getState().editBuild({ branchName: edited });
    run.getState().editBuild({ name: "fix-logout" });

    expect(dialogOf(run)).toMatchObject({ branchName: edited, branchNameEdited: true });
  });

  it("cannot build on a new branch whose name is not a valid branch name", async () => {
    const { run } = await opened();
    run.getState().editBuild({ name: "fix-signup" });
    run.getState().setValue("ticket", "FD-1");
    expect(selectCanBuild(run.getState())).toBe(true);

    run.getState().editBuild({ branchName: "fix..login" });
    expect(selectCanBuild(run.getState())).toBe(false);
    run.getState().editBuild({ branchName: "" });
    expect(selectCanBuild(run.getState())).toBe(false);
    run.getState().editBuild({ branchName: "flowdeck/fix-signup" });
    expect(selectCanBuild(run.getState())).toBe(true);
  });

  it("lists the local branches to build on, each checked-out one disabled with where it is checked out", async () => {
    const { run } = await opened(["main", "feat-y", "feat-z"], {
      main: "/code/shop",
      "feat-z": "/work/feat-z",
    });

    expect(selectExistingBranches(run.getState())).toEqual([
      { name: "main", reason: "Checked out in /code/shop" },
      { name: "feat-y", reason: null },
      { name: "feat-z", reason: "Checked out in /work/feat-z" },
    ]);
  });

  it("cannot build on an existing branch until one that is not checked out is chosen", async () => {
    const { run } = await opened();
    run.getState().editBuild({ name: "fix-signup" });
    run.getState().setValue("ticket", "FD-1");
    const canBuild = () => selectCanBuild(run.getState());

    run.getState().editBuild({ branchMode: "existing" });
    expect(canBuild()).toBe(false);
    run.getState().editBuild({ existingBranch: "main" });
    expect(canBuild()).toBe(false);
    run.getState().editBuild({ existingBranch: "feat-y" });
    expect(canBuild()).toBe(true);
  });

  it("cannot build on an existing branch when every local branch is checked out", async () => {
    const { run } = await opened(["main", "feat-y"], {
      main: "/code/shop",
      "feat-y": "/work/feat-y",
    });
    run.getState().editBuild({ name: "fix-signup", branchMode: "existing" });
    run.getState().setValue("ticket", "FD-1");

    expect(selectExistingBranches(run.getState()).every(({ reason }) => reason !== null)).toBe(
      true,
    );
    expect(selectCanBuild(run.getState())).toBe(false);
  });

  it("builds on the new branch it names, cut from the base", async () => {
    const { run, bridge } = await opened();
    run.getState().editBuild({ name: "fix-signup", base: "dev", branchName: "flowdeck/signup" });
    run.getState().setValue("ticket", "FD-1");

    await run.getState().confirmBuild();

    expect(bridge.buildVersion).toHaveBeenCalledWith(
      expect.objectContaining({
        base: "dev",
        branch: { mode: "new", name: "flowdeck/signup", base: "dev" },
      }),
    );
  });

  it("can build on a free existing branch before the base is known", async () => {
    const { run, bridge } = await opened();
    run.getState().editBuild({
      name: "fix-signup",
      base: "",
      branchMode: "existing",
      existingBranch: "feat-y",
    });
    run.getState().setValue("ticket", "FD-1");

    expect(selectCanBuild(run.getState())).toBe(true);
    await run.getState().confirmBuild();

    expect(bridge.buildVersion).toHaveBeenCalledWith(
      expect.not.objectContaining({ base: expect.anything() }),
    );
  });

  it("builds on the existing branch chosen, still sending the base", async () => {
    const { run, bridge } = await opened();
    run
      .getState()
      .editBuild({ name: "fix-signup", branchMode: "existing", existingBranch: "feat-y" });
    run.getState().setValue("ticket", "FD-1");

    await run.getState().confirmBuild();

    expect(bridge.buildVersion).toHaveBeenCalledWith(
      expect.objectContaining({ base: "main", branch: { mode: "existing", name: "feat-y" } }),
    );
  });

  const settle = () => new Promise((done) => setTimeout(done, 0));

  it("reads the branches of a new repository, dropping the chosen branch, and recommends against them", async () => {
    const { run, bridge } = await opened();
    run
      .getState()
      .editBuild({ name: "fix-login", branchMode: "existing", existingBranch: "feat-y" });
    bridge.listBranches.mockResolvedValueOnce([
      "trunk",
      "flowdeck/fix-login",
      "flowdeck/fix-login-2",
    ]);
    bridge.checkedOutBranches.mockResolvedValueOnce({ trunk: "/code/other" });

    run.getState().editBuild({ repo: "/code/other" });
    expect(dialogOf(run)).toMatchObject({ branches: [], checkedOut: {}, existingBranch: null });
    await settle();

    expect(bridge.listBranches).toHaveBeenLastCalledWith({ repo: "/code/other" });
    expect(bridge.checkedOutBranches).toHaveBeenLastCalledWith({ repo: "/code/other" });
    expect(selectExistingBranches(run.getState())).toEqual([
      { name: "trunk", reason: "Checked out in /code/other" },
      { name: "flowdeck/fix-login", reason: null },
      { name: "flowdeck/fix-login-2", reason: null },
    ]);
    expect(dialogOf(run)?.branchName).toBe("flowdeck/fix-login-3");
  });

  it("ignores the branches of a repository that was replaced before they arrived", async () => {
    const { run, bridge } = await opened();
    const forB = deferred<unknown>();
    bridge.listBranches.mockReturnValueOnce(forB.promise).mockResolvedValueOnce(["c-main"]);

    run.getState().editBuild({ repo: "/b" });
    run.getState().editBuild({ repo: "/c" });
    await settle();
    forB.resolve(["b-main"]);
    await settle();

    expect(dialogOf(run)).toMatchObject({ repo: "/c", branches: ["c-main"] });
  });

  it("opens offering no branches to pick, and the plain recommendation, when the repository's branches cannot be read", async () => {
    const { run, bridge } = await setup({
      branches: ["main", "flowdeck/fix-login"],
      built: configured(shopRepo),
    });
    bridge.checkedOutBranches.mockRejectedValueOnce(
      new Error("/code/shop is not a git repository"),
    );

    await run.getState().openBuild(fromCard);
    run.getState().editBuild({ name: "fix-login" });

    expect(dialogOf(run)).toMatchObject({
      repo: "/code/shop",
      branches: [],
      checkedOut: {},
      branchName: "flowdeck/fix-login",
    });
  });
});

describe("needsSessionSetup", () => {
  it("is true when a problem is about a container's setting", () => {
    expect(
      needsSessionSetup([
        { container: "session-1", field: "repo", text: "Choose the repository." },
      ]),
    ).toBe(true);
  });

  it("is false for a field problem that names no container", () => {
    expect(needsSessionSetup([{ field: "buildConfig.repo", text: "Choose the repository." }])).toBe(
      false,
    );
  });

  it("is false for node problems and for no problems", () => {
    expect(needsSessionSetup([{ node: "P", field: "instructions", text: "Write it." }])).toBe(
      false,
    );
    expect(needsSessionSetup(null)).toBe(false);
  });
});

describe("deleteBuild", () => {
  it("deletes the build by its id and shows nothing kept when nothing was", async () => {
    const { bridge, run } = await setup();

    await expect(run.getState().deleteBuild("b-1")).resolves.toBe(true);

    expect(bridge.deleteBuild).toHaveBeenCalledWith({ buildId: "b-1" });
    expect(run.getState()).toMatchObject({ kept: null, error: null });
  });

  it.each([
    [{ kind: "worktree", path: "/fd/workspaces/b-1/shop" }],
    [{ kind: "branch", branch: "flowdeck/fix-login-b1" }],
    [{ kind: "folder", path: "/elsewhere/builds/oldhash" }],
  ] as const)("holds what it kept, %j, with the build id", async (kept) => {
    const { bridge, run } = await setup();
    bridge.deleteBuild.mockResolvedValueOnce({ ok: true, kept: [kept] });

    await run.getState().deleteBuild("b-1");

    expect(run.getState().kept).toEqual([{ buildId: "b-1", ...kept }]);
  });

  it.each([
    [
      { kind: "worktree", path: "/fd/workspaces/b-1/shop" },
      "The build is deleted. Its worktree held work, so it was kept at /fd/workspaces/b-1/shop",
    ],
    [
      { kind: "branch", branch: "flowdeck/fix-login-b1" },
      "The build is deleted. Its branch flowdeck/fix-login-b1 holds commits, so it was kept.",
    ],
    [
      { kind: "branch", branch: "flowdeck/fix-login-b1", reason: "open-pr" },
      "The build is deleted. Its branch flowdeck/fix-login-b1 was kept: an open pull request uses it.",
    ],
    [
      { kind: "branch", branch: "flowdeck/fix-login-b1", reason: "pr-unknown" },
      "The build is deleted. Its branch flowdeck/fix-login-b1 was kept: its pull request status could not be checked.",
    ],
    [
      {
        kind: "branch",
        branch: "flowdeck/fix-login-b1",
        reason: "remote-moved",
        remotes: ["origin", "mirror"] as string[],
      },
      "The build is deleted. Its branch flowdeck/fix-login-b1 on origin, mirror has work this build didn't make, so it was kept.",
    ],
    [
      { kind: "branch", branch: "flowdeck/fix-login-b1", reason: "remote-delete-failed" },
      "The build is deleted. Its branch flowdeck/fix-login-b1 on GitHub could not be deleted.",
    ],
    [
      { kind: "folder", path: "/elsewhere/builds/oldhash" },
      "The build is deleted. Its folder /elsewhere/builds/oldhash is outside FLOWDECK_HOME, so it was left in place.",
    ],
  ] as const)("words what it kept, %j, by why it was kept", (kept, note) => {
    expect(selectKeptNote({ buildId: "b-1", ...kept })).toBe(note);
  });

  it("words every worktree a delete kept, one note each", async () => {
    const { bridge, run } = await setup();
    bridge.deleteBuild.mockResolvedValueOnce({
      ok: true,
      kept: [
        { kind: "worktree", path: "/fd/workspaces/b-1/sessions/android/android" },
        { kind: "worktree", path: "/fd/workspaces/b-1/sessions/ios/ios" },
      ],
    });

    await run.getState().deleteBuild("b-1");

    expect(selectKeptNotes(run.getState())).toEqual([
      "The build is deleted. Its worktree held work, so it was kept at /fd/workspaces/b-1/sessions/android/android",
      "The build is deleted. Its worktree held work, so it was kept at /fd/workspaces/b-1/sessions/ios/ios",
    ]);
  });

  it("holds the refusal and keeps nothing when the build cannot be deleted", async () => {
    const { bridge, run } = await setup();
    bridge.deleteBuild.mockResolvedValueOnce({ ok: false, message: "A run of b-1 is going" });

    await expect(run.getState().deleteBuild("b-1")).resolves.toBe(false);

    expect(run.getState()).toMatchObject({ kept: null, error: "A run of b-1 is going" });
  });
});

describe("the ⋯ menu", () => {
  it("keeps one menu open at a time, the last one opened, until it is closed", async () => {
    const { run } = await setup();
    expect(run.getState().menuOpen).toBeNull();

    run.getState().openMenu("build:b-1");
    expect(run.getState().menuOpen).toBe("build:b-1");

    run.getState().openMenu("run:run-2");
    expect(run.getState().menuOpen).toBe("run:run-2");

    run.getState().closeMenu();
    expect(run.getState().menuOpen).toBeNull();
  });
});

describe("confirming a delete", () => {
  it("loads what deleting a build would lose into its confirm", async () => {
    const { bridge, run } = await setup();
    bridge.deletePreview.mockResolvedValueOnce({ dirtyWorktree: true, unpushedBranch: false });

    await run.getState().askDelete({ kind: "build", id: "b-1" });

    expect(bridge.deletePreview).toHaveBeenCalledExactlyOnceWith({ buildId: "b-1" });
    expect(run.getState().confirmingDelete).toEqual({
      kind: "build",
      id: "b-1",
      preview: { dirtyWorktree: true, unpushedBranch: false },
    });
  });

  it("opens no confirm for a build whose loss cannot be read, holding the error instead", async () => {
    const { bridge, run } = await setup();
    bridge.deletePreview.mockRejectedValueOnce(new Error("No build b-1"));

    await run.getState().askDelete({ kind: "build", id: "b-1" });

    expect(run.getState().confirmingDelete).toBeNull();
    expect(run.getState().error).toBe("No build b-1");
  });

  it("loads what deleting a pending build would lose into its confirm", async () => {
    const { bridge, run } = await setup();
    bridge.deletePendingPreview.mockResolvedValueOnce({
      dirtyWorktree: false,
      unpushedBranch: true,
    });

    await run.getState().askDelete({ kind: "pending", id: "pb-1" });

    expect(bridge.deletePendingPreview).toHaveBeenCalledExactlyOnceWith({ id: "pb-1" });
    expect(bridge.deletePreview).not.toHaveBeenCalled();
    expect(run.getState().confirmingDelete).toEqual({
      kind: "pending",
      id: "pb-1",
      preview: { dirtyWorktree: false, unpushedBranch: true },
    });
  });

  it("opens no confirm for a pending build whose loss cannot be read, holding the error instead", async () => {
    const { bridge, run } = await setup();
    bridge.deletePendingPreview.mockRejectedValueOnce(new Error("No pending build pb-1"));

    await run.getState().askDelete({ kind: "pending", id: "pb-1" });

    expect(run.getState().confirmingDelete).toBeNull();
    expect(run.getState().error).toBe("No pending build pb-1");
  });

  it.each([
    [{ kind: "run", id: "run-2", from: "runs" }],
    [{ kind: "run", id: "run-2", from: "run-page" }],
  ] as const)("asks to confirm %j without a preview", async (question) => {
    const { bridge, run } = await setup();

    await run.getState().askDelete(question);

    expect(run.getState().confirmingDelete).toEqual(question);
    expect(bridge.deletePreview).not.toHaveBeenCalled();
    expect(bridge.deletePendingPreview).not.toHaveBeenCalled();
  });

  it.each([
    [{ dirtyWorktree: true, unpushedBranch: false }, true],
    [{ dirtyWorktree: false, unpushedBranch: true }, true],
    [{ dirtyWorktree: false, unpushedBranch: false }, false],
  ] as const)("warns a build or pending delete loses work for %j: %s", (preview, warns) => {
    expect(losesWork({ kind: "build", id: "b-1", preview })).toBe(warns);
    expect(losesWork({ kind: "pending", id: "pb-1", preview })).toBe(warns);
  });

  it("lists every worktree a build delete would remove, flagging the one that loses work", async () => {
    const { bridge, run } = await setup();
    bridge.deletePreview.mockResolvedValueOnce({
      dirtyWorktree: true,
      unpushedBranch: false,
      worktrees: [
        {
          path: "/fd/workspaces/b-1/sessions/android/android",
          branch: "flowdeck/fix-login-android",
          dirtyWorktree: true,
          unpushedBranch: false,
        },
        {
          path: "/fd/workspaces/b-1/sessions/ios/ios",
          branch: "flowdeck/fix-login-ios",
          dirtyWorktree: false,
          unpushedBranch: false,
        },
      ],
    });

    await run.getState().askDelete({ kind: "build", id: "b-1" });
    const question = run.getState().confirmingDelete;

    expect(question === null ? null : selectDeleteWorktrees(question)).toEqual([
      {
        path: "/fd/workspaces/b-1/sessions/android/android",
        branch: "flowdeck/fix-login-android",
        losesWork: true,
      },
      {
        path: "/fd/workspaces/b-1/sessions/ios/ios",
        branch: "flowdeck/fix-login-ios",
        losesWork: false,
      },
    ]);
  });

  it("lists no worktree for a run delete", () => {
    expect(selectDeleteWorktrees({ kind: "run", id: "run-2", from: "runs" })).toEqual([]);
  });

  it("never warns a run delete loses work", () => {
    expect(losesWork({ kind: "run", id: "run-2", from: "runs" })).toBe(false);
  });

  it("cancel clears the confirm and deletes nothing", async () => {
    const { bridge, run } = await setup();
    await run.getState().askDelete({ kind: "build", id: "b-1" });

    run.getState().cancelDelete();

    expect(run.getState().confirmingDelete).toBeNull();
    expect(bridge.deleteBuild).not.toHaveBeenCalled();
    expect(bridge.deleteRun).not.toHaveBeenCalled();
    expect(bridge.deletePendingBuild).not.toHaveBeenCalled();
  });
});

describe("deleteRun", () => {
  it("deletes the run by its id", async () => {
    const { bridge, run } = await setup();

    await expect(run.getState().deleteRun("run-1")).resolves.toBe(true);

    expect(bridge.deleteRun).toHaveBeenCalledExactlyOnceWith({ runId: "run-1" });
    expect(run.getState().error).toBeNull();
  });

  it("answers that nothing was deleted and holds the engine's refusal as the error", async () => {
    const { bridge, run } = await setup();
    bridge.deleteRun.mockRejectedValueOnce(new Error("Unknown run run-1"));

    await expect(run.getState().deleteRun("run-1")).resolves.toBe(false);

    expect(run.getState().error).toBe("Unknown run run-1");
  });
});

describe("deletePendingBuild", () => {
  it("deletes the build that never finished by its id and answers that it did", async () => {
    const { bridge, run } = await setup();

    await expect(run.getState().deletePendingBuild("pb-1")).resolves.toBe(true);

    expect(bridge.deletePendingBuild).toHaveBeenCalledExactlyOnceWith({ id: "pb-1" });
    expect(run.getState().error).toBeNull();
  });

  it("answers that nothing was deleted and holds the engine's refusal as the error", async () => {
    const { bridge, run } = await setup();
    bridge.deletePendingBuild.mockRejectedValueOnce(new Error("Unknown pending build pb-1"));

    await expect(run.getState().deletePendingBuild("pb-1")).resolves.toBe(false);

    expect(run.getState().error).toBe("Unknown pending build pb-1");
  });
});

describe("controls", () => {
  it("stops an interrupted run, with no live snapshot of it", async () => {
    const { bridge, run } = await setup();

    await run.getState().stop("run-interrupted");

    expect(bridge.stopRun).toHaveBeenCalledWith({ runId: "run-interrupted" });
    expect(run.getState().error).toBeNull();
  });
});

describe("the Build dialog for a host that uses libraries", () => {
  const library = (id: string, label: string) => ({
    id,
    type: "library",
    label,
    position: { x: 0, y: 0 },
    settings: { libraryId: "f-review", label, overrides: {} },
  });

  const host = (): Flow =>
    onMainFlow(
      [
        agent("plan", { settings: { instructions: "Say {{ticket}}." } }),
        library("lib-1", "android-app"),
      ],
      [thenWire("plan", "lib-1")],
    );

  const expandedWith = (names: string[], paths: string[]) => () => {
    const uses = names.map((name, index) =>
      agent(`use-${index}`, { settings: { instructions: `Check {{${name}}}.` } }),
    );
    return {
      flow: onMainFlow(
        uses,
        uses.slice(1).map((use, index) => thenWire(uses[index]?.id ?? "", use.id)),
      ),
      uses: paths.map((path) => ({ path, name: "Android library", kind: "node-library" })),
    };
  };

  it("asks for the canvas flow's expansion and lists its variables grouped by use", async () => {
    const { bridge, canvas, run } = await setup({
      latest: host(),
      expanded: () => ({
        flow: onMainFlow(
          [
            agent("plan", { settings: { instructions: "Say {{ticket}}." } }),
            branch("android-app.decide", "android-app.isFullScan"),
          ],
          [thenWire("plan", "android-app.decide")],
        ),
        uses: [{ path: "android-app", name: "Android library", kind: "node-library" }],
      }),
    });

    await run.getState().openBuild();

    expect(bridge.expandFlow).toHaveBeenCalledWith({ flow: canvas.getState().flow });
    expect(run.getState().buildDialog?.variables).toEqual([
      {
        name: "android-app.isFullScan",
        kind: "yes-no",
        nodeIds: ["android-app.decide"],
        group: { path: "android-app", name: "Android library" },
      },
      { name: "ticket", kind: "text", nodeIds: ["plan"] },
    ]);
    expect(run.getState().buildDialog?.values).toEqual({ "android-app.isFullScan": false });
    expect(run.getState().buildDialog?.problem).toBeNull();
  });

  it("lists a yes/no variable a library sends up in the unheaded group, beside the host's own", async () => {
    const { run } = await setup({
      latest: host(),
      expanded: () => ({
        flow: onMainFlow(
          [
            agent("plan", { settings: { instructions: "Say {{ticket}}." } }),
            branch("android-app.decide", "approved"),
          ],
          [thenWire("plan", "android-app.decide")],
        ),
        uses: [{ path: "android-app", name: "Android library", kind: "node-library" }],
      }),
    });

    await run.getState().openBuild();

    const groups = variableGroups(run.getState().buildDialog?.variables ?? []);
    expect(
      groups.map(({ heading, variables }) => [heading, variables.map(({ name }) => name)]),
    ).toEqual([[null, ["approved", "ticket"]]]);
    expect(run.getState().buildDialog?.values).toEqual({ approved: false });
  });

  it("does not ask a variable an Agent defines before its Branch", async () => {
    const expanded = onMainFlow(
      [
        agent("android-app.review", {
          settings: {
            produces: [{ variable: "android-app.approved", yesIf: "green", noIf: "red" }],
          },
        }),
        branch("android-app.decide", "android-app.approved"),
        branch("own", "ship"),
      ],
      [thenWire("android-app.review", "android-app.decide"), thenWire("android-app.decide", "own")],
    );
    const { run } = await setup({
      latest: host(),
      expanded: () => ({
        flow: expanded,
        uses: [{ path: "android-app", name: "Android library", kind: "node-library" }],
      }),
    });

    await run.getState().openBuild();

    expect(run.getState().buildDialog?.variables.map(({ name }) => name)).toEqual(["ship"]);
    expect(run.getState().buildDialog?.variables).toEqual(
      blueprintVariables(expanded, unknownLibraries).toAsk,
    );
    expect(run.getState().buildDialog?.values).toEqual({ ship: false });
  });

  it("refuses to build, naming the problem, when the expansion fails", async () => {
    const { run } = await setup({
      latest: host(),
      expanded: () => ({ problem: "android-app names a library that does not exist" }),
    });

    await run.getState().openBuild();

    expect(run.getState().buildDialog?.problem).toBe(
      "android-app names a library that does not exist",
    );
    expect(selectBuildRefusal(run.getState())).toBe(
      "android-app names a library that does not exist",
    );
    run.getState().editBuild({ name: "x" });
    expect(selectCanBuild(run.getState())).toBe(false);
  });

  it("targets the sessions of the expanded version, the library's sessions too", async () => {
    const ownSession = flow(
      [trigger("s"), agent("a"), output("t"), library("lib-1", "ios-app")],
      [thenWire("s", "a"), thenWire("a", "t")],
      flowSettings,
      { containers: [sessionContainer(["s", "a", "t"], { repo: "/code/shop", branch: "dev" })] },
    );
    const withLibrarySession = flow(
      [trigger("s"), agent("a"), output("t"), trigger("i-s"), output("i-t")],
      [thenWire("s", "a"), thenWire("a", "t"), thenWire("i-s", "i-t")],
      flowSettings,
      {
        containers: [
          sessionContainer(["s", "a", "t"], { repo: "/code/shop", branch: "dev" }),
          sessionContainer(["i-s", "i-t"], {
            id: "ios-app-session-1",
            name: "ios-app-ios",
            repo: "/code/ios",
            branch: "main",
          }),
        ],
      },
    );
    const { run } = await setup({
      built: ownSession,
      expanded: () => ({
        flow: withLibrarySession,
        uses: [{ path: "ios-app", name: "iOS library", kind: "session-library" }],
      }),
    });

    await run.getState().openBuild(fromCard);

    expect(run.getState().buildDialog?.target).toEqual({
      repoOverride: false,
      existingBranch: false,
      branch: true,
      sessions: [
        { name: "main", repo: "/code/shop", branch: "dev" },
        { name: "ios-app-ios", repo: "/code/ios", branch: "main" },
      ],
    });
  });

  describe("whose only session comes from a session library", () => {
    const workspaceHost = (): Flow =>
      flow(
        [trigger("w-start"), output("w-stop"), library("lib-1", "android-app")],
        [thenWire("w-start", "w-stop")],
        flowSettings,
        { containers: [workspaceContainer(["w-start", "w-stop"])] },
      );
    const expandedHost = (): Flow =>
      flow(
        [trigger("w-start"), output("w-stop"), trigger("a-s"), output("a-t")],
        [thenWire("w-start", "w-stop"), thenWire("a-s", "a-t")],
        flowSettings,
        {
          containers: [
            workspaceContainer(["w-start", "w-stop"]),
            sessionContainer(["a-s", "a-t"], {
              id: "android-app-session-1",
              name: "android-app-android",
              repo: "/code/android",
              branch: "mc-branch",
            }),
          ],
        },
      );
    const opened = async () => {
      const ready = await setup({
        built: workspaceHost(),
        expanded: () => ({
          flow: expandedHost(),
          uses: [{ path: "android-app", name: "Android", kind: "session-library" }],
        }),
      });
      await ready.run
        .getState()
        .openBuild({ flowId: "flow-b", version: 4, buildConfig: {}, variables: [] });
      return ready;
    };

    const nodeLibrary = library("lib-2", "review");
    const withLooseNodes = (): Flow =>
      flow(
        [
          trigger("w-start"),
          output("w-stop"),
          library("lib-1", "android-app"),
          { ...nodeLibrary, settings: { ...nodeLibrary.settings, libraryId: "f-nodes" } },
          agent("loose"),
        ],
        [thenWire("w-start", "w-stop")],
        flowSettings,
        { containers: [workspaceContainer(["w-start", "w-stop"])] },
      );

    it.each([
      ["a loose Agent", "loose", true],
      ["a loose node library", "lib-2", true],
      ["a loose session library", "lib-1", false],
    ])("lists %s as ignored by its library kind", async (_, id, listed) => {
      const { run } = await setup({
        built: withLooseNodes(),
        expanded: () => ({
          flow: expandedHost(),
          uses: [
            { path: "android-app", name: "Android", kind: "session-library" },
            { path: "review", name: "Review", kind: "node-library" },
          ],
        }),
      });

      await run
        .getState()
        .openBuild({ flowId: "flow-b", version: 4, buildConfig: {}, variables: [] });

      const ignored = run.getState().buildDialog?.ignored.map((node) => node.id) ?? [];
      expect(ignored.includes(id)).toBe(listed);
    });

    it("prefills the library session's repo and its override branch as the base", async () => {
      const { bridge, run } = await opened();

      expect(bridge.defaultBranch).not.toHaveBeenCalled();
      expect(run.getState().buildDialog).toMatchObject({
        repo: "/code/android",
        base: "mc-branch",
      });
    });

    it("builds from the override branch unless another base is typed", async () => {
      const { bridge, run } = await opened();
      run.getState().editBuild({ name: "fix-login" });
      await run.getState().confirmBuild();

      expect(bridge.buildVersion.mock.calls[0]?.[0]).toMatchObject({
        repo: "/code/android",
        base: "mc-branch",
        branch: { mode: "new", name: "flowdeck/fix-login", base: "mc-branch" },
      });

      await run
        .getState()
        .openBuild({ flowId: "flow-b", version: 4, buildConfig: {}, variables: [] });
      run.getState().editBuild({ name: "fix-login", base: "dev" });
      await run.getState().confirmBuild();

      expect(bridge.buildVersion.mock.calls[1]?.[0]).toMatchObject({
        base: "dev",
        branch: { mode: "new", name: "flowdeck/fix-login", base: "dev" },
      });
    });
  });

  it("refuses to build when the expansion answer cannot be read", async () => {
    const { run } = await setup({ latest: host(), expanded: () => null });

    await run.getState().openBuild();

    expect(run.getState().buildDialog?.problem).toBe("The libraries could not be expanded");
  });

  it("keeps the two uses of one library apart, each with its own field (AT-7)", async () => {
    const { run } = await setup({
      latest: host(),
      expanded: expandedWith(
        ["android-app.isFullScan", "android-app-2.isFullScan"],
        ["android-app", "android-app-2"],
      ),
    });

    await run.getState().openBuild();

    const groups = variableGroups(run.getState().buildDialog?.variables ?? []);
    expect(
      groups.map(({ path, heading, variables }) => ({
        path,
        heading,
        names: variables.map(({ name }) => name),
      })),
    ).toEqual([
      { path: null, heading: null, names: [] },
      {
        path: "android-app",
        heading: "android-app · Android library",
        names: ["android-app.isFullScan"],
      },
      {
        path: "android-app-2",
        heading: "android-app-2 · Android library",
        names: ["android-app-2.isFullScan"],
      },
    ]);
  });
});

describe("variableGroups", () => {
  const own = { name: "ticket", kind: "text" as const, nodeIds: ["plan"] as [string] };
  const used = (name: string, path: string) => ({
    name,
    kind: "yes-no" as const,
    nodeIds: ["n"] as [string],
    group: { path, name: "Android library" },
  });

  it("puts the host's own variables first, then one group per use ordered by its path", () => {
    expect(variableGroups([used("b.x", "b"), own, used("a.y", "a"), used("b.z", "b")])).toEqual([
      { path: null, heading: null, variables: [own] },
      { path: "a", heading: "a · Android library", variables: [used("a.y", "a")] },
      {
        path: "b",
        heading: "b · Android library",
        variables: [used("b.x", "b"), used("b.z", "b")],
      },
    ]);
  });

  it("has only the host's group when no library is used", () => {
    expect(variableGroups([own])).toEqual([{ path: null, heading: null, variables: [own] }]);
  });
});

describe("following runs from disk", () => {
  const runId = "0f3a9c2e-1111-2222-3333-444455556666/FD-2";
  const otherRunId = "0f3a9c2e-1111-2222-3333-444455556666/FD-1";

  const detail = (status: "running" | "stopped", done: readonly string[] = []) => ({
    status,
    brief: "FD-2 Fix the login",
    sessionId: "s-2",
    resumeCommand: "cd /fd/workspaces/0f3a9c2e && claude --resume s-2",
    events: done.map((node, n) => ({
      at: `2026-12-03T10:00:0${n}Z`,
      event: "PostToolUse",
      sessionId: "s-2",
      payload: { tool_name: "Agent", tool_input: { prompt: `NODE ${node}\nGo` } },
    })),
    steps: [
      { node: "plan", state: done.includes("plan") ? "done" : "next" },
      { node: "build", state: done.includes("plan") ? "next" : "waiting" },
    ],
    sessions: [],
  });

  const summary = (ticket: string, status: "running" | "stopped" | "done") => ({
    id: `0f3a9c2e-1111-2222-3333-444455556666/${ticket}`,
    buildName: "fix-login",
    ticket,
    status,
    step: null,
  });

  const following = async (lists: unknown[] = [[summary("FD-2", "running")]]) => {
    const made = await setup();
    let runStateListener: (value: unknown) => void = () => undefined;
    let runsChanged: () => void = () => undefined;
    const answers = [...lists];
    const added = {
      followRun: vi.fn<(payload: { runId: string }) => Promise<unknown>>(async () => null),
      unfollowRun: vi.fn<(payload: { runId: string }) => Promise<unknown>>(async () => null),
      followRuns: vi.fn(async () => null),
      unfollowRuns: vi.fn(async () => null),
      listRuns: vi.fn(async () => (answers.length > 1 ? answers.shift() : answers[0])),
      loadRun: vi.fn<(payload: { runId: string }) => Promise<unknown>>(async () =>
        detail("running"),
      ),
      onRunsChanged: vi.fn((listener: () => void) => {
        runsChanged = listener;
        return () => {};
      }),
      onRunState: vi.fn((listener: (value: unknown) => void) => {
        runStateListener = listener;
        return () => {};
      }),
    };
    Object.assign(made.bridge, added);
    await made.run.getState().connect();
    return {
      ...made,
      added,
      pushRunState: (value: unknown) => runStateListener(value),
      changeRuns: () => runsChanged(),
    };
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("follows a run while it is open: loads it, follows it, and unfollows it on leaving", async () => {
    const { run, added } = await following();

    const leave = run.getState().watchRun(runId);
    await settle();

    expect(added.loadRun).toHaveBeenCalledWith({ runId });
    expect(added.followRun).toHaveBeenCalledWith({ runId });
    expect(added.unfollowRun).not.toHaveBeenCalled();
    expect(run.getState().runDetails[runId]).toEqual(detail("running"));

    leave();

    expect(added.unfollowRun).toHaveBeenCalledWith({ runId });
  });

  it("replaces the open run's steps, events and status with each run-state push for it", async () => {
    const { run, pushRunState } = await following();
    run.getState().watchRun(runId);
    await settle();

    pushRunState({ runId, ...detail("stopped", ["plan"]) });

    expect(run.getState().runDetails[runId]).toMatchObject(detail("stopped", ["plan"]));
    expect(run.getState().runDetails[otherRunId]).toBeUndefined();
  });

  it("ignores a run-state push that is not a run detail", async () => {
    const { run, pushRunState } = await following();
    run.getState().watchRun(runId);
    await settle();

    pushRunState({ runId, status: "sideways", steps: "none" });

    expect(run.getState().runDetails[runId]).toEqual(detail("running"));
  });

  it("follows the runs list while it is open, and unfollows it on leaving", async () => {
    const { run, added } = await following();

    const leave = run.getState().watchRuns();
    await settle();

    expect(added.followRuns).toHaveBeenCalledTimes(1);
    expect(added.listRuns).toHaveBeenCalledTimes(1);
    expect(run.getState().runs).toEqual([summary("FD-2", "running")]);
    expect(added.unfollowRuns).not.toHaveBeenCalled();

    leave();

    expect(added.unfollowRuns).toHaveBeenCalledTimes(1);
  });

  it("reloads the runs list on each runs-changed push", async () => {
    const { run, added, changeRuns } = await following([
      [summary("FD-2", "running")],
      [summary("FD-2", "stopped"), summary("FD-3", "running")],
    ]);
    run.getState().watchRuns();
    await settle();

    changeRuns();
    await settle();

    expect(added.listRuns).toHaveBeenCalledTimes(2);
    expect(run.getState().runs).toEqual([summary("FD-2", "stopped"), summary("FD-3", "running")]);
  });

  it("keeps following the runs list app-wide after a page that watched it leaves", async () => {
    const { run, added } = await following();

    const leaveApp = run.getState().watchRuns();
    const leavePage = run.getState().watchRuns();
    await settle();
    leavePage();

    expect(added.followRuns).toHaveBeenCalledTimes(1);
    expect(added.unfollowRuns).not.toHaveBeenCalled();

    leaveApp();

    expect(added.unfollowRuns).toHaveBeenCalledTimes(1);
  });

  it("counts the running runs and picks the one that started last, from the disk run summaries", async () => {
    const { run, changeRuns } = await following([
      [summary("FD-1", "running"), summary("FD-2", "done")],
      [summary("FD-3", "running"), summary("FD-1", "running"), summary("FD-2", "done")],
      [summary("FD-3", "stopped"), summary("FD-1", "running")],
      [summary("FD-1", "done")],
    ]);
    const live = () => selectLiveRun(run.getState())?.ticket ?? null;
    run.getState().watchRuns();
    await settle();

    expect(selectRunningCount(run.getState())).toBe(1);
    expect(live()).toBe("FD-1");

    changeRuns();
    await settle();

    expect(selectRunningCount(run.getState())).toBe(2);
    expect(live()).toBe("FD-3");

    changeRuns();
    await settle();

    expect(selectRunningCount(run.getState())).toBe(1);
    expect(live()).toBe("FD-1");

    changeRuns();
    await settle();

    expect(selectRunningCount(run.getState())).toBe(0);
    expect(live()).toBeNull();
  });

  const refusedDelete = async (lists?: unknown[]) => {
    const made = await following(lists);
    made.bridge.deleteRun.mockRejectedValueOnce(
      new Error("Run FD-2 is in progress; stop it before deleting"),
    );
    return made;
  };

  it("keeps a refused run delete's error while the run stays open and running", async () => {
    const { run, pushRunState } = await refusedDelete();
    run.getState().watchRun(runId);
    await settle();

    await run.getState().deleteRun(runId);
    pushRunState({ runId, ...detail("running") });

    expect(run.getState().error).toBe("Run FD-2 is in progress; stop it before deleting");
  });

  it("clears a refused run delete's error on leaving the run page", async () => {
    const { run } = await refusedDelete();
    const leave = run.getState().watchRun(runId);
    await settle();

    await run.getState().deleteRun(runId);
    leave();

    expect(run.getState().error).toBeNull();
  });

  it("clears a refused run delete's error on leaving the runs list", async () => {
    const { run } = await refusedDelete();
    run.getState().watchRuns();
    const leavePage = run.getState().watchRuns();
    await settle();

    await run.getState().deleteRun(runId);
    leavePage();

    expect(run.getState().error).toBeNull();
  });

  it("clears a refused run delete's error once the run's push says it is no longer running", async () => {
    const { run, pushRunState } = await refusedDelete();
    run.getState().watchRun(runId);
    await settle();

    await run.getState().deleteRun(runId);
    pushRunState({ runId, ...detail("stopped") });

    expect(run.getState().error).toBeNull();
  });

  it("clears a refused run delete's error once the runs list shows it no longer running", async () => {
    const { run, changeRuns } = await refusedDelete([
      [summary("FD-2", "running")],
      [summary("FD-2", "running")],
      [summary("FD-2", "stopped")],
    ]);
    run.getState().watchRuns();
    await settle();
    await run.getState().deleteRun(runId);

    changeRuns();
    await settle();

    expect(run.getState().error).toBe("Run FD-2 is in progress; stop it before deleting");

    changeRuns();
    await settle();

    expect(run.getState().error).toBeNull();
  });

  it("leaves an error that replaced the refused run delete's error", async () => {
    const { run, bridge } = await refusedDelete();
    const leave = run.getState().watchRun(runId);
    await settle();
    await run.getState().deleteRun(runId);
    bridge.stopRun.mockRejectedValueOnce(new Error("Run FD-2 is not in progress"));
    await run.getState().stop(runId);

    leave();

    expect(run.getState().error).toBe("Run FD-2 is not in progress");
  });

  it("follows nothing until a run or the runs list is opened", async () => {
    const { added } = await following();

    expect(added.followRun).not.toHaveBeenCalled();
    expect(added.followRuns).not.toHaveBeenCalled();
  });

  it("stops a run through stop-run and shows the refusal's text", async () => {
    const { bridge, run } = await following();
    bridge.stopRun.mockRejectedValueOnce(new Error("Run FD-1 is not in progress"));

    await run.getState().stop(otherRunId);

    expect(bridge.stopRun).toHaveBeenCalledWith({ runId: otherRunId });
    expect(run.getState().error).toBe("Run FD-1 is not in progress");
  });
});
