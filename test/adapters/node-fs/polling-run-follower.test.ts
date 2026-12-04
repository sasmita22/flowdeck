import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPollingRunFollower } from "../../../src/adapters/node-fs/polling-run-follower.js";

const intervalMs = 20;
const settled = intervalMs * 6;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (done: () => boolean, limitMs = 5_000) => {
  const deadline = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(5);
  }
};

const timers = () =>
  process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;

type Update = { state: string | null; lines: string[] };

const lineOf = (n: number) => JSON.stringify({ at: `2026-12-03T10:00:0${n}Z`, event: "Stop" });

describe("createPollingRunFollower", () => {
  const follower = createPollingRunFollower({ intervalMs });
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "fd polling follower "));
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  describe("followRun", () => {
    let runDir: string;
    let updates: Update[];
    const lines = () => updates.flatMap((update) => update.lines);
    const states = () => updates.map((update) => update.state).filter((state) => state !== null);

    beforeEach(() => {
      runDir = join(home, "workspaces", "w1", "runs", "FD-1");
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, "state.json"), '{"status":"running"}');
      writeFileSync(join(runDir, "events.jsonl"), "");
      updates = [];
    });

    it("delivers two appended full lines exactly once", async () => {
      const unfollow = follower.followRun(runDir, (update) => updates.push(update));
      await sleep(settled);

      appendFileSync(join(runDir, "events.jsonl"), `${lineOf(1)}\n${lineOf(2)}\n`);
      await until(() => lines().length >= 2);
      await sleep(settled);
      unfollow();

      expect(lines()).toEqual([lineOf(1), lineOf(2)]);
    });

    it("keeps delivering appended lines after state.json fails to read", async () => {
      rmSync(join(runDir, "state.json"));
      mkdirSync(join(runDir, "state.json"));
      const unfollow = follower.followRun(runDir, (update) => updates.push(update));
      await sleep(settled);

      appendFileSync(join(runDir, "events.jsonl"), `${lineOf(4)}\n`);
      await until(() => lines().length >= 1);
      unfollow();

      expect(lines()).toEqual([lineOf(4)]);
    });

    it("holds back a line written without its newline, then delivers it whole once completed", async () => {
      const unfollow = follower.followRun(runDir, (update) => updates.push(update));
      const whole = lineOf(3);
      const cut = 12;

      appendFileSync(join(runDir, "events.jsonl"), whole.slice(0, cut));
      await sleep(settled);
      expect(lines()).toEqual([]);

      appendFileSync(join(runDir, "events.jsonl"), `${whole.slice(cut)}\n`);
      await until(() => lines().length >= 1);
      await sleep(settled);
      unfollow();

      expect(lines()).toEqual([whole]);
    });

    it("delivers the new text of a rewritten state.json", async () => {
      const unfollow = follower.followRun(runDir, (update) => updates.push(update));
      await sleep(settled);
      const rewritten = '{"status":"stopped","step":"plan"}';

      writeFileSync(join(runDir, "state.json"), rewritten);
      const later = new Date(Date.now() + 5_000);
      utimesSync(join(runDir, "state.json"), later, later);
      await until(() => states().includes(rewritten));
      unfollow();

      expect(states().at(-1)).toBe(rewritten);
    });

    it("delivers nothing after unfollow and leaves no timer behind", async () => {
      await sleep(settled);
      const before = timers();
      const unfollow = follower.followRun(runDir, (update) => updates.push(update));
      await sleep(settled);

      unfollow();
      const delivered = updates.length;
      appendFileSync(join(runDir, "events.jsonl"), `${lineOf(4)}\n`);
      writeFileSync(join(runDir, "state.json"), '{"status":"done"}');
      await sleep(settled);

      expect(updates.length).toBe(delivered);
      expect(lines()).not.toContain(lineOf(4));
      expect(timers()).toBe(before);
    });
  });

  describe("followRuns", () => {
    const runsOf = (ws: string) => join(home, "workspaces", ws, "runs");
    let changes: number;

    beforeEach(() => {
      mkdirSync(join(runsOf("w1"), "FD-1"), { recursive: true });
      writeFileSync(join(runsOf("w1"), "FD-1", "state.json"), '{"status":"running"}');
      changes = 0;
    });

    const followQuietly = async () => {
      const unfollow = follower.followRuns(home, () => changes++);
      await sleep(settled);
      changes = 0;
      return unfollow;
    };

    it("stays quiet while no state.json changes", async () => {
      const unfollow = await followQuietly();

      await sleep(settled);
      unfollow();

      expect(changes).toBe(0);
    });

    it("fires when a run's state.json is created in a workspace", async () => {
      const unfollow = await followQuietly();

      mkdirSync(join(runsOf("w1"), "FD-2"), { recursive: true });
      writeFileSync(join(runsOf("w1"), "FD-2", "state.json"), '{"status":"running"}');
      await until(() => changes > 0);
      unfollow();

      expect(changes).toBeGreaterThan(0);
    });

    it("fires when an existing state.json changes", async () => {
      const unfollow = await followQuietly();

      const path = join(runsOf("w1"), "FD-1", "state.json");
      writeFileSync(path, '{"status":"stopped"}');
      const later = new Date(Date.now() + 5_000);
      utimesSync(path, later, later);
      await until(() => changes > 0);
      unfollow();

      expect(changes).toBeGreaterThan(0);
    });

    it("fires nothing after unfollow and leaves no timer behind", async () => {
      await sleep(settled);
      const before = timers();
      const unfollow = await followQuietly();

      unfollow();
      mkdirSync(join(runsOf("w1"), "FD-3"), { recursive: true });
      writeFileSync(join(runsOf("w1"), "FD-3", "state.json"), '{"status":"running"}');
      await sleep(settled);

      expect(changes).toBe(0);
      expect(timers()).toBe(before);
    });
  });
});
