import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EnginePush } from "../../../src/app/engine/protocol.js";
import { createRunRelay, stopEngine } from "../../../src/app/main/run.js";

const runState = (status: "running" | "done", runId = "run-1"): EnginePush => ({
  push: "run-state",
  value: {
    runId,
    status,
    brief: "",
    sessionId: null,
    resumeCommand: null,
    events: [],
    steps: [{ node: "p1", state: status === "done" ? "done" : "next" }],
    sessions: [],
  },
});

const stateOf = (push: EnginePush) => (push.push === "run-state" ? push.value : null);

describe("createRunRelay", () => {
  it("sends each pushed run state once, in order", () => {
    const sent: unknown[] = [];
    const relay = createRunRelay({ send: (state) => sent.push(state) });

    relay.onPush(runState("running", "run-1"));
    relay.onPush(runState("running", "run-2"));
    relay.onPush(runState("done", "run-1"));

    expect(sent).toEqual([
      stateOf(runState("running", "run-1")),
      stateOf(runState("running", "run-2")),
      stateOf(runState("done", "run-1")),
    ]);
  });

  it("ignores a session push, sending nothing", () => {
    const sent: unknown[] = [];
    const relay = createRunRelay({ send: (state) => sent.push(state) });

    relay.onPush({ push: "session", runId: "run-1", value: "fd-run-x" });

    expect(sent).toEqual([]);
  });

  it("tells the window of each runs-changed push, without sending a run state", () => {
    const sent: unknown[] = [];
    let changes = 0;
    const relay = createRunRelay({
      send: (state) => sent.push(state),
      sendRunsChanged: () => changes++,
    });

    relay.onPush(runState("running"));
    relay.onPush({ push: "runs-changed" });
    relay.onPush({ push: "runs-changed" });

    expect(changes).toBe(2);
    expect(sent).toEqual([stateOf(runState("running"))]);
  });

  it("tells nothing of a runs change for a run-state push", () => {
    let changes = 0;
    const relay = createRunRelay({ send: () => undefined, sendRunsChanged: () => changes++ });

    relay.onPush(runState("done"));

    expect(changes).toBe(0);
  });
});

describe("stopEngine", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("kills the engine once and resolves exited when it exits before the timeout", async () => {
    const kill = vi.fn();
    let exit: (code: number) => void = () => undefined;
    const exited = new Promise<number>((resolve) => (exit = resolve));

    const stopped = stopEngine({ kill, exited, timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(500);
    exit(0);

    await expect(stopped).resolves.toBe("exited");
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("resolves timed-out once the timeout passes without the engine exiting", async () => {
    const kill = vi.fn();
    let result: string | undefined;

    void stopEngine({ kill, exited: new Promise(() => undefined), timeoutMs: 1000 }).then(
      (value) => (result = value),
    );
    await vi.advanceTimersByTimeAsync(999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(result).toBe("timed-out");
    expect(kill).toHaveBeenCalledTimes(1);
  });
});
