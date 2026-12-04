import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withRunLockAsync } from "../../../bin/run-lock.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import { createNodeRunLock } from "../../../src/adapters/node-fs/node-run-lock.js";
import { createPollingRunFollower } from "../../../src/adapters/node-fs/polling-run-follower.js";
import {
  createEngineHandler,
  type EngineHandler,
  type EngineHandlerOptions,
} from "../../../src/app/engine/engine-handler.js";
import type { EnginePush, EngineResponse } from "../../../src/app/engine/protocol.js";
import { buildIdentityFile } from "../../../src/core/compiler/build-identity.js";
import {
  layDown,
  lockBuild,
  lockedFiles,
  workspaceDir,
  type BuildDeps,
} from "../../../src/core/compiler/build.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import type { Manifest } from "../../../src/core/compiler/lower.js";
import { withPluginCopies } from "../../../src/core/compiler/plugin-copies.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import {
  closeRun,
  openRun,
  resumeCommand,
  runFolder,
  stopFilePath,
  stopRun,
} from "../../../src/core/run/run-folder.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";
import { FakeConnectorSource } from "../../fakes/fake-connector-source.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeGitState } from "../../fakes/fake-git-state.js";
import { FakePullRequests } from "../../fakes/fake-pull-requests.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import { fakeEngineBuildOptions } from "../../fixtures/fake-build-deps.js";
import { fakeClaudeSession } from "../../fixtures/fake-claude-session.js";
import { sessionsWorkflow, wire } from "../../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";

const workspaceRunScript = fileURLToPath(
  new URL("../../../bin/flowdeck-workspace-run.ts", import.meta.url),
);
const runLogScript = fileURLToPath(new URL("../../../bin/flowdeck-run-log.ts", import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../../fixtures/hooks/${name}`, import.meta.url), "utf8"));

const workspaceId = "b1111111-0000-4000-8000-000000000184";
const slug = "web";
const plan = "workspace-1-plan";
const buildStep = "workspace-1-build";
const check = "workspace-1-check";
const review = "session-1-review";
const sessionId = "a3c1f0de-5b8e-4c2a-9f6d-7e1b2c3d4e5f";
const followMs = 20;

const deps = (repo: string): BuildDeps["workspace"] => ({
  id: workspaceId,
  name: "fix-login",
  repo,
  base: "main",
  branch: "flowdeck/fix-login",
  branchCreated: true,
  values: {},
  runLogScript: "flowdeck-run-log",
  workspaceRunScript: "flowdeck-workspace-run",
});

const chainedFlow = (repo: string): Flow => {
  const base = sessionsWorkflow([{ name: slug, repo, branch: "main", members: ["Review"] }], {
    workspace: ["Plan", "Build", "Check"],
  });
  return parseFlow({
    ...base,
    wires: [
      ...base.wires.filter((each) => each.from.node !== "workspace-1"),
      wire("workspace-1", "flow-out", "session-1", "flow-in"),
      wire("session-1", "flow-out", "canvas-stop", "in"),
    ],
  });
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (done: () => boolean, limitMs = 10_000) => {
  const deadline = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(10);
  }
};

type RunDetailValue = {
  runId?: string;
  status: string;
  events: { event: string | null; payload: Record<string, unknown> }[];
  steps: { node: string; state: string }[];
};

describe("workspace runs seen, followed and stopped by the app", () => {
  let home: string;
  let ws: string;
  let repo: TmpRepo;
  let pushes: EnginePush[];
  const fs = new NodeFileSystem();

  const script = (path: string, args: readonly string[], input: string) =>
    spawnSync(process.execPath, ["--import", tsxLoader, path, ...args], {
      input,
      encoding: "utf8",
    });

  const runLog = (payload: Record<string, unknown>) =>
    script(runLogScript, [ws], JSON.stringify(payload));
  const hook = (mode: string, payload: Record<string, unknown>) =>
    script(workspaceRunScript, [mode, ws], JSON.stringify(payload));

  const dispatch = (node: string) => ({
    ...fixture("pre-tool-use.json"),
    cwd: ws,
    session_id: sessionId,
    tool_name: "Agent",
    tool_input: {
      description: "Run a step",
      prompt: `NODE ${node}\nGo`,
      subagent_type: "fix-login-workspace:plan",
    },
  });

  const ended = (node: string) => ({
    ...fixture("post-tool-use-agent.json"),
    cwd: ws,
    session_id: sessionId,
    tool_name: "Agent",
    tool_input: {
      description: "Run a step",
      prompt: `NODE ${node}\nGo`,
      subagent_type: "fix-login-workspace:plan",
    },
  });

  const finishStep = (node: string) => {
    expect(runLog(ended(node)).status).toBe(0);
    expect(hook("outcome", ended(node)).status).toBe(0);
  };

  const deniedReason = (stdout: string): string | undefined =>
    stdout.trim() === ""
      ? undefined
      : (
          JSON.parse(stdout) as {
            hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
          }
        ).hookSpecificOutput.permissionDecisionReason;

  const lay = async () => {
    const laid = await layDown(chainedFlow(repo.path), { home, workspace: deps(repo.path) });
    if (!laid.ok) throw new Error(JSON.stringify(laid.errors));
    const manifest = JSON.parse(
      laid.files.find((file) => file.path === "manifest.json")?.content ?? "",
    ) as Manifest;
    ws = workspaceDir(home, workspaceId);
    await lockBuild(
      fs,
      ws,
      lockedFiles(withPluginCopies(laid.files, manifest.containers), manifest),
    );
    writeFileSync(
      join(ws, buildIdentityFile),
      canonicalJson({
        name: "fix-login",
        createdAt: 1_700,
        containers: [
          {
            container: slug,
            repo: repo.path,
            base: "main",
            branch: "flowdeck/fix-login",
            branchCreated: true,
            worktree: `${ws}/sessions/${slug}/repo`,
          },
        ],
      }),
    );
  };

  const open = async (brief: string) => {
    const opened = await openRun(fs, ws, {
      brief,
      frontier: [plan],
      branches: {},
      repo: repo.path,
      branch: "flowdeck/fix-login",
      worktree: ws,
    });
    if (opened.kind !== "opened") throw new Error(opened.reason);
  };

  const handlerOf = (): EngineHandler => {
    const claude = fakeClaudeSession();
    const options: EngineHandlerOptions = {
      version: "1.2.3",
      openStores: () => ({ flows: new FakeFlowStore() }),
      buildProgress: new FakeBuildProgressStore(),
      home,
      publish: (push) => pushes.push(push),
      prepareHooks: () => ({
        kind: "ok",
        nodePath: process.execPath,
        hookScriptPath: `${home}/hooks/flowdeck-hook.cjs`,
        guardScriptPath: `${home}/hooks/flowdeck-build-guard.cjs`,
        webGuardScriptPath: `${home}/hooks/flowdeck-web-guard.cjs`,
      }),
      ...fakeEngineBuildOptions(fs),
      fs,
      connectors: new FakeConnectorSource({}),
      run: {
        now: Date.now,
        startEvents: claude.startEvents,
      },
      worktree: new FakeWorktree(),
      gitState: new FakeGitState(),
      transcriptTurns: async () => [],
      pullRequests: new FakePullRequests(),
      claudeConfig: {
        projectsDir: `${home}/claude/projects`,
        claudeJson: `${home}/claude/.claude.json`,
      },
      runLock: createNodeRunLock(),
      runFollower: createPollingRunFollower({ intervalMs: followMs }),
    };
    return createEngineHandler(options);
  };

  const valueOf = async (handler: EngineHandler, type: string, payload?: unknown) => {
    const response = await handler.handle({ id: 1, type: type as never, payload });
    if (!response.ok) throw new Error(`${type} failed: ${response.error}`);
    return response.value;
  };

  const refusalOf = async (handler: EngineHandler, type: string, payload: unknown) => {
    const response = await handler.handle({ id: 1, type: type as never, payload });
    if (!response.ok) return response.error;
    const value = response.value as { ok?: boolean; message?: string } | null;
    return value?.ok === false ? value.message : undefined;
  };

  const runId = (name: string) => `${workspaceId}/${name}`;
  const statusOf = (name: string): string =>
    (JSON.parse(readFileSync(`${runFolder(ws, name)}/state.json`, "utf8")) as { status: string })
      .status;
  const filesOf = (name: string) =>
    Object.fromEntries(
      readdirSync(runFolder(ws, name), { recursive: true, encoding: "utf8" })
        .map((file) => join(runFolder(ws, name), file))
        .filter((path) => statSync(path).isFile())
        .sort()
        .map((path) => [path, readFileSync(path, "utf8")]),
    );
  const runStates = () =>
    pushes
      .filter((push) => push.push === "run-state")
      .map((push) => push.value as unknown as RunDetailValue);

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "fd-workspace-runs-")));
    repo = await createTmpRepo({ commit: true });
    pushes = [];
    await lay();
    await open("FD-1 Fix the login");
    await closeRun(fs, ws);
    await open("FD-2 Fix the logout");
    expect(
      runLog({ hook_event_name: "SessionStart", session_id: sessionId, source: "startup" }).status,
    ).toBe(0);
    expect(deniedReason(hook("guard", dispatch(plan)).stdout)).toBeUndefined();
    finishStep(plan);
  });

  afterEach(async () => {
    rmSync(home, { recursive: true, force: true });
    await repo.cleanup();
  });

  it("AC-01: lists runs the terminal wrote before the app started, and loads one's steps and resume command", async () => {
    const handler = handlerOf();

    const runs = (await valueOf(handler, "list-runs")) as { id: string; status: string }[];

    expect(runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: runId("FD-1"), ticket: "FD-1", status: "done" }),
        expect.objectContaining({ id: runId("FD-2"), ticket: "FD-2", status: "running" }),
      ]),
    );
    expect(runs).toHaveLength(2);
    expect(await valueOf(handler, "load-run", { runId: runId("FD-2") })).toEqual(
      expect.objectContaining({
        status: "running",
        sessionId,
        resumeCommand: resumeCommand(ws, sessionId),
        steps: [
          { node: plan, state: "done" },
          { node: buildStep, state: "next" },
          { node: check, state: "waiting" },
          { node: review, state: "waiting" },
        ],
      }),
    );
  });

  it("AC-02: pushes a followed run's new event and step state as the terminal writes them, until unfollowed", async () => {
    const handler = handlerOf();
    await valueOf(handler, "follow-run", { runId: runId("FD-2") });
    await sleep(followMs * 5);

    expect(deniedReason(hook("guard", dispatch(buildStep)).stdout)).toBeUndefined();
    finishStep(buildStep);
    const buildDone = (value: RunDetailValue) =>
      value.steps.some((step) => step.node === buildStep && step.state === "done");
    await until(() => runStates().some(buildDone));

    const pushed = runStates().find(buildDone);
    expect(pushed).toEqual(
      expect.objectContaining({
        runId: runId("FD-2"),
        status: "running",
        steps: expect.arrayContaining([
          { node: buildStep, state: "done" },
          { node: check, state: "next" },
        ]),
      }),
    );
    expect(
      pushed?.events.some(
        ({ event, payload }) =>
          event === "PostToolUse" &&
          JSON.stringify(payload["tool_input"]).includes(`NODE ${buildStep}`),
      ),
    ).toBe(true);

    await valueOf(handler, "unfollow-run", { runId: runId("FD-2") });
    await sleep(followMs * 5);
    const seen = pushes.length;
    finishStep(check);
    await sleep(followMs * 10);

    expect(pushes.length).toBe(seen);
  });

  it("AC-03: stops a running run so the terminal's guard denies its next dispatch", async () => {
    const handler = handlerOf();
    expect(deniedReason(hook("guard", dispatch(buildStep)).stdout)).toBeUndefined();

    expect(await refusalOf(handler, "stop-run", { runId: runId("FD-2") })).toBeUndefined();

    expect(existsSync(stopFilePath(ws, "FD-2"))).toBe(true);
    expect(statusOf("FD-2")).toBe("stopped");
    expect(deniedReason(hook("guard", dispatch(buildStep)).stdout)).toContain("FD-2");
  });

  it("refuses to stop a run that is done, and writes nothing", async () => {
    const handler = handlerOf();
    const before = filesOf("FD-1");

    expect(await refusalOf(handler, "stop-run", { runId: runId("FD-1") })).toBe(
      "Run FD-1 is not in progress",
    );

    expect(filesOf("FD-1")).toEqual(before);
    expect(existsSync(stopFilePath(ws, "FD-1"))).toBe(false);
  });

  it("refuses to stop a stopped run while another run is active, leaving the active run untouched", async () => {
    const stopped = await stopRun(fs, ws);
    if (stopped.kind !== "stopped") throw new Error(stopped.reason);
    await open("FD-3 Fix the signup");
    const before = filesOf("FD-3");
    const handler = handlerOf();

    expect(await refusalOf(handler, "stop-run", { runId: runId("FD-2") })).toBe(
      "Run FD-2 is not in progress",
    );

    expect(filesOf("FD-3")).toEqual(before);
    expect(statusOf("FD-3")).toBe("running");
    expect(existsSync(stopFilePath(ws, "FD-3"))).toBe(false);
  });

  it("waits for the terminal's run lock before stopping", async () => {
    const handler = handlerOf();
    let stopping: Promise<EngineResponse> | undefined;
    let stopFileWhileHeld = true;

    await withRunLockAsync(runFolder(ws, "FD-2"), async () => {
      stopping = handler.handle({ id: 1, type: "stop-run", payload: { runId: runId("FD-2") } });
      await sleep(200);
      stopFileWhileHeld = existsSync(stopFilePath(ws, "FD-2"));
    });
    const response = await stopping;

    expect(stopFileWhileHeld).toBe(false);
    expect(response?.ok).toBe(true);
    expect(existsSync(stopFilePath(ws, "FD-2"))).toBe(true);
    expect(statusOf("FD-2")).toBe("stopped");
  });
});
