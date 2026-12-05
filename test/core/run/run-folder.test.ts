import { describe, expect, it } from "vitest";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import {
  closeRun,
  editRefusal,
  eventLine,
  eventLineSchema,
  loopRoundLine,
  loopRoundOf,
  adoptClearedHub,
  markCleared,
  openRun,
  renderStateMd,
  runName,
  runStateSchema,
  sessionEndStops,
  statusLines,
  stopRun,
  ticketSchema,
  withSession,
  type RunState,
} from "../../../src/core/run/run-folder.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";

const ws = "/fd/workspaces/b1";
const runsDir = `${ws}/runs`;

const opening = {
  brief: "Fix FD-12 login",
  frontier: ["main-plan"],
  branches: { main: "flowdeck/fix-login" },
  repo: "/work/carousell-android",
  branch: "flowdeck/fix-login",
  worktree: `${ws}/main`,
};

const state: RunState = {
  ticket: "FD-12",
  brief: "Fix FD-12 login",
  repo: "/work/carousell-android",
  branch: "flowdeck/fix-login",
  worktree: `${ws}/main`,
  step: null,
  sessionName: null,
  sessionId: null,
  status: "running",
  frontier: ["main-plan"],
  branches: { main: "flowdeck/fix-login" },
  retries: {},
  failed: null,
};

const seeded = (runs: readonly RunState[], active?: string): FakeFileSystem =>
  new FakeFileSystem({
    ...Object.fromEntries(
      runs.map((run) => [`${runsDir}/${run.ticket}/state.json`, canonicalJson(run)]),
    ),
    ...(active === undefined ? {} : { [`${runsDir}/active`]: active }),
  });

const writes = (fs: FakeFileSystem) =>
  fs.calls.filter((call) =>
    ["writeFile", "writePrivateFile", "replaceFile", "mkdir", "remove", "removeTree"].includes(
      call.method,
    ),
  );

const stateOf = async (fs: FakeFileSystem, name: string) =>
  runStateSchema.parse(JSON.parse(await fs.readFile(`${runsDir}/${name}/state.json`)));

describe("runName", () => {
  it.each([
    ["Fix FD-12 login", [], "FD-12"],
    ["Fix FD-12 login", ["FD-12"], "FD-12-2"],
    ["Fix FD-12 login", ["FD-12", "FD-12-2"], "FD-12-3"],
    ["see https://x.atlassian.net/browse/ABC-123", [], "ABC-123"],
    ["Add dark mode to the settings page", [], "add-dark-mode-to-1"],
    ["Add dark mode to the settings page", ["add-dark-mode-to-1"], "add-dark-mode-to-2"],
    ["!!!", [], "run-1"],
  ])("names %j with %j taken as %s", (brief, taken, name) => {
    const named = runName(brief, taken);

    expect(named).toBe(name);
    expect(ticketSchema.safeParse(named).success).toBe(true);
  });

  it("cuts a long brief's words to 40 characters before the number", () => {
    const named = runName(`${"a".repeat(30)} ${"b".repeat(30)} c d`, []);

    expect(named).toBe(`${`${"a".repeat(30)}-${"b".repeat(30)}`.slice(0, 40)}-1`);
    expect(ticketSchema.safeParse(named).success).toBe(true);
  });

  it.each(["session states", "Session-States", "session states please"])(
    "never names a run %j session-states",
    (brief) => {
      expect(runName(brief, [])).not.toBe("session-states");
    },
  );
});

describe("openRun", () => {
  it.each(["", "   \n"])("refuses the empty brief %j and writes nothing", async (brief) => {
    const fs = new FakeFileSystem();

    const result = await openRun(fs, ws, { ...opening, brief });

    expect(result).toMatchObject({ kind: "refused", reason: expect.any(String) });
    expect(writes(fs)).toEqual([]);
    expect(await fs.exists(runsDir)).toBe(false);
  });

  it("refuses while another run is in progress, naming its resume command", async () => {
    const fs = seeded([{ ...state, ticket: "FD-1", sessionId: "s-1" }], "FD-1");

    const result = await openRun(fs, ws, opening);

    expect(result).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining(`cd ${ws} && claude --resume s-1`),
    });
    expect(writes(fs)).toEqual([]);
  });

  it("refuses while a run in progress has no session yet, saying so", async () => {
    const fs = seeded([{ ...state, ticket: "FD-1", sessionId: null }], "FD-1");

    const result = await openRun(fs, ws, opening);

    expect(result).toMatchObject({
      kind: "refused",
      reason: expect.stringMatching(/FD-1\b.*no session yet|no session yet.*\bFD-1\b/),
    });
    expect(writes(fs)).toEqual([]);
  });

  it.each(["stopped", "failed", "done"] as const)(
    "opens a new run while the active run is %s",
    async (status) => {
      const fs = seeded([{ ...state, ticket: "FD-1", status, sessionId: "s-1" }], "FD-1");

      await openRun(fs, ws, opening);

      expect(await fs.readFile(`${runsDir}/active`)).toBe("FD-12");
      expect((await stateOf(fs, "FD-12")).status).toBe("running");
    },
  );

  it("writes state.json with the run's name, the given frontier, branches and checkout", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, opening);

    expect(await stateOf(fs, "FD-12")).toEqual({
      ticket: "FD-12",
      brief: opening.brief,
      repo: opening.repo,
      branch: opening.branch,
      worktree: opening.worktree,
      step: null,
      sessionName: null,
      sessionId: null,
      status: "running",
      frontier: ["main-plan"],
      branches: { main: "flowdeck/fix-login" },
      retries: {},
      failed: null,
    });
  });

  it("writes the run's choices to state.json when it has some", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, { ...opening, choices: "auto mode" });

    expect(JSON.parse(await fs.readFile(`${runsDir}/FD-12/state.json`))).toHaveProperty(
      "choices",
      "auto mode",
    );
  });

  it("writes no choices to state.json when the run has none", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, opening);

    expect(JSON.parse(await fs.readFile(`${runsDir}/FD-12/state.json`))).not.toHaveProperty(
      "choices",
    );
  });

  it("writes state.md as plain text naming the run and its checkout", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, opening);

    const md = await fs.readFile(`${runsDir}/FD-12/state.md`);
    expect(() => JSON.parse(md)).toThrow();
    for (const value of ["FD-12", opening.brief, opening.repo, opening.branch, opening.worktree]) {
      expect(md).toContain(value);
    }
  });

  it("writes an empty events.jsonl and an empty handoff folder", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, opening);

    expect(await fs.readFile(`${runsDir}/FD-12/events.jsonl`)).toBe("");
    expect(fs.calls).toContainEqual({ method: "mkdir", path: `${runsDir}/FD-12/handoff` });
    expect(await fs.list(`${runsDir}/FD-12/handoff`)).toEqual([]);
  });

  it("points runs/active at the new run", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, opening);

    expect(await fs.readFile(`${runsDir}/active`)).toBe("FD-12");
  });

  it("numbers a second run of the same ticket and leaves the first untouched", async () => {
    const earlier: RunState = { ...state, status: "done", sessionId: "s-0" };
    const fs = seeded([earlier]);

    await openRun(fs, ws, opening);

    expect(await fs.readFile(`${runsDir}/active`)).toBe("FD-12-2");
    expect((await stateOf(fs, "FD-12-2")).ticket).toBe("FD-12-2");
    expect(await stateOf(fs, "FD-12")).toEqual(earlier);
  });
});

describe("closeRun", () => {
  it("marks the active run done and clears runs/active", async () => {
    const fs = seeded([{ ...state, sessionId: "s-1" }], "FD-12");

    await closeRun(fs, ws);

    expect((await stateOf(fs, "FD-12")).status).toBe("done");
    expect(await fs.exists(`${runsDir}/active`)).toBe(false);
  });
});

describe("stopRun", () => {
  it("writes the stop file and marks the running run stopped", async () => {
    const fs = seeded([{ ...state, sessionId: "s-1" }], "FD-12");

    await stopRun(fs, ws);

    expect(await fs.exists(`${runsDir}/FD-12/stop`)).toBe(true);
    expect((await stateOf(fs, "FD-12")).status).toBe("stopped");
  });

  it.each([
    ["no run is active", () => seeded([])],
    ["the active run is done", () => seeded([{ ...state, status: "done" }], "FD-12")],
  ])("refuses when %s and writes nothing", async (_name, make) => {
    const fs = make();

    const result = await stopRun(fs, ws);

    expect(result).toEqual({ kind: "refused", reason: "No run is in progress" });
    expect(writes(fs)).toEqual([]);
  });
});

describe("statusLines", () => {
  it("gives each run its name, status and step, and a resume line after each unfinished one", () => {
    const lines = statusLines(ws, [
      { ...state, ticket: "FD-1", status: "done", step: "main-review", sessionId: "s-1" },
      { ...state, ticket: "FD-2", status: "stopped", step: "main-build", sessionId: "s-2" },
      { ...state, ticket: "FD-3", status: "running", step: null, sessionId: "s-3" },
    ]);

    expect(lines).toHaveLength(5);
    for (const part of ["FD-1", "done", "main-review"]) expect(lines[0]).toContain(part);
    for (const part of ["FD-2", "stopped", "main-build"]) expect(lines[1]).toContain(part);
    expect(lines[2]).toBe(`cd ${ws} && claude --resume s-2`);
    for (const part of ["FD-3", "running", "not started"]) expect(lines[3]).toContain(part);
    expect(lines[4]).toBe(`cd ${ws} && claude --resume s-3`);
  });

  it("gives no resume line for a finished or failed run", () => {
    const lines = statusLines(ws, [
      { ...state, ticket: "FD-1", status: "done", sessionId: "s-1" },
      { ...state, ticket: "FD-2", status: "failed", sessionId: "s-2" },
    ]);

    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain("--resume");
  });
});

describe("editRefusal", () => {
  it("refuses an edit while a run is in progress, naming the run", () => {
    expect(editRefusal({ ...state, status: "running" })).toMatch(/^Run FD-12 is in progress;/);
  });

  it.each(["stopped", "failed", "done"] as const)("allows an edit when the run is %s", (status) => {
    expect(editRefusal({ ...state, status })).toBeUndefined();
  });

  it("allows an edit with no run", () => {
    expect(editRefusal(undefined)).toBeUndefined();
  });
});

describe("runStateSchema", () => {
  it("keeps the status, frontier, branches, retries and failed step through a parse", () => {
    const full: RunState = {
      ...state,
      status: "failed",
      frontier: ["main-build", "main-test"],
      branches: { main: "feature/x", web: "feature/y" },
      retries: { "main-build": 2 },
      failed: "main-build",
    };

    expect(runStateSchema.parse(JSON.parse(canonicalJson(full)))).toEqual(full);
  });
});

describe("runStateSchema and clearedSessionId", () => {
  it("parses a state with a cleared session id and one without", () => {
    const cleared: RunState = { ...state, sessionId: "s-hub", clearedSessionId: "s-hub" };

    expect(runStateSchema.parse(JSON.parse(canonicalJson(cleared)))).toEqual(cleared);
    expect(runStateSchema.parse(JSON.parse(canonicalJson(state)))).toEqual(state);
  });
});

describe("runStateSchema and choices", () => {
  it("parses a state with choices and one from before runs had choices", () => {
    const withChoices: RunState = { ...state, choices: "auto mode" };

    expect(runStateSchema.parse(JSON.parse(canonicalJson(withChoices)))).toEqual(withChoices);
    expect(runStateSchema.parse(JSON.parse(canonicalJson(state))).choices).toBeUndefined();
  });
});

describe("runStateSchema and sessions", () => {
  it("parses a state with container sessions and one without", () => {
    const withSessions: RunState = {
      ...state,
      sessions: { alpha: { name: "fd-w1-alpha", sessionId: "s-alpha" } },
    };

    expect(runStateSchema.parse(JSON.parse(canonicalJson(withSessions)))).toEqual(withSessions);
    expect(runStateSchema.parse(JSON.parse(canonicalJson(state)))).not.toHaveProperty("sessions");
  });
});

describe("statusLines with container sessions", () => {
  it("prints the hub's resume line and no container's id", () => {
    const lines = statusLines(ws, [
      {
        ...state,
        status: "stopped",
        sessionId: "s-hub",
        sessions: { alpha: { name: "fd-w1-alpha", sessionId: "s-alpha" } },
      },
    ]);

    expect(lines).toContain(`cd ${ws} && claude --resume s-hub`);
    expect(lines.join("\n")).not.toContain("s-alpha");
  });
});

describe("sessionEndStops", () => {
  const none = new Set<string>();
  const hub: RunState = {
    ...state,
    sessionId: "s-hub",
    sessions: { alpha: { name: "fd-w1-alpha", sessionId: "s-alpha" } },
  };
  const ended = (sessionId: string, reason = "logout") => ({
    hook_event_name: "SessionEnd",
    session_id: sessionId,
    reason,
  });

  it("stops a running run when its hub session ends", () => {
    expect(sessionEndStops(hub, ended("s-hub"), none)).toBe(true);
  });

  it("leaves the run when another session ends", () => {
    expect(sessionEndStops(hub, ended("s-other"), none)).toBe(false);
  });

  it.each(["stopped", "failed", "done"] as const)("leaves a %s run alone", (status) => {
    expect(sessionEndStops({ ...hub, status }, ended("s-hub"), none)).toBe(false);
  });

  it("leaves a run with no recorded hub session alone", () => {
    expect(sessionEndStops(state, ended("s-hub"), none)).toBe(false);
  });

  it("stops the run when a container's session ends before its container finished", () => {
    expect(sessionEndStops(hub, ended("s-alpha"), none)).toBe(true);
  });

  it("leaves the run when a container's session ends after its container finished", () => {
    expect(sessionEndStops(hub, ended("s-alpha"), new Set(["alpha"]))).toBe(false);
  });

  it("keeps the run going when the hub's conversation is cleared", () => {
    expect(sessionEndStops(hub, ended("s-hub", "clear"), none)).toBe(false);
  });
});

describe("markCleared", () => {
  const hub: RunState = { ...state, sessionId: "s-hub" };

  it("records the hub's id as cleared when the hub's conversation is cleared", () => {
    expect(markCleared(hub, { session_id: "s-hub", reason: "clear" })).toStrictEqual({
      ...hub,
      clearedSessionId: "s-hub",
    });
  });

  it.each([
    ["another reason", { session_id: "s-hub", reason: "logout" }],
    ["another session", { session_id: "s-other", reason: "clear" }],
  ])("leaves the state unchanged for %s", (_name, payload) => {
    expect(markCleared(hub, payload)).toBe(hub);
  });
});

describe("adoptClearedHub", () => {
  const cleared: RunState = { ...state, sessionId: "s-hub", clearedSessionId: "s-hub" };
  const started = (source: string) => ({
    hook_event_name: "SessionStart",
    source,
    session_id: "s-hub2",
  });

  it("makes the new session the hub after the hub's conversation was cleared in the workspace", () => {
    expect(adoptClearedHub(cleared, started("clear"), true)).toStrictEqual({
      ...state,
      sessionId: "s-hub2",
    });
  });

  it.each([
    ["a start outside the workspace", cleared, started("clear"), false],
    ["a fresh start", cleared, started("startup"), true],
    ["a resume", cleared, started("resume"), true],
    ["a hub that was not cleared", { ...state, sessionId: "s-hub" }, started("clear"), true],
    [
      "a cleared id that is not the hub's",
      { ...cleared, clearedSessionId: "s-other" },
      started("clear"),
      true,
    ],
  ] as const)("leaves the state unchanged for %s", (_name, before, payload, inWorkspace) => {
    expect(adoptClearedHub(before, payload, inWorkspace)).toBe(before);
  });
});

describe("ticketSchema", () => {
  it("accepts a plain ticket id", () => {
    expect(ticketSchema.safeParse("FD-1").success).toBe(true);
  });

  it.each(["../x", "a/b", "", "active", "app-handoff", "session-states"])(
    "refuses %j",
    (ticket) => {
      expect(ticketSchema.safeParse(ticket).success).toBe(false);
    },
  );
});

describe("eventLine", () => {
  const at = "2026-12-02T00:00:00.000Z";
  const payload = { session_id: "abc", hook_event_name: "Stop", text: "a\nb" };

  it("ends in exactly one newline and holds no other", () => {
    const line = eventLine(payload, at);

    expect(line.endsWith("\n")).toBe(true);
    expect(line.split("\n")).toHaveLength(2);
  });

  it("parses back to the time, event, session id and payload", () => {
    expect(JSON.parse(eventLine(payload, at))).toEqual({
      at,
      event: "Stop",
      sessionId: "abc",
      payload,
    });
  });
});

describe("loopRoundLine", () => {
  const at = "2026-12-05T00:00:00.000Z";

  it("builds a LoopRound line that eventLineSchema keeps unchanged", () => {
    const line = loopRoundLine(at, "s-alpha", "l", "continue");

    expect(line).toEqual({
      at,
      event: "LoopRound",
      sessionId: "s-alpha",
      payload: { node: "l", decision: "continue" },
    });
    expect(eventLineSchema.parse(JSON.parse(JSON.stringify(line)))).toEqual(line);
  });
});

describe("loopRoundOf", () => {
  const at = "2026-12-05T00:00:00.000Z";
  const line = (event: string | null, payload: Record<string, unknown>) => ({
    at,
    event,
    sessionId: "s-alpha",
    payload,
  });

  it.each(["continue", "done"] as const)("reads the node and the %s decision", (decision) => {
    expect(loopRoundOf(loopRoundLine(at, "s-alpha", "l", decision))).toEqual({
      node: "l",
      decision,
    });
  });

  it.each([
    ["an Agent PostToolUse", line("PostToolUse", { node: "l", decision: "done" })],
    ["a Stop", line("Stop", { node: "l", decision: "done" })],
    ["another decision word", line("LoopRound", { node: "l", decision: "again" })],
    ["no node", line("LoopRound", { decision: "done" })],
  ])("reads nothing from %s", (_, event) => {
    expect(loopRoundOf(event)).toBeUndefined();
  });
});

describe("withSession", () => {
  it("records the payload's session_id exactly", () => {
    expect(withSession(state, { session_id: "abc" }).sessionId).toBe("abc");
  });

  it("keeps the hub's id once it is recorded", () => {
    expect(withSession({ ...state, sessionId: "s-hub" }, { session_id: "s-other" }).sessionId).toBe(
      "s-hub",
    );
  });

  it("never records a container session's id as the hub's", () => {
    const containers: RunState = {
      ...state,
      sessions: { alpha: { name: "fd-w1-alpha", sessionId: "s-alpha" } },
    };

    expect(withSession(containers, { session_id: "s-alpha" }).sessionId).toBeNull();
    expect(
      withSession({ ...containers, sessionId: "s-hub" }, { session_id: "s-alpha" }).sessionId,
    ).toBe("s-hub");
  });

  it.each([{}, { session_id: 7 }, { session_id: null }])(
    "keeps the session id when the payload's session_id is not a string: %j",
    (payload) => {
      expect(withSession({ ...state, sessionId: "kept" }, payload).sessionId).toBe("kept");
    },
  );
});

describe("renderStateMd", () => {
  it("shows no null for a run with no step, session name or session id", () => {
    expect(renderStateMd({ ...state, step: null, sessionName: null })).not.toContain("null");
  });

  it("shows the session id once it is set", () => {
    expect(renderStateMd({ ...state, sessionId: "abc-123" })).toContain("abc-123");
  });
});

describe("the run folder module", () => {
  it("names no hand-off folder for app-driven sessions", async () => {
    expect(await import("../../../src/core/run/run-folder.js")).not.toHaveProperty(
      "appHandoffFolder",
    );
  });
});
