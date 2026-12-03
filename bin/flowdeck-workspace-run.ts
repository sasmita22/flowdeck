import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { GitWorktree } from "../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../src/adapters/node-fs/node-file-system.js";
import { relockBuild } from "../src/core/compiler/build.js";
import { canonicalJson } from "../src/core/compiler/canonical-json.js";
import { flowDataPath, flowDataSchema, type FlowData } from "../src/core/compiler/flow-data.js";
import { markerOf } from "../src/core/run/agent-calls.js";
import { afterStep, decide, firstSteps, type WorkspaceCall } from "../src/core/run/enforce.js";
import {
  activeRun,
  activeRunPath,
  closeRun,
  editRefusal,
  openRun,
  renderStateMd,
  runFolder,
  runStateSchema,
  statusLines,
  stopFilePath,
  stopRun,
  ticketSchema,
  type RunState,
} from "../src/core/run/run-folder.js";
import { runsFolder, sessionWorktree, workspaceFolder } from "../src/core/run/workspace.js";
import { withRunLock, withRunLockAsync } from "./run-lock.js";

type Payload = Record<string, unknown>;

class Refusal extends Error {}

const guardPrefix = "The Flowdeck run guard could not check this call";

const fs = new NodeFileSystem();
const git = new GitWorktree();

const replace = (path: string, content: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
};

const isRecord = (value: unknown): value is Payload =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const readPayload = (): Payload => {
  const payload: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (!isRecord(payload)) throw new Error("the hook payload is not a JSON object");
  return payload;
};

const readFlow = (ws: string): FlowData =>
  flowDataSchema.parse(JSON.parse(readFileSync(`${ws}/${flowDataPath}`, "utf8")));

const statePath = (ws: string, name: string) => `${runFolder(ws, name)}/state.json`;

const readState = (ws: string, name: string): RunState =>
  runStateSchema.parse(JSON.parse(readFileSync(statePath(ws, name), "utf8")));

const writeState = (ws: string, state: RunState): void => {
  replace(statePath(ws, state.ticket), canonicalJson(state));
  replace(`${runFolder(ws, state.ticket)}/state.md`, renderStateMd(state));
};

const activeName = (ws: string): string | undefined =>
  existsSync(activeRunPath(ws))
    ? ticketSchema.parse(readFileSync(activeRunPath(ws), "utf8").trim())
    : undefined;

const allRuns = (ws: string): RunState[] =>
  existsSync(runsFolder(ws))
    ? readdirSync(runsFolder(ws), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && ticketSchema.safeParse(entry.name).success)
        .filter((entry) => existsSync(statePath(ws, entry.name)))
        .map((entry) => readState(ws, entry.name))
        .sort((a, b) => a.ticket.localeCompare(b.ticket))
    : [];

const placeOf = (ws: string, container: FlowData["containers"][number]): string =>
  container.worktree === null ? workspaceFolder(ws) : sessionWorktree(ws, container.worktree);

const nextLines = (flow: FlowData, ws: string, state: RunState): string[] => {
  if (state.frontier.length === 0) return ["No step is left."];
  return state.frontier.map((node) => {
    const step = flow.steps.find((each) => each.node === node);
    const container = flow.containers.find((each) => each.slug === step?.container);
    if (step === undefined || container === undefined) return node;
    const branch = state.branches[container.slug];
    return [
      `${node} (${step.label}): container ${container.slug}, worktree ${placeOf(ws, container)}`,
      ...(branch === undefined ? [] : [`branch ${branch}`]),
    ].join(", ");
  });
};

const callOf = (payload: Payload): WorkspaceCall => {
  const input = isRecord(payload["tool_input"]) ? payload["tool_input"] : {};
  const prompt = text(input["prompt"]);
  return {
    tool: String(payload["tool_name"] ?? ""),
    inSubagent: text(payload["agent_id"]) !== undefined,
    ...(prompt === undefined ? {} : { prompt }),
  };
};

async function placeFor(flow: FlowData, ws: string, call: WorkspaceCall, payload: Payload) {
  if (call.tool !== "Agent" || call.inSubagent) return undefined;
  const marker = markerOf(call.prompt ?? "");
  if (!("nodeId" in marker)) return undefined;
  const step = flow.steps.find((each) => each.node === marker.nodeId);
  const container = flow.containers.find((each) => each.slug === step?.container);
  if (container?.worktree == null) return undefined;
  const cwd = text(payload["cwd"]);
  if (cwd === undefined) throw new Error("the hook payload names no cwd");
  const checkout = await git.checkoutAt(sessionWorktree(ws, container.worktree));
  return { cwd, branch: checkout?.branch };
}

const deny = (reason: string): void => {
  const output = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
};

async function guard(ws: string): Promise<void> {
  const name = activeName(ws);
  if (name === undefined) return;
  try {
    const payload = readPayload();
    const flow = readFlow(ws);
    const call = callOf(payload);
    const place = await placeFor(flow, ws, call, payload);
    const decision = withRunLock(runFolder(ws, name), () => {
      const state = readState(ws, name);
      const decided = decide(flow, state, call, {
        ws,
        stopped: existsSync(stopFilePath(ws, name)),
        ...(place === undefined ? {} : { place }),
      });
      if (decided.state !== undefined && decided.state !== state) writeState(ws, decided.state);
      return decided;
    });
    if (decision.kind === "deny") deny(decision.reason ?? `Run ${name} refused this call`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    deny(`${guardPrefix}: ${message.replace(/\s+/g, " ")}`);
  }
}

function outcome(ws: string): void {
  const name = activeName(ws);
  if (name === undefined) return;
  const payload = readPayload();
  const call = callOf(payload);
  if (call.tool !== "Agent" || call.inSubagent) return;
  const marker = markerOf(call.prompt ?? "");
  if (!("nodeId" in marker)) return;
  const flow = readFlow(ws);
  const node = marker.nodeId;
  if (!flow.steps.some((step) => step.node === node && step.type === "agent")) return;
  const ok = payload["hook_event_name"] === "PostToolUse";
  withRunLock(runFolder(ws, name), () => {
    writeState(ws, afterStep(flow, readState(ws, name), { node, ok }));
  });
}

function resumeStopped(ws: string, sessionId: string): void {
  const active = activeName(ws);
  if (active !== undefined && readState(ws, active).status === "running") return;
  const stopped = allRuns(ws).find(
    (run) => run.status === "stopped" && run.sessionId === sessionId,
  );
  if (stopped === undefined) return;
  withRunLock(runFolder(ws, stopped.ticket), () => {
    rmSync(stopFilePath(ws, stopped.ticket), { force: true });
    writeState(ws, { ...readState(ws, stopped.ticket), status: "running" });
  });
  writeFileSync(activeRunPath(ws), stopped.ticket);
}

function sessionStart(ws: string): void {
  const payload = readPayload();
  const sessionId = text(payload["session_id"]);
  if (payload["source"] === "resume" && sessionId !== undefined) resumeStopped(ws, sessionId);
  const name = activeName(ws);
  if (name === undefined) return;
  const state = readState(ws, name);
  const context = [renderStateMd(state), "Next steps:", ...nextLines(readFlow(ws), ws, state)].join(
    "\n",
  );
  const output = {
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

const refuseUnless = <T>(result: { kind: "refused"; reason: string } | T): T => {
  if (isRecord(result) && result["kind"] === "refused") throw new Refusal(String(result["reason"]));
  return result as T;
};

async function open(ws: string): Promise<string> {
  const flow = readFlow(ws);
  const sessions = flow.containers.filter(
    (container) => container.kind === "session" && container.worktree !== null,
  );
  const checkouts = await Promise.all(
    sessions.map(async (container) => ({
      container,
      checkout: await git.checkoutAt(sessionWorktree(ws, container.worktree ?? "")),
    })),
  );
  const branches = Object.fromEntries(
    checkouts.flatMap(({ container, checkout }) =>
      checkout?.branch === undefined ? [] : [[container.slug, checkout.branch]],
    ),
  );
  const [first] = checkouts;
  const repo = first?.checkout?.repo.replace(/\/\.git$/, "") ?? "";
  const brief = readFileSync(0, "utf8").trim();
  const opened = refuseUnless(
    await openRun(fs, ws, {
      brief,
      frontier: firstSteps(flow),
      branches,
      repo,
      branch: first === undefined ? "" : (branches[first.container.slug] ?? ""),
      worktree: first === undefined ? "" : sessionWorktree(ws, first.container.worktree ?? ""),
    }),
  );
  return [renderStateMd(opened.state), "Next steps:", ...nextLines(flow, ws, opened.state)].join(
    "\n",
  );
}

async function runningState(ws: string): Promise<RunState> {
  const state = await activeRun(fs, ws);
  if (state === undefined) throw new Refusal("No run is in progress");
  return state;
}

async function switchWorktree(ws: string, slug: string, branch: string): Promise<string> {
  const container = readFlow(ws).containers.find(
    (each) => each.slug === slug && each.worktree !== null,
  );
  if (container?.worktree == null) throw new Refusal(`No session container is called ${slug}`);
  const path = sessionWorktree(ws, container.worktree);
  if ((await git.switchBranch(path, branch)) === "dirty") {
    throw new Refusal(
      `${path} has uncommitted changes; commit or stash them before switching to ${branch}`,
    );
  }
  const name = activeName(ws);
  if (name !== undefined) {
    withRunLock(runFolder(ws, name), () => {
      const state = readState(ws, name);
      writeState(ws, { ...state, branches: { ...state.branches, [slug]: branch } });
    });
  }
  return `${path} is now on branch ${branch}`;
}

async function underActiveLock<T>(ws: string, fn: () => Promise<T>): Promise<T> {
  const name = activeName(ws);
  return name === undefined ? fn() : withRunLockAsync(runFolder(ws, name), fn);
}

async function refuseWhileRunning(ws: string): Promise<void> {
  const reason = editRefusal(await activeRun(fs, ws));
  if (reason !== undefined) throw new Refusal(reason);
}

const commands: Record<string, (ws: string, args: string[]) => Promise<string>> = {
  open,
  next: async (ws) => {
    const state = await runningState(ws);
    return nextLines(readFlow(ws), ws, state).join("\n");
  },
  status: async (ws) => {
    const lines = statusLines(ws, allRuns(ws));
    return lines.length === 0 ? "No run yet" : lines.join("\n");
  },
  stop: async (ws) =>
    `Run ${refuseUnless(await underActiveLock(ws, () => stopRun(fs, ws))).state.ticket} is stopped`,
  close: async (ws) =>
    `Run ${refuseUnless(await underActiveLock(ws, () => closeRun(fs, ws))).state.ticket} is done`,
  switch: async (ws, [slug, branch]) => {
    if (slug === undefined || branch === undefined) {
      throw new Refusal("switch needs a container slug and a branch");
    }
    return switchWorktree(ws, slug, branch);
  },
  edit: async (ws) => {
    await refuseWhileRunning(ws);
    return "No run is in progress; make the change, then re-lock the build";
  },
  relock: async (ws) => {
    await refuseWhileRunning(ws);
    const { hash } = await relockBuild(fs, ws);
    return `Re-locked the build; its hash is ${hash}`;
  },
};

const hooks: Record<string, (ws: string) => void | Promise<void>> = {
  guard,
  outcome,
  "session-start": sessionStart,
};

async function main(): Promise<number> {
  const [mode = "", ws, ...args] = process.argv.slice(2);
  try {
    if (ws === undefined) throw new Error("no workspace folder given");
    const hook = hooks[mode];
    if (hook !== undefined) {
      await hook(ws);
      return 0;
    }
    const command = commands[mode];
    if (command === undefined) throw new Error(`unknown mode ${mode}`);
    process.stdout.write(`${await command(ws, args)}\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof Refusal) {
      process.stdout.write(`${message}\n`);
      return 1;
    }
    process.stderr.write(`flowdeck-workspace-run: ${message.replace(/\s+/g, " ")}\n`);
    return mode in hooks ? 2 : 1;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
