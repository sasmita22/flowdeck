import { describe, expect, it } from "vitest";
import type { FlowData } from "../../../src/core/compiler/flow-data.js";
import type { EventLine, RunState } from "../../../src/core/run/run-folder.js";
import { containerSessionName } from "../../../src/core/run/session-names.js";
import {
  containerSessionStates,
  finishedContainers,
  gateOnly,
  parseSessionStates,
  renderSessionStates,
} from "../../../src/core/run/session-states.js";

const container = (slug: string): FlowData["containers"][number] => ({
  slug,
  kind: "session",
  worktree: slug,
  next: [],
});

const step = (node: string, slug: string, type = "agent"): FlowData["steps"][number] => ({
  node,
  type,
  label: node,
  container: slug,
  parent: null,
  next: [],
});

const flow: FlowData = {
  start: ["scout"],
  containers: [
    { slug: "scout", kind: "workspace", worktree: null, next: ["alpha"] },
    container("alpha"),
    container("beta"),
    container("gates"),
  ],
  steps: [
    step("scout-look", "scout"),
    step("alpha-plan", "alpha"),
    step("alpha-build", "alpha"),
    step("beta-plan", "beta"),
    step("gates-ask", "gates", "gate"),
  ],
  loops: [],
  retries: 2,
};

const ended = (node: string, event = "PostToolUse"): EventLine => ({
  at: "2026-12-04T10:00:00.000Z",
  event,
  sessionId: "s-alpha",
  payload: {
    hook_event_name: event,
    tool_name: "Agent",
    tool_input: { description: "Run a step", prompt: `NODE ${node}\nGo` },
  },
});

describe("finishedContainers", () => {
  it("finishes the workspace container once every Agent step of it ended with PostToolUse", () => {
    expect(finishedContainers(flow, [ended("scout-look")]).has("scout")).toBe(true);
  });

  it("does not finish a session container with an Agent step until it reports, though every Agent step ended", () => {
    expect(finishedContainers(flow, [ended("alpha-plan"), ended("alpha-build")]).has("alpha")).toBe(
      false,
    );
  });

  it("does not finish a container with an Agent step that has no outcome", () => {
    expect(finishedContainers(flow, [ended("alpha-plan")]).has("alpha")).toBe(false);
  });

  it("does not finish a container whose step's latest outcome is a failure", () => {
    const events = [
      ended("alpha-plan"),
      ended("alpha-build"),
      ended("alpha-build", "PostToolUseFailure"),
    ];

    expect(finishedContainers(flow, events).has("alpha")).toBe(false);
  });

  it("waits for the report of a container holding only a Gate", () => {
    expect(finishedContainers(flow, []).has("gates")).toBe(false);
  });

  it.each(["finished", "stopped"] as const)(
    "finishes a container holding only a Gate once it reported %s",
    (end) => {
      expect(finishedContainers(flow, [], { gates: end }).has("gates")).toBe(true);
    },
  );

  it("finishes a session container with neither an Agent nor a Gate step at once", () => {
    const quiet: FlowData = {
      ...flow,
      containers: [...flow.containers, container("quiet")],
      steps: [...flow.steps, step("quiet-out", "quiet", "output")],
    };

    expect(finishedContainers(quiet, []).has("quiet")).toBe(true);
  });

  it("finishes a container the run records as ended, though its Agent steps have no outcome", () => {
    expect(finishedContainers(flow, [], { alpha: "finished", beta: "stopped" })).toStrictEqual(
      new Set(["alpha", "beta"]),
    );
  });

  it("names only the finished containers", () => {
    expect(
      [
        ...finishedContainers(flow, [ended("scout-look"), ended("beta-plan")], {
          alpha: "finished",
        }),
      ].sort(),
    ).toStrictEqual(["alpha", "scout"]);
  });
});

describe("gateOnly", () => {
  const mixed: FlowData = {
    ...flow,
    containers: [...flow.containers, container("both"), container("quiet")],
    steps: [
      ...flow.steps,
      step("both-plan", "both"),
      step("both-ask", "both", "gate"),
      step("quiet-out", "quiet", "output"),
    ],
  };

  it.each([
    ["a session container with a Gate and no Agent", true, "gates"],
    ["a session container with an Agent and a Gate", false, "both"],
    ["a session container with neither an Agent nor a Gate", false, "quiet"],
  ])("for %s, is %s", (_case, expected, slug) => {
    expect(gateOnly(mixed, slug)).toBe(expected);
  });
});

describe("containerSessionStates of a container holding only a Gate", () => {
  const state: RunState = {
    ticket: "FD-12",
    brief: "Fix FD-12",
    repo: "/work/repo",
    branch: "main",
    worktree: "/fd/ws1/gates",
    step: null,
    sessionName: null,
    sessionId: "s-hub",
    status: "running",
    frontier: ["gates-ask"],
    branches: {},
    retries: {},
    failed: null,
  };
  const gatesSession = { name: "fd-ws1-gates", sessionId: "s-gates" };
  const stateOf = (patch: Partial<RunState>) =>
    containerSessionStates(
      flow,
      { ...state, ...patch },
      [],
      new Set([gatesSession.name]),
      "fd",
      "ws1",
    ).find(({ slug }) => slug === "gates")?.state;

  it("reads not-started before its session starts", () => {
    expect(stateOf({})).toBe("not-started");
  });

  it("reads running once its session is recorded", () => {
    expect(stateOf({ sessions: { gates: gatesSession } })).toBe("running");
  });

  it("reads done only once it reported finished", () => {
    expect(stateOf({ sessions: { gates: gatesSession }, ended: { gates: "finished" } })).toBe(
      "done",
    );
  });
});

describe("containerSessionStates", () => {
  const slugs = ["a", "b", "c", "d", "e", "f"];
  const sixFlow: FlowData = {
    start: ["workspace"],
    containers: [
      { slug: "workspace", kind: "workspace", worktree: null, next: ["a"] },
      ...slugs.map(container),
    ],
    steps: [
      step("workspace-scout", "workspace"),
      ...slugs.map((slug) => step(`${slug}-step`, slug)),
    ],
    loops: [],
    retries: 2,
  };
  const recorded = (slug: string) => ({ name: `fd-ws1-${slug}-own`, sessionId: `s-${slug}` });
  const runState: RunState = {
    ticket: "FD-12",
    brief: "Fix FD-12",
    repo: "/work/repo",
    branch: "main",
    worktree: "/fd/ws1/a",
    step: null,
    sessionName: null,
    sessionId: "s-hub",
    status: "running",
    frontier: ["e-step"],
    branches: {},
    retries: {},
    failed: "a-step",
    sessions: Object.fromEntries(["a", "b", "d", "e", "f"].map((slug) => [slug, recorded(slug)])),
    ended: { b: "finished" },
  };
  const alive = new Set(["a", "b", "e", "f"].map((slug) => recorded(slug).name));

  it("gives each session container its state, in flow order, from the run and its sessions", () => {
    expect(
      containerSessionStates(sixFlow, runState, [ended("b-step")], alive, "fd", "ws1"),
    ).toStrictEqual([
      { slug: "a", name: recorded("a").name, state: "failed" },
      { slug: "b", name: recorded("b").name, state: "done" },
      { slug: "c", name: containerSessionName("fd", "ws1", "c"), state: "not-started" },
      { slug: "d", name: recorded("d").name, state: "failed" },
      { slug: "e", name: recorded("e").name, state: "running" },
      { slug: "f", name: recorded("f").name, state: "waiting" },
    ]);
  });
});

describe("containerSessionStates of a container past its last Agent step, before its report", () => {
  const gateFlow: FlowData = {
    start: ["alpha"],
    containers: [{ ...container("alpha"), next: ["beta"] }, container("beta")],
    steps: [
      { ...step("a1", "alpha"), next: ["ga"] },
      { ...step("ga", "alpha", "gate"), next: ["ao"] },
      step("ao", "alpha", "output"),
      { ...step("b1", "beta"), next: ["bo"] },
      step("bo", "beta", "output"),
    ],
    loops: [],
    retries: 2,
  };
  const state: RunState = {
    ticket: "FD-12",
    brief: "Fix FD-12",
    repo: "/work/repo",
    branch: "main",
    worktree: "/fd/ws1/alpha",
    step: "a1",
    sessionName: null,
    sessionId: "s-hub",
    status: "running",
    frontier: [],
    branches: {},
    retries: {},
    failed: null,
    sessions: { alpha: { name: "fd-ws1-alpha", sessionId: "s-alpha" } },
  };
  const statesOf = (alive: ReadonlySet<string>, ends: RunState["ended"] = {}) =>
    containerSessionStates(
      gateFlow,
      { ...state, ended: ends },
      [ended("a1")],
      alive,
      "fd",
      "ws1",
    )[0]?.state;

  it("reads running while its session is alive", () => {
    expect(statesOf(new Set(["fd-ws1-alpha"]))).toBe("running");
  });

  it("reads failed once its session is gone", () => {
    expect(statesOf(new Set())).toBe("failed");
  });

  it("reads done once it reported finished", () => {
    expect(statesOf(new Set(["fd-ws1-alpha"]), { alpha: "finished" })).toBe("done");
  });
});

describe("containerSessionStates of a container that reported its end", () => {
  const branchFlow: FlowData = {
    start: ["alpha"],
    containers: [container("alpha")],
    steps: [step("a1", "alpha"), step("y1", "alpha"), step("n1", "alpha")],
    loops: [],
    retries: 2,
  };
  const state: RunState = {
    ticket: "FD-12",
    brief: "Fix FD-12",
    repo: "/work/repo",
    branch: "main",
    worktree: "/fd/ws1/alpha",
    step: "y1",
    sessionName: null,
    sessionId: "s-hub",
    status: "running",
    frontier: ["n1"],
    branches: {},
    retries: {},
    failed: null,
    sessions: { alpha: { name: "fd-ws1-alpha", sessionId: "s-alpha" } },
    ended: { alpha: "finished" },
  };

  it("reads done for a Branch container whose untaken path is still listed", () => {
    expect(
      containerSessionStates(
        branchFlow,
        state,
        [ended("a1"), ended("y1")],
        new Set(["fd-ws1-alpha"]),
        "fd",
        "ws1",
      ),
    ).toStrictEqual([{ slug: "alpha", name: "fd-ws1-alpha", state: "done" }]);
  });
});

describe("renderSessionStates", () => {
  it("writes one name and state per line, ending in a newline", () => {
    expect(
      renderSessionStates([
        { slug: "a", name: "fd-ws1-a", state: "running" },
        { slug: "b", name: "fd-ws1-b", state: "not-started" },
      ]),
    ).toBe("fd-ws1-a running\nfd-ws1-b not-started\n");
  });
});

describe("parseSessionStates", () => {
  it("reads each valid line and skips the others", () => {
    const text = [
      "fd-ws1-a running",
      "fd-ws1-b done",
      "",
      "fd-ws1-c sleeping",
      "other-ws1-d done",
      "fd-ws1-e  waiting",
      "fd-ws1-f failed extra",
      "fd-ws1-g not-started",
      "fd-ws1-h waiting",
      "fd-ws1-i failed",
    ].join("\n");

    expect(parseSessionStates(text)).toStrictEqual([
      { name: "fd-ws1-a", state: "running" },
      { name: "fd-ws1-b", state: "done" },
      { name: "fd-ws1-g", state: "not-started" },
      { name: "fd-ws1-h", state: "waiting" },
      { name: "fd-ws1-i", state: "failed" },
    ]);
  });
});
