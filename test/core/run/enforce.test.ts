import { describe, expect, it } from "vitest";
import { flowData, type FlowData } from "../../../src/core/compiler/flow-data.js";
import { lower } from "../../../src/core/compiler/lower.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import {
  afterStep,
  decide,
  firstSteps,
  nextSteps,
  type EnforceContext,
  type WorkspaceCall,
} from "../../../src/core/run/enforce.js";
import type { RunState } from "../../../src/core/run/run-folder.js";
import { branchingWorkflow, sessionsWorkflow, wire } from "../../fixtures/flow-builders.js";

const ws = "/fd/workspaces/b1";

const dataOf = (input: Flow): FlowData =>
  flowData(input, lower(input, { name: "fix-login", values: {} }).manifest);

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
  sessionId: "s-1",
  status: "running",
  frontier,
  branches: { main: "feature/x", web: "feature/y" },
  retries: {},
  failed: null,
  ...patch,
});

const dispatch = (node: string): WorkspaceCall => ({
  tool: "Agent",
  prompt: `NODE ${node}\nDo the step.`,
  inSubagent: false,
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

  it("hands the last Agent of a container over to the first Agents of the next container", () => {
    expect(nextSteps(chained(), "workspace-1-scout")).toEqual(["session-1-plan"]);
    expect(nextSteps(chained(), "session-1-build")).toEqual(["session-2-plan"]);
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

    it("allows a main-session Bash call", () => {
      expect(
        decide(chained(), running(["session-1-plan"]), { tool: "Bash", inSubagent: false }, stopped)
          .kind,
      ).toBe("allow");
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
          dispatch("workspace-1-scout"),
          context({ place: { cwd: "/somewhere/else", branch: "other" } }),
        ).kind,
      ).toBe("allow");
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
});
