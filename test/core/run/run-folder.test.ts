import { describe, expect, it } from "vitest";
import {
  eventLine,
  openRun,
  renderStateMd,
  runStateSchema,
  ticketSchema,
  withSession,
  type RunState,
} from "../../../src/core/run/run-folder.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";

const ws = "/fd/workspaces/b1";
const run = `${ws}/runs/FD-1`;

const input = {
  ticket: "FD-1",
  brief: "Fix the login crash",
  repo: "/work/carousell-android",
  branch: "flowdeck/fix-login",
  worktree: `${ws}/android`,
  step: "session-1-plan",
  sessionName: "fd-x",
};

const state: RunState = { ...input, sessionId: null };

const writes = (fs: FakeFileSystem) =>
  fs.calls.filter((call) =>
    ["writeFile", "writePrivateFile", "replaceFile", "mkdir"].includes(call.method),
  );

describe("openRun", () => {
  it("writes state.json holding every field, with no session id yet", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, input);

    const parsed = runStateSchema.parse(JSON.parse(await fs.readFile(`${run}/state.json`)));
    expect(parsed).toEqual({ ...input, sessionId: null });
  });

  it("opens a run with no step and no session name yet", async () => {
    const fs = new FakeFileSystem();
    const unstarted = { ...input, step: null, sessionName: null };

    await openRun(fs, ws, unstarted);

    const parsed = runStateSchema.parse(JSON.parse(await fs.readFile(`${run}/state.json`)));
    expect(parsed).toEqual({ ...unstarted, sessionId: null });
  });

  it("writes state.md as plain text naming every field", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, input);

    const md = await fs.readFile(`${run}/state.md`);
    expect(() => JSON.parse(md)).toThrow();
    for (const value of Object.values(input)) expect(md).toContain(value);
  });

  it("writes an empty events.jsonl", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, input);

    expect(await fs.readFile(`${run}/events.jsonl`)).toBe("");
  });

  it("makes an empty handoff folder in the run's folder", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, input);

    expect(fs.calls).toContainEqual({ method: "mkdir", path: `${run}/handoff` });
    expect(await fs.exists(`${run}/handoff`)).toBe(true);
    expect(await fs.list(`${run}/handoff`)).toEqual([]);
  });

  it("points runs/active at the ticket", async () => {
    const fs = new FakeFileSystem();

    await openRun(fs, ws, input);

    expect(await fs.readFile(`${ws}/runs/active`)).toBe("FD-1");
  });

  it("refuses a second run of the same ticket and changes nothing", async () => {
    const fs = new FakeFileSystem();
    await openRun(fs, ws, input);
    const before = writes(fs).length;
    const stateJson = await fs.readFile(`${run}/state.json`);

    await expect(openRun(fs, ws, { ...input, brief: "Another brief" })).rejects.toThrow();

    expect(writes(fs)).toHaveLength(before);
    expect(await fs.readFile(`${run}/state.json`)).toBe(stateJson);
    expect(await fs.readFile(`${ws}/runs/active`)).toBe("FD-1");
  });
});

describe("ticketSchema", () => {
  it("accepts a plain ticket id", () => {
    expect(ticketSchema.safeParse("FD-1").success).toBe(true);
  });

  it.each(["../x", "a/b", "", "active", "app-handoff"])("refuses %j", (ticket) => {
    expect(ticketSchema.safeParse(ticket).success).toBe(false);
  });

  it.each(["../x", "a/b", "", "active", "app-handoff"])(
    "makes openRun throw for %j before writing anything",
    async (ticket) => {
      const fs = new FakeFileSystem();

      await expect(openRun(fs, ws, { ...input, ticket })).rejects.toThrow();

      expect(writes(fs)).toEqual([]);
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

describe("withSession", () => {
  it("records the payload's session_id exactly", () => {
    expect(withSession(state, { session_id: "abc" }).sessionId).toBe("abc");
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
