import { describe, expect, it } from "vitest";
import { FakeRunLock } from "./fake-run-lock.js";

const gate = () => {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("FakeRunLock", () => {
  it("runs two overlapping calls on the same folder one after the other", async () => {
    const lock = new FakeRunLock();
    const first = gate();
    const order: string[] = [];

    const a = lock.withLock("/ws/runs/FD-1", async () => {
      order.push("a start");
      await first.opened;
      order.push("a end");
      return "a";
    });
    const b = lock.withLock("/ws/runs/FD-1", async () => {
      order.push("b start");
      return "b";
    });
    await tick();
    expect(order).toEqual(["a start"]);
    first.open();

    expect(await Promise.all([a, b])).toEqual(["a", "b"]);
    expect(order).toEqual(["a start", "a end", "b start"]);
  });

  it("lets calls on different folders overlap", async () => {
    const lock = new FakeRunLock();
    const first = gate();
    const started: string[] = [];

    const a = lock.withLock("/ws/runs/FD-1", async () => {
      started.push("FD-1");
      await first.opened;
    });
    const b = lock.withLock("/ws/runs/FD-2", async () => {
      started.push("FD-2");
    });
    await b;

    expect(started).toEqual(["FD-1", "FD-2"]);
    first.open();
    await a;
  });

  it("reports a folder held only while work runs in it, and frees it when the work throws", async () => {
    const lock = new FakeRunLock();
    const first = gate();
    expect(lock.held("/ws/runs/FD-1")).toBe(false);

    const a = lock.withLock("/ws/runs/FD-1", () => first.opened);
    await tick();
    expect(lock.held("/ws/runs/FD-1")).toBe(true);
    expect(lock.held("/ws/runs/FD-2")).toBe(false);
    first.open();
    await a;
    expect(lock.held("/ws/runs/FD-1")).toBe(false);

    await expect(
      lock.withLock("/ws/runs/FD-1", async () => {
        throw new Error("the step failed");
      }),
    ).rejects.toThrow("the step failed");
    expect(lock.held("/ws/runs/FD-1")).toBe(false);
    expect(await lock.withLock("/ws/runs/FD-1", async () => "after")).toBe("after");
  });
});
