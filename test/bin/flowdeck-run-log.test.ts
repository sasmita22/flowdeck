import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeFileSystem } from "../../src/adapters/node-fs/node-file-system.js";
import { canonicalJson } from "../../src/core/compiler/canonical-json.js";
import {
  activeRunPath,
  eventLine,
  openRun,
  renderStateMd,
  runFolder,
  runStateSchema,
  stateLockFile,
  type RunInput,
  type RunState,
} from "../../src/core/run/run-folder.js";
import { runsFolder } from "../../src/core/run/workspace.js";

const scriptPath = fileURLToPath(new URL("../../bin/flowdeck-run-log.ts", import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const payloadOf = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/hooks/${name}`, import.meta.url), "utf8"));

const stop = payloadOf("stop.json");
const postToolUse = payloadOf("post-tool-use.json");

const appClosedEnv = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("FLOWDECK_")));

const hookArgs = (ws: string, flags: readonly string[] = []) => [
  "--import",
  tsxLoader,
  scriptPath,
  ws,
  ...flags,
];

const runHook = (ws: string, input: string, flags: readonly string[] = []) =>
  spawnSync(process.execPath, hookArgs(ws, flags), {
    input,
    env: appClosedEnv(),
    encoding: "utf8",
  });

const startHook = (ws: string, input: string) => {
  const child = spawn(process.execPath, hookArgs(ws), {
    env: appClosedEnv(),
    stdio: ["pipe", "ignore", "ignore"],
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  child.stdin.end(input);
  return { child, closed };
};

const runHookAsync = (ws: string, input: string) => startHook(ws, input).closed;

const sessionStart = {
  hook_event_name: "SessionStart",
  session_id: "a3c1f0de-5b8e-4c2a-9f6d-7e1b2c3d4e5f",
  source: "startup",
};

const waitFor = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ticket = "FD-1";

const input = (ws: string): RunInput => ({
  brief: `${ticket} Log hook events with the app closed`,
  frontier: ["session-1-plan"],
  branches: { android: "flowdeck/fix-login" },
  repo: "/repos/android",
  branch: "flowdeck/fix-login",
  worktree: `${ws}/android`,
});

const opened = (ws: string): RunState => ({
  ...input(ws),
  ticket,
  step: null,
  sessionName: null,
  sessionId: null,
  status: "running",
  retries: {},
  failed: null,
});

const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();

const readIfFile = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

describe("flowdeck-run-log, with the app closed", () => {
  let root: string;
  let ws: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "fd run log "));
    ws = join(root, "ws");
    mkdirSync(ws);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const folder = () => runFolder(ws, ticket);
  const events = () => readFileSync(`${folder()}/events.jsonl`, "utf8");
  const eventLines = () => events().split("\n").slice(0, -1);
  const stateJson = () => readFileSync(`${folder()}/state.json`, "utf8");
  const openTheRun = () => openRun(new NodeFileSystem(), ws, input(ws));

  describe("in an open run", () => {
    beforeEach(openTheRun);

    it("appends the Stop event as one line", () => {
      const result = runHook(ws, JSON.stringify(stop));

      expect(result.status).toBe(0);
      const lines = eventLines();
      expect(lines).toHaveLength(1);
      const { at } = JSON.parse(lines[0] ?? "") as { at: string };
      expect(new Date(at).toISOString()).toBe(at);
      expect(events()).toBe(eventLine(stop, at));
    });

    it("records the payload's session id in state.json and state.md", () => {
      runHook(ws, JSON.stringify(stop));

      const state = runStateSchema.parse(JSON.parse(stateJson()));
      expect(state).toStrictEqual({ ...opened(ws), sessionId: stop.session_id });
      expect(stateJson()).toBe(canonicalJson(state));
      expect(readFileSync(`${folder()}/state.md`, "utf8")).toBe(renderStateMd(state));
      expect(readFileSync(`${folder()}/state.md`, "utf8")).toContain(String(stop.session_id));
    });

    it("leaves the first line byte-identical and adds one for a second event", () => {
      runHook(ws, JSON.stringify(stop));
      const first = events();

      const result = runHook(ws, JSON.stringify(postToolUse));

      expect(result.status).toBe(0);
      expect(events().startsWith(first)).toBe(true);
      const lines = eventLines();
      expect(lines).toHaveLength(2);
      const { at } = JSON.parse(lines[1] ?? "") as { at: string };
      expect(`${lines[1]}\n`).toBe(eventLine(postToolUse, at));
    });

    it("keeps every line whole when 20 hooks run at once", async () => {
      const statuses = await Promise.all(
        Array.from({ length: 20 }, (_, n) =>
          runHookAsync(ws, JSON.stringify({ ...stop, last_assistant_message: `reply ${n}` })),
        ),
      );

      expect(statuses).toEqual(Array.from({ length: 20 }, () => 0));
      const lines = eventLines();
      expect(lines).toHaveLength(20);
      const replies = lines.map(
        (line) =>
          (JSON.parse(line) as { payload: { last_assistant_message: string } }).payload
            .last_assistant_message,
      );
      expect(replies.sort()).toEqual(Array.from({ length: 20 }, (_, n) => `reply ${n}`).sort());
    });

    it("waits for a held state lock before it writes the session id", async () => {
      const lock = `${folder()}/${stateLockFile}`;
      writeFileSync(lock, "");
      const before = stateJson();

      const { child, closed } = startHook(ws, JSON.stringify(sessionStart));
      await waitFor(() => events() !== "");
      await sleep(200);

      expect(stateJson()).toBe(before);
      expect(child.exitCode).toBeNull();

      rmSync(lock);
      expect(await closed).toBe(0);
      expect(runStateSchema.parse(JSON.parse(stateJson())).sessionId).toBe(sessionStart.session_id);
    });

    it("keeps the run's status, frontier, branches, retries and failed step when it writes the session id", () => {
      const state: RunState = {
        ...opened(ws),
        status: "failed",
        frontier: ["session-1-review"],
        branches: { android: "flowdeck/fix-login", ios: "flowdeck/fix-login-ios" },
        retries: { "session-1-plan": 2 },
        failed: "session-1-plan",
      };
      writeFileSync(`${folder()}/state.json`, canonicalJson(state));

      runHook(ws, JSON.stringify(sessionStart));

      expect(runStateSchema.parse(JSON.parse(stateJson()))).toStrictEqual({
        ...state,
        sessionId: sessionStart.session_id,
      });
    });

    it("keeps the hub's session id when a container session logs, and logs its events", () => {
      const state: RunState = {
        ...opened(ws),
        sessionId: "s-hub",
        sessions: { alpha: { name: "fd-w1-alpha", sessionId: "s-alpha" } },
      };
      writeFileSync(`${folder()}/state.json`, canonicalJson(state));

      runHook(ws, JSON.stringify({ ...sessionStart, session_id: "s-alpha" }));
      runHook(ws, JSON.stringify({ ...stop, session_id: "s-alpha" }));

      expect(runStateSchema.parse(JSON.parse(stateJson())).sessionId).toBe("s-hub");
      expect(
        eventLines().map((line) => (JSON.parse(line) as { sessionId: string }).sessionId),
      ).toEqual(["s-alpha", "s-alpha"]);
    });

    it("logs a session start from an older build's hook that still passes --app-session", () => {
      const result = runHook(ws, JSON.stringify(sessionStart), ["--app-session"]);

      expect(result.status).toBe(0);
      expect(eventLines()).toHaveLength(1);
      expect(runStateSchema.parse(JSON.parse(stateJson())).sessionId).toBe(sessionStart.session_id);
    });

    it("appends nothing and keeps state.json for stdin that is not JSON", () => {
      const before = stateJson();

      const result = runHook(ws, "not json {");

      expect(result.status).toBe(0);
      expect(events()).toBe("");
      expect(stateJson()).toBe(before);
    });
  });

  it("creates nothing under runs/ when no run is open", () => {
    const result = runHook(ws, JSON.stringify(stop));

    expect(result.status).toBe(0);
    expect(existsSync(runsFolder(ws))).toBe(false);
    expect(filesUnder(root)).toEqual(["ws"]);
  });

  it("writes nothing outside runs/ when runs/active climbs out of it", () => {
    const escape = join(ws, "escape");
    const state = { ...opened(ws), ticket: "escape" };
    mkdirSync(escape);
    writeFileSync(join(escape, "state.json"), canonicalJson(state));
    writeFileSync(join(escape, "state.md"), renderStateMd(state));
    writeFileSync(join(escape, "events.jsonl"), "");
    mkdirSync(runsFolder(ws));
    writeFileSync(activeRunPath(ws), "../escape");
    const before = filesUnder(root).map((path) => [path, readIfFile(join(root, path))]);

    const result = runHook(ws, JSON.stringify(stop));

    expect(result.status).toBe(0);
    expect(filesUnder(root).map((path) => [path, readIfFile(join(root, path))])).toEqual(before);
  });
});
