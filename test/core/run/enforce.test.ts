import { describe, expect, it } from "vitest";
import { flowData, type FlowData } from "../../../src/core/compiler/flow-data.js";
import { lower } from "../../../src/core/compiler/lower.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import {
  afterStep,
  answerOf,
  decide,
  endContainer,
  firstSteps,
  nextSteps,
  openLoop,
  reachedStop,
  type EnforceContext,
  type WorkspaceCall,
} from "../../../src/core/run/enforce.js";
import { containerStartLine } from "../../../src/core/compiler/flowdeck-plugin.js";
import {
  loopRoundLine,
  resumeCommand,
  type EventLine,
  type LoopDecision,
  type RunState,
} from "../../../src/core/run/run-folder.js";
import { branchingWorkflow, sessionsWorkflow, wire } from "../../fixtures/flow-builders.js";

const ws = "/fd/workspaces/b1";

const dataOf = (input: Flow): FlowData =>
  flowData(input, lower(input, { name: "fix-login" }).manifest);

const chained = (): FlowData => {
  const base = sessionsWorkflow(
    [
      { name: "main", repo: "/work/repo", branch: "main", members: ["Plan", "Build"] },
      { name: "web", repo: "/work/web", branch: "main" },
    ],
    { workspace: ["Scout"] },
  );
  return dataOf(
    parseFlow({
      ...base,
      wires: [
        ...base.wires.filter((each) => each.from.node !== "workspace-1"),
        wire("workspace-1", "flow-out", "session-1", "flow-in"),
        wire("session-1", "flow-out", "session-2", "flow-in"),
        wire("session-2", "flow-out", "canvas-stop", "in"),
      ],
    }),
  );
};

const branching = (): FlowData => dataOf(branchingWorkflow());

const sorted = (values: readonly string[]) => [...values].sort();

const running = (frontier: string[], patch: Partial<RunState> = {}): RunState => ({
  ticket: "FD-12",
  brief: "Fix FD-12 login",
  repo: "/work/repo",
  branch: "feature/x",
  worktree: `${ws}/main`,
  step: null,
  sessionName: null,
  sessionId: "s-hub",
  status: "running",
  frontier,
  branches: { main: "feature/x", web: "feature/y" },
  retries: {},
  failed: null,
  sessions: { main: { name: "fd-b1-main", sessionId: "s-main" } },
  ...patch,
});

const dispatch = (node: string, sessionId = "s-main"): WorkspaceCall => ({
  tool: "Agent",
  prompt: `NODE ${node}\nDo the step.`,
  inSubagent: false,
  sessionId,
});

const context = (patch: Partial<EnforceContext> = {}): EnforceContext => ({
  ws,
  stopped: false,
  place: { cwd: `${ws}/main`, branch: "feature/x" },
  ...patch,
});

describe("firstSteps", () => {
  it("opens at the first Agent reachable from the canvas Start", () => {
    expect(firstSteps(chained())).toEqual(["workspace-1-scout"]);
  });
});

describe("nextSteps", () => {
  it("hands the first Agent over to the next Agent of its container", () => {
    expect(nextSteps(chained(), "session-1-plan")).toEqual(["session-1-build"]);
  });

  it("hands the workspace's last Agent over to the first Agents of the next container", () => {
    expect(nextSteps(chained(), "workspace-1-scout")).toEqual(["session-1-plan"]);
  });

  it("hands nothing on past a session container's last Agent, which its finished report hands on", () => {
    expect(nextSteps(chained(), "session-1-build")).toEqual([]);
  });

  it("stops at the Gate of a session container holding only a Gate, whose session asks it", () => {
    const flow: FlowData = {
      start: ["workspace"],
      containers: [
        { slug: "workspace", kind: "workspace", worktree: null, next: ["gates"] },
        { slug: "gates", kind: "session", worktree: "gates", next: ["beta"] },
        { slug: "beta", kind: "session", worktree: "beta", next: ["stop"] },
      ],
      steps: [
        { node: "w1", type: "agent", label: "w1", container: "workspace", parent: null, next: [] },
        { node: "g", type: "gate", label: "g", container: "gates", parent: null, next: [] },
        { node: "b1", type: "agent", label: "b1", container: "beta", parent: null, next: [] },
      ],
      loops: [],
      retries: 2,
    };

    expect(nextSteps(flow, "w1")).toEqual(["g"]);
  });

  it("ends at the canvas Stop with no step left", () => {
    expect(nextSteps(chained(), "session-2-plan")).toEqual([]);
  });

  it("walks through a Loop, a Branch and a Fork to every Agent they can reach", () => {
    expect(sorted(nextSteps(branching(), "p"))).toEqual(["h", "la", "x", "y"]);
  });

  it("hands a Loop body's last Agent back to the body entry and on to the Agents after the Loop", () => {
    expect(sorted(nextSteps(branching(), "la"))).toEqual(["h", "la", "x", "y"]);
  });
});

describe("decide", () => {
  describe("with no run open", () => {
    it.each<WorkspaceCall>([
      { tool: "Agent", prompt: "Look around", inSubagent: false },
      { tool: "Bash", inSubagent: false },
      { tool: "Edit", inSubagent: true },
    ])("allows %j", (call) => {
      expect(decide(chained(), undefined, call, context()).kind).toBe("allow");
    });
  });

  describe("a step dispatch", () => {
    it("is denied when its prompt does not start with NODE <id>", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        { tool: "Agent", prompt: "Plan the work\nNODE session-1-plan", inSubagent: false },
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("NODE ");
    });

    it("is denied for a node the flow does not have, naming it", () => {
      const decision = decide(chained(), running(["session-1-plan"]), dispatch("nope"), context());

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("nope");
    });

    it("is allowed for a step in the frontier", () => {
      expect(
        decide(chained(), running(["session-1-plan"]), dispatch("session-1-plan"), context()).kind,
      ).toBe("allow");
    });

    it("is denied out of order, naming the step and the steps allowed next", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        dispatch("session-1-build"),
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("session-1-build");
      expect(decision.reason).toContain("session-1-plan");
      expect(decision.reason).toContain("Plan");
    });

    it("is denied while the run has failed, naming the failed step", () => {
      const decision = decide(
        chained(),
        running(["session-1-build"], { status: "failed", failed: "session-1-plan" }),
        dispatch("session-1-build"),
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("session-1-plan");
    });
  });

  describe("retries", () => {
    const flow = chained();
    const retried = (state: RunState) => decide(flow, state, dispatch("session-1-plan"), context());

    it("denies a step that ended well as not next, without failing the run", () => {
      const ended = afterStep(flow, running(["session-1-plan"]), {
        node: "session-1-plan",
        ok: true,
      });

      const again = retried(ended);

      expect(again.kind).toBe("deny");
      expect(again.reason).toContain("session-1-build");
      expect(again.state).toMatchObject({ status: "running", retries: {} });
    });

    it("denies the fourth try after three failures in a row and fails the run", () => {
      let state = running(["session-1-plan"]);
      const kinds: string[] = [];
      for (let round = 0; round < 4; round += 1) {
        const decision = retried(state);
        kinds.push(decision.kind);
        state = afterStep(flow, decision.state as RunState, {
          node: "session-1-plan",
          ok: false,
        });
      }

      expect(kinds).toEqual(["allow", "allow", "allow", "deny"]);
      expect(state).toMatchObject({ status: "failed", failed: "session-1-plan" });
    });

    it("hands a step that failed and then ended well over to the next step", () => {
      const failed = afterStep(flow, running(["session-1-plan"]), {
        node: "session-1-plan",
        ok: false,
      });
      const retry = retried(failed);
      expect(retry.kind).toBe("allow");

      const ended = afterStep(flow, retry.state as RunState, { node: "session-1-plan", ok: true });

      expect(ended.retries).toEqual({});
      expect(decide(flow, ended, dispatch("session-1-build"), context()).kind).toBe("allow");
    });

    it("never counts a Loop round as a retry", () => {
      const loopFlow = branching();
      let state = afterStep(loopFlow, running(["p"]), { node: "p", ok: true });
      for (let round = 0; round < 5; round += 1) {
        const decision = decide(loopFlow, state, dispatch("la"), context());
        expect(decision.kind).toBe("allow");
        expect(decision.state?.retries["la"] ?? 0).toBe(0);
        state = afterStep(loopFlow, decision.state as RunState, { node: "la", ok: true });
      }
    });
  });

  describe("a failed run", () => {
    const failedAt = (frontier: string[]) =>
      running(frontier, { status: "failed", failed: "session-1-plan" });

    it.each([
      ["the hub", "the user", "workspace-1-scout", "s-hub"],
      ["a container's session", "the workspace session", "session-2-plan", "s-main"],
    ])("tells %s to tell %s once the run has failed", (_who, audience, node, sessionId) => {
      const decision = decide(chained(), failedAt([node]), dispatch(node, sessionId), context());

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toBe(
        `Run FD-12 failed at step session-1-plan; stop and tell ${audience}`,
      );
    });

    it.each([
      ["the hub", "the user", "workspace-1-scout", "s-hub"],
      ["a container's session", "the workspace session", "session-1-plan", "s-main"],
    ])("tells %s to tell %s when a step's retries run out", (_who, audience, node, sessionId) => {
      const decision = decide(
        chained(),
        running([node], { step: node, failed: node, retries: { [node]: 3 } }),
        dispatch(node, sessionId),
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.state).toMatchObject({ status: "failed", failed: node });
      expect(decision.reason).toBe(
        `Step ${node} failed 4 times in a row; run FD-12 has failed; stop and tell ${audience}`,
      );
    });
  });

  describe("a stopped run", () => {
    const stopped = context({ stopped: true });

    it("denies a step dispatch, naming the run", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        dispatch("session-1-plan"),
        stopped,
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("FD-12");
    });

    it("denies a call made inside a subagent, naming the run", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        { tool: "Bash", inSubagent: true },
        stopped,
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("FD-12");
    });

    it("tells the hub to tell the user", () => {
      const decision = decide(
        chained(),
        running(["workspace-1-scout"]),
        dispatch("workspace-1-scout", "s-hub"),
        stopped,
      );

      expect(decision.reason).toContain("tell the user");
      expect(decision.reason).not.toContain("workspace session");
    });

    it.each<WorkspaceCall>([
      dispatch("session-1-plan"),
      { tool: "Bash", inSubagent: true, sessionId: "s-main" },
    ])(
      "tells a container's session to tell the workspace session, not the user, for %j",
      (call) => {
        const decision = decide(chained(), running(["session-1-plan"]), call, stopped);

        expect(decision.kind).toBe("deny");
        expect(decision.reason).toContain("tell the workspace session");
        expect(decision.reason).not.toContain("the user");
      },
    );

    it("allows a main-session Bash call", () => {
      expect(
        decide(chained(), running(["session-1-plan"]), { tool: "Bash", inSubagent: false }, stopped)
          .kind,
      ).toBe("allow");
    });

    it.each<WorkspaceCall>([
      dispatch("session-1-plan"),
      { tool: "Bash", inSubagent: true, sessionId: "s-main" },
    ])("records the denied container as parked, once, for %j", (call) => {
      const decision = decide(chained(), running(["session-1-plan"]), call, stopped);

      expect(decision.state?.parked).toEqual(["main"]);
      const again = decide(chained(), decision.state as RunState, call, stopped);
      expect(again.state).toBe(decision.state);
    });

    it("parks nothing when it denies the hub", () => {
      const state = running(["workspace-1-scout"]);

      const decision = decide(chained(), state, dispatch("workspace-1-scout", "s-hub"), stopped);

      expect(decision.kind).toBe("deny");
      expect(decision.state).toBe(state);
    });
  });

  describe("the worktree and branch of a session-container step", () => {
    it("denies a dispatch from the wrong folder and branch, naming expected and found", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        dispatch("session-1-plan"),
        context({ place: { cwd: ws, branch: "main" } }),
      );

      expect(decision.kind).toBe("deny");
      for (const part of [`${ws}/main`, "feature/x", ws, "main"]) {
        expect(decision.reason).toContain(part);
      }
    });

    it("denies a dispatch from the right folder on the wrong branch", () => {
      expect(
        decide(
          chained(),
          running(["session-1-plan"]),
          dispatch("session-1-plan"),
          context({ place: { cwd: `${ws}/main`, branch: "main" } }),
        ).kind,
      ).toBe("deny");
    });

    it("denies a dispatch from a folder that only shares the worktree's name prefix", () => {
      expect(
        decide(
          chained(),
          running(["session-1-plan"]),
          dispatch("session-1-plan"),
          context({ place: { cwd: `${ws}/main-old`, branch: "feature/x" } }),
        ).kind,
      ).toBe("deny");
    });

    it.each([`${ws}/main`, `${ws}/main/src/app`])("allows a dispatch from %s", (cwd) => {
      expect(
        decide(
          chained(),
          running(["session-1-plan"]),
          dispatch("session-1-plan"),
          context({ place: { cwd, branch: "feature/x" } }),
        ).kind,
      ).toBe("allow");
    });

    it("skips the check for a workspace-container step", () => {
      expect(
        decide(
          chained(),
          running(["workspace-1-scout"]),
          dispatch("workspace-1-scout", "s-hub"),
          context({ place: { cwd: "/somewhere/else", branch: "other" } }),
        ).kind,
      ).toBe("allow");
    });
  });

  describe("the session a step is dispatched from", () => {
    const inMain = context({ place: { cwd: `${ws}/main`, branch: "feature/x" } });
    const inWeb = context({ place: { cwd: `${ws}/web`, branch: "feature/y" } });

    it("allows a container's step from the container's own session in its worktree", () => {
      expect(
        decide(chained(), running(["session-1-plan"]), dispatch("session-1-plan"), inMain).kind,
      ).toBe("allow");
    });

    it("denies a container's step from the hub, in the right folder, naming the container's session", () => {
      const decision = decide(
        chained(),
        running(["session-1-plan"]),
        dispatch("session-1-plan", "s-hub"),
        inMain,
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("fd-b1-main");
    });

    it("denies a step of a container whose session is not started, giving its start line", () => {
      const decision = decide(
        chained(),
        running(["session-2-plan"]),
        dispatch("session-2-plan", "s-hub"),
        inWeb,
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("not been started");
      expect(decision.reason).toContain(containerStartLine(ws, "web"));
    });

    it.each(["s-main", "s-other"])("denies a workspace step from %s", (sessionId) => {
      const decision = decide(
        chained(),
        running(["workspace-1-scout"]),
        dispatch("workspace-1-scout", sessionId),
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("s-hub");
      expect(decision.reason).toContain(resumeCommand(ws, "s-hub"));
      expect(decision.reason).toContain("/flowdeck:stop");
      expect(decision.reason).toContain("/flowdeck:status");
    });

    it("allows a workspace step from the hub", () => {
      expect(
        decide(
          chained(),
          running(["workspace-1-scout"]),
          dispatch("workspace-1-scout", "s-hub"),
          context(),
        ).kind,
      ).toBe("allow");
    });

    it("denies a workspace step while no hub session is recorded", () => {
      const decision = decide(
        chained(),
        running(["workspace-1-scout"], { sessionId: null }),
        dispatch("workspace-1-scout", "s-hub"),
        context(),
      );

      expect(decision.kind).toBe("deny");
      expect(decision.reason).toContain("No hub session is recorded");
    });

    it("denies a dispatch that names no session", () => {
      const unnamed: WorkspaceCall = {
        tool: "Agent",
        prompt: "NODE workspace-1-scout\nDo the step.",
        inSubagent: false,
      };

      expect(decide(chained(), running(["workspace-1-scout"]), unnamed, context()).kind).toBe(
        "deny",
      );
    });
  });

  it("allows a subagent's own calls while the run goes on", () => {
    expect(
      decide(chained(), running(["session-1-build"]), { tool: "Edit", inSubagent: true }, context())
        .kind,
    ).toBe("allow");
  });
});

describe("afterStep", () => {
  it("moves the frontier on, records the step and clears its retries after it ends well", () => {
    const state = afterStep(
      chained(),
      running(["session-1-plan"], {
        failed: "session-1-plan",
        retries: { "session-1-plan": 1, "workspace-1-scout": 2 },
      }),
      { node: "session-1-plan", ok: true },
    );

    expect(state).toMatchObject({
      frontier: ["session-1-build"],
      step: "session-1-plan",
      failed: null,
      retries: { "workspace-1-scout": 2 },
    });
    expect(state.retries).not.toHaveProperty("session-1-plan");
  });

  it("keeps the frontier and records the failure after a step fails", () => {
    const state = afterStep(chained(), running(["session-1-plan"]), {
      node: "session-1-plan",
      ok: false,
    });

    expect(state).toMatchObject({
      frontier: ["session-1-plan"],
      step: "session-1-plan",
      failed: "session-1-plan",
    });
  });

  it("never adds back a step of a container that ended while the step was in flight", () => {
    const state = afterStep(
      chained(),
      running(["session-2-plan"], { ended: { main: "finished" } }),
      { node: "session-1-plan", ok: true },
    );

    expect(state.frontier).toEqual(["session-2-plan"]);
  });

  describe("while a session container's trailing Gate or Loop is undecided", () => {
    const step = (
      node: string,
      type: string,
      container: string,
      next: string[],
      parent?: string,
    ) => ({
      node,
      type,
      label: node,
      container,
      parent: parent ?? null,
      next,
    });
    const handingOn = (alpha: FlowData["steps"]): FlowData => ({
      start: ["alpha"],
      containers: [
        { slug: "alpha", kind: "session", worktree: "alpha", next: ["beta"] },
        { slug: "beta", kind: "session", worktree: "beta", next: ["stop"] },
      ],
      steps: [
        ...alpha,
        step("ao", "output", "alpha", []),
        step("b1", "agent", "beta", ["bo"]),
        step("bo", "output", "beta", []),
      ],
      loops: [],
      retries: 2,
    });
    const gated = () =>
      handingOn([step("a1", "agent", "alpha", ["ga"]), step("ga", "gate", "alpha", ["ao"])]);
    const looped = () =>
      handingOn([step("l", "loop", "alpha", ["a1", "ao"]), step("a1", "agent", "alpha", [], "l")]);
    const both = {
      alpha: { name: "fd-a", sessionId: "s-a" },
      beta: { name: "fd-b", sessionId: "s-b" },
    };

    it("keeps the next container's step out after the last Agent before a Gate", () => {
      expect(afterStep(gated(), running(["a1"]), { node: "a1", ok: true }).frontier).toEqual([]);
    });

    it("keeps the next container's step out after a Loop round, leaving the body to repeat", () => {
      expect(afterStep(looped(), running(["a1"]), { node: "a1", ok: true }).frontier).toEqual([
        "a1",
      ]);
    });

    it("denies the next container's step as not next while the Gate is undecided", () => {
      const state = afterStep(gated(), running(["a1"], { sessions: both }), {
        node: "a1",
        ok: true,
      });

      expect(decide(gated(), state, dispatch("b1", "s-b"), { ws, stopped: false })).toMatchObject({
        kind: "deny",
        reason: "Step b1 is not next; the steps allowed next are: none",
      });
    });
  });

  it("adds no step at all once a container stopped the run", () => {
    const state = afterStep(chained(), running([], { ended: { main: "stopped" } }), {
      node: "workspace-1-scout",
      ok: true,
    });

    expect(state.frontier).toEqual([]);
  });
});

describe("endContainer", () => {
  it("records a finished container and drops its steps from the frontier, such as a path it did not take", () => {
    const state = endContainer(
      chained(),
      running(["session-1-build", "session-2-plan"]),
      "main",
      "finished",
    );

    expect(state.frontier).toEqual(["session-2-plan"]);
    expect(state.ended).toEqual({ main: "finished" });
  });

  it("hands a finished container on to the first Agents of the next container", () => {
    const state = endContainer(chained(), running(["session-1-build"]), "main", "finished");

    expect(state.frontier).toEqual(["session-2-plan"]);
  });

  it("hands the last finished container on to nothing", () => {
    expect(endContainer(chained(), running([]), "web", "finished").frontier).toEqual([]);
  });

  it("hands nothing on to a next container that already ended", () => {
    const state = endContainer(
      chained(),
      running([], { ended: { web: "finished" } }),
      "main",
      "finished",
    );

    expect(state.frontier).toEqual([]);
  });

  it("records a stopped container next to one already ended", () => {
    const state = endContainer(
      chained(),
      running(["session-2-plan"], { ended: { main: "finished" } }),
      "web",
      "stopped",
    );

    expect(state.frontier).toEqual([]);
    expect(state.ended).toEqual({ main: "finished", web: "stopped" });
  });

  it("clears every queued step, another container's too, when a container stopped", () => {
    const state = endContainer(
      chained(),
      running(["session-2-plan", "session-1-build"]),
      "main",
      "stopped",
    );

    expect(state.frontier).toEqual([]);
  });
});

describe("a session container holding only a Gate", () => {
  const step = (node: string, type: string, container: string, next: string[]) => ({
    node,
    type,
    label: node,
    container,
    parent: null as string | null,
    next,
  });
  const gamma = (): FlowData["steps"] => [
    step("g", "gate", "gates", ["go"]),
    step("go", "output", "gates", []),
  ];
  const beta = (): FlowData["steps"] => [
    step("b", "agent", "beta", ["bo"]),
    step("bo", "output", "beta", []),
  ];
  const run = (
    first: FlowData["containers"],
    steps: FlowData["steps"],
    loops: FlowData["loops"] = [],
  ): FlowData => ({
    start: [first[0]?.slug ?? "gates"],
    containers: [
      ...first,
      { slug: "gates", kind: "session", worktree: "gates", next: ["beta"] },
      { slug: "beta", kind: "session", worktree: "beta", next: ["stop"] },
    ],
    steps: [...steps, ...gamma(), ...beta()],
    loops,
    retries: 2,
  });
  const gatesFirst = () => run([], []);
  const alphaFirst = () =>
    run(
      [{ slug: "alpha", kind: "session", worktree: "alpha", next: ["gates"] }],
      [step("a", "agent", "alpha", ["ao"]), step("ao", "output", "alpha", [])],
    );
  const quietFirst = () =>
    run(
      [{ slug: "quiet", kind: "session", worktree: "quiet", next: ["gates"] }],
      [step("qo", "output", "quiet", [])],
    );
  const loopedGate = (): FlowData => ({
    start: ["gates"],
    containers: [{ slug: "gates", kind: "session", worktree: "gates", next: ["stop"] }],
    steps: [
      step("l", "loop", "gates", ["g", "go"]),
      { ...step("g", "gate", "gates", []), parent: "l" },
      step("go", "output", "gates", []),
    ],
    loops: [{ node: "l", cap: 2 }],
    retries: 2,
  });

  it("opens at its Gate when it comes first", () => {
    expect(firstSteps(gatesFirst())).toEqual(["g"]);
  });

  it("walks on through a session container with neither an Agent nor a Gate to the next one", () => {
    expect(firstSteps(quietFirst())).toEqual(["g"]);
  });

  it("is handed its Gate by the container before it", () => {
    expect(endContainer(alphaFirst(), running(["a"]), "alpha", "finished").frontier).toEqual(["g"]);
  });

  it("drops its Gate and hands on to the next container once it finished", () => {
    expect(endContainer(gatesFirst(), running(["g"]), "gates", "finished").frontier).toEqual(["b"]);
  });

  it("clears the frontier once it stopped", () => {
    expect(endContainer(gatesFirst(), running(["g"]), "gates", "stopped").frontier).toEqual([]);
  });

  it("reaches its Stop with no Agent outcome", () => {
    expect(reachedStop(gatesFirst(), "gates", [], {})).toBe(true);
  });

  it("does not reach its Stop while a Loop around its Gate is undecided, naming the Loop", () => {
    expect(reachedStop(loopedGate(), "gates", [], {})).toBe(false);
    expect(openLoop(loopedGate(), "gates", [], {})).toBe("l");
  });

  it("reaches its Stop once the Loop around its Gate is done", () => {
    const done = loopRoundLine("2026-12-05T00:00:00.000Z", "s-gates", "l", "done");

    expect(reachedStop(loopedGate(), "gates", [done], {})).toBe(true);
  });
});

describe("reachedStop", () => {
  const step = (node: string, type: string, container: string, next: string[]) => ({
    node,
    type,
    label: node,
    container,
    parent: null as string | null,
    next,
  });

  const ending = (branchNext = ["y1", "n1"], loopNext = ["la", "lo"]): FlowData => ({
    start: ["alpha"],
    containers: [
      { slug: "alpha", kind: "session", worktree: "alpha", next: ["beta"] },
      { slug: "beta", kind: "session", worktree: "beta", next: ["gamma"] },
      { slug: "gamma", kind: "session", worktree: "gamma", next: ["stop"] },
    ],
    steps: [
      step("a1", "agent", "alpha", ["br"]),
      step("br", "branch", "alpha", branchNext),
      step("y1", "agent", "alpha", ["ao"]),
      step("n1", "agent", "alpha", ["ao"]),
      step("ao", "output", "alpha", []),
      step("b1", "agent", "beta", ["g"]),
      step("g", "gate", "beta", ["bo"]),
      step("bo", "output", "beta", []),
      step("l", "loop", "gamma", loopNext),
      { ...step("la", "agent", "gamma", []), parent: "l" },
      step("lb", "agent", "gamma", ["lo"]),
      step("lo", "output", "gamma", []),
    ],
    loops: [{ node: "l", cap: 3 }],
    retries: 2,
  });

  const outcome = (node: string, event = "PostToolUse"): EventLine => ({
    at: "2026-12-05T00:00:00.000Z",
    event,
    sessionId: "s-alpha",
    payload: { tool_name: "Agent", tool_input: { prompt: `NODE ${node}\nGo` } },
  });

  it.each<[string, boolean, FlowData, string, EventLine[]]>([
    ["no step of it has run", false, ending(), "alpha", []],
    ["only another container's step ran", false, ending(), "alpha", [outcome("b1")]],
    ["a Branch's path has not run yet", false, ending(), "alpha", [outcome("a1")]],
    ["the Branch path ran to the Stop", true, ending(), "alpha", [outcome("a1"), outcome("y1")]],
    [
      "the Branch's other path ran to the Stop",
      true,
      ending(),
      "alpha",
      [outcome("a1"), outcome("n1")],
    ],
    [
      "its last step failed",
      false,
      ending(),
      "alpha",
      [outcome("a1"), outcome("y1"), outcome("y1", "PostToolUseFailure")],
    ],
    ["a Branch output has no wire", true, ending(["y1"]), "alpha", [outcome("a1")]],
    ["a trailing Gate follows the last step", true, ending(), "beta", [outcome("b1")]],
    [
      "a Loop body's last step leads out to the Stop with no round recorded",
      false,
      ending(),
      "gamma",
      [outcome("la")],
    ],
    [
      "a Loop body's last step leads out to another step",
      false,
      ending(undefined, ["la", "lb"]),
      "gamma",
      [outcome("la")],
    ],
  ])("when %s, reachedStop is %s", (_case, expected, flow, slug, events) => {
    expect(reachedStop(flow, slug, events, {})).toBe(expected);
  });

  describe("with a Branch whose true path runs Fix and whose false path goes straight to the Stop", () => {
    const fixing = (variables: FlowData["variables"] = []): FlowData => ({
      start: ["alpha"],
      containers: [{ slug: "alpha", kind: "session", worktree: "alpha", next: ["stop"] }],
      steps: [
        step("a1", "agent", "alpha", ["br"]),
        {
          ...step("br", "branch", "alpha", ["y1", "ao"]),
          branch: { variable: "fix", producers: ["a1"], paths: { true: ["y1"], false: ["ao"] } },
        },
        step("y1", "agent", "alpha", ["ao"]),
        step("ao", "output", "alpha", []),
      ],
      loops: [],
      retries: 2,
      variables,
    });

    const optionalFix = (fallback: boolean): FlowData["variables"] => [
      { name: "fix", type: "true/false", options: [], mode: "optional", default: fallback },
    ];

    const answered = (node: string, report: string): EventLine => {
      const line = outcome(node);
      return {
        ...line,
        payload: {
          ...line.payload,
          tool_response: { status: "completed", content: [{ type: "text", text: report }] },
        },
      };
    };

    const json = (value: unknown) => `Reviewed.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

    it.each<[string, boolean, FlowData, EventLine[], Record<string, string | boolean>]>([
      [
        "the run file says true and Fix has not run",
        false,
        fixing(),
        [outcome("a1")],
        { fix: true },
      ],
      ["the run file says false", true, fixing(), [outcome("a1")], { fix: false }],
      [
        "the run file says true and Fix ran",
        true,
        fixing(),
        [outcome("a1"), outcome("y1")],
        { fix: true },
      ],
      [
        "the run file holds the text true and Fix has not run",
        false,
        fixing(),
        [outcome("a1")],
        { fix: "true" },
      ],
      ["the run file holds no value", true, fixing(), [outcome("a1")], {}],
      [
        "the run file holds a value that is neither true nor false",
        true,
        fixing(),
        [outcome("a1")],
        { fix: "yes" },
      ],
      [
        "the producer's report says true but the run file holds no value",
        true,
        fixing(),
        [answered("a1", json({ fix: true }))],
        {},
      ],
      [
        "the run file says true though the producer's report says false",
        false,
        fixing(),
        [answered("a1", json({ fix: false }))],
        { fix: true },
      ],
      [
        "nothing is recorded and the Optional default is true",
        false,
        fixing(optionalFix(true)),
        [outcome("a1")],
        {},
      ],
      [
        "the run file says false over an Optional default of true",
        true,
        fixing(optionalFix(true)),
        [outcome("a1")],
        { fix: false },
      ],
    ])("when %s, reachedStop is %s", (_case, expected, flow, events, file) => {
      expect(reachedStop(flow, "alpha", events, file)).toBe(expected);
    });
  });

  describe("with an enum Branch whose bug path goes to the Stop, feature path runs Build and else path runs Skip", () => {
    const sorting = (): FlowData => ({
      start: ["alpha"],
      containers: [{ slug: "alpha", kind: "session", worktree: "alpha", next: ["stop"] }],
      steps: [
        step("a1", "agent", "alpha", ["br"]),
        {
          ...step("br", "branch", "alpha", ["ao", "bd", "sk"]),
          branch: {
            variable: "kind",
            producers: ["a1"],
            paths: { bug: ["ao"], feature: ["bd"] },
            else: ["sk"],
          },
        },
        step("bd", "agent", "alpha", ["ao"]),
        step("sk", "agent", "alpha", ["ao"]),
        step("ao", "output", "alpha", []),
      ],
      loops: [],
      retries: 2,
    });

    const answered = (node: string, value: unknown): EventLine => {
      const line = outcome(node);
      const report = `Sorted.\n\n\`\`\`json\n${JSON.stringify({ kind: value })}\n\`\`\``;
      return {
        ...line,
        payload: {
          ...line.payload,
          tool_response: { status: "completed", content: [{ type: "text", text: report }] },
        },
      };
    };

    it.each<[string, boolean, EventLine[], Record<string, string | boolean>]>([
      ["the run file says bug", true, [outcome("a1")], { kind: "bug" }],
      [
        "the run file says feature and Build has not run",
        false,
        [outcome("a1")],
        { kind: "feature" },
      ],
      [
        "the run file says feature and Build ran",
        true,
        [outcome("a1"), outcome("bd")],
        { kind: "feature" },
      ],
      [
        "the run file holds a value the enum does not list and Skip has not run",
        false,
        [outcome("a1")],
        { kind: "chore" },
      ],
      [
        "the run file holds a value the enum does not list and Skip ran",
        true,
        [outcome("a1"), outcome("sk")],
        { kind: "chore" },
      ],
      [
        "the producer's report says feature but the run file holds no value",
        true,
        [answered("a1", "feature")],
        {},
      ],
    ])("when %s, reachedStop is %s", (_case, expected, events, file) => {
      expect(reachedStop(sorting(), "alpha", events, file)).toBe(expected);
    });
  });

  describe("with a Loop in a session container", () => {
    const inLoop = (node: string, type: string, parent: string, next: string[]) => ({
      ...step(node, type, "alpha", next),
      parent,
    });
    const container = (steps: FlowData["steps"], loops: FlowData["loops"]): FlowData => ({
      start: ["alpha"],
      containers: [{ slug: "alpha", kind: "session", worktree: "alpha", next: ["stop"] }],
      steps: [...steps, step("ao", "output", "alpha", [])],
      loops,
      retries: 2,
    });
    const looping = () =>
      container(
        [step("l", "loop", "alpha", ["la", "ao"]), inLoop("la", "agent", "l", [])],
        [{ node: "l", cap: 3 }],
      );
    const nested = () =>
      container(
        [
          step("lo", "loop", "alpha", ["li", "ao"]),
          inLoop("li", "loop", "lo", ["la"]),
          inLoop("la", "agent", "li", []),
        ],
        [
          { node: "lo", cap: 2 },
          { node: "li", cap: 3 },
        ],
      );
    const branched = () =>
      container(
        [
          step("l", "loop", "alpha", ["a1", "ao"]),
          inLoop("a1", "agent", "l", ["br"]),
          {
            ...inLoop("br", "branch", "l", ["y1"]),
            branch: { variable: "fix", producers: ["a1"], paths: { true: ["y1"], false: [] } },
          },
          inLoop("y1", "agent", "l", []),
        ],
        [{ node: "l", cap: 3 }],
      );
    const round = (node: string, decision: LoopDecision): EventLine =>
      loopRoundLine("2026-12-05T00:00:01.000Z", "s-alpha", node, decision);
    const noFix: EventLine = {
      ...outcome("a1"),
      payload: {
        ...outcome("a1").payload,
        tool_response: {
          status: "completed",
          content: [{ type: "text", text: '```json\n{"fix": false}\n```' }],
        },
      },
    };
    const malformed: EventLine = { ...round("l", "done"), payload: { node: "l", decision: 1 } };

    it.each<[string, boolean, string | undefined, FlowData, EventLine[]]>([
      [
        "one round ran and continue is recorded",
        false,
        "l",
        looping(),
        [outcome("la"), round("l", "continue")],
      ],
      [
        "done is recorded on round 2 of 3",
        true,
        undefined,
        looping(),
        [outcome("la"), round("l", "continue"), outcome("la"), round("l", "done")],
      ],
      [
        "done is recorded after round 1",
        true,
        undefined,
        looping(),
        [outcome("la"), round("l", "done")],
      ],
      [
        "three continue records reach the cap",
        true,
        undefined,
        looping(),
        [outcome("la"), round("l", "continue"), round("l", "continue"), round("l", "continue")],
      ],
      [
        "two continue records stay under the cap",
        false,
        "l",
        looping(),
        [outcome("la"), round("l", "continue"), round("l", "continue")],
      ],
      [
        "a continue follows an earlier done",
        false,
        "l",
        looping(),
        [outcome("la"), round("l", "done"), outcome("la"), round("l", "continue")],
      ],
      [
        "the inner Loop is done and the outer one continues",
        false,
        "lo",
        nested(),
        [outcome("la"), round("li", "done"), round("lo", "continue")],
      ],
      [
        "both nested Loops are done",
        true,
        undefined,
        nested(),
        [outcome("la"), round("li", "done"), round("lo", "done")],
      ],
      [
        "the inner Loop continues and the outer one is done",
        false,
        "li",
        nested(),
        [outcome("la"), round("li", "continue"), round("lo", "done")],
      ],
      [
        "the Branch in the body has false recorded and no round is recorded",
        false,
        "l",
        branched(),
        [noFix],
      ],
      [
        "the Branch in the body has false recorded and done is recorded",
        true,
        undefined,
        branched(),
        [noFix, round("l", "done")],
      ],
      ["the only round record is malformed", false, "l", looping(), [outcome("la"), malformed]],
    ])(
      "when %s, reachedStop is %s and the open Loop is %s",
      (_case, expected, open, flow, events) => {
        expect(reachedStop(flow, "alpha", events, { fix: false })).toBe(expected);
        expect(openLoop(flow, "alpha", events, { fix: false })).toBe(open);
      },
    );
  });
});

describe("answerOf", () => {
  const reported = (...texts: string[]): Record<string, unknown> => ({
    tool_response: {
      status: "completed",
      content: texts.map((text) => ({ type: "text", text })),
    },
  });
  const fenced = (value: unknown) => `Done.\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;

  it("returns the fenced-json object's strings and booleans", () => {
    expect(answerOf(reported(fenced({ fix: true, kind: "bug", summary: "Login breaks" })))).toEqual(
      { fix: true, kind: "bug", summary: "Login breaks" },
    );
  });

  it("returns the last fenced-json object when the report holds several", () => {
    expect(answerOf(reported(fenced({ kind: "bug" }), fenced({ kind: "feature" })))).toEqual({
      kind: "feature",
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["the report holds no json", reported("Reviewed, nothing to fix.")],
    ["the json does not parse", reported("```json\n{fix: true\n```")],
    ["the json is not an object", reported(fenced(["bug"]))],
    ["the json is a bare value", reported(fenced("bug"))],
    ["no response is recorded", {}],
  ])("returns nothing when %s", (_case, payload) => {
    expect(answerOf(payload)).toBeUndefined();
  });
});
