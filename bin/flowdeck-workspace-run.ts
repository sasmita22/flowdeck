import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { ClaudeCli } from "../src/adapters/claude/claude-cli.js";
import { GitWorktree } from "../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../src/adapters/node-fs/node-file-system.js";
import { TmuxSessionHost } from "../src/adapters/tmux/tmux-session-host.js";
import { relockBuild } from "../src/core/compiler/build.js";
import { canonicalJson } from "../src/core/compiler/canonical-json.js";
import { flowDataPath, flowDataSchema, type FlowData } from "../src/core/compiler/flow-data.js";
import {
  containerRoundLine,
  containerStartLine,
  runCloseLine,
  runVariableLine,
} from "../src/core/compiler/flowdeck-plugin.js";
import { sessionEnvNames } from "../src/core/compiler/hook-settings.js";
import { markerOf } from "../src/core/run/agent-calls.js";
import {
  afterStep,
  answerOf,
  containerSessionRefusal,
  decide,
  endContainer,
  firstSteps,
  openLoop,
  reachedStop,
  type WorkspaceCall,
} from "../src/core/run/enforce.js";
import {
  activeRun,
  activeRunPath,
  adoptClearedHub,
  closeRun,
  containerEnds,
  editRefusal,
  eventLine,
  hubPermissionModeFile,
  loopDecisions,
  loopRoundLine,
  markCleared,
  openRun,
  renderStateMd,
  resumeCommand,
  runFolder,
  runStateSchema,
  sessionEndStops,
  sessionStatesFile,
  statusLines,
  stopFilePath,
  stopRun,
  ticketSchema,
  type ContainerEnd,
  type EventLine,
  type RunState,
} from "../src/core/run/run-folder.js";
import {
  containerSessionName,
  hubNameOf,
  sessionEnvExports,
  sessionPrefix,
} from "../src/core/run/session-names.js";
import {
  containerSessionStates,
  finishedContainers,
  renderSessionStates,
} from "../src/core/run/session-states.js";
import {
  runsFolder,
  sessionFolder,
  sessionWorktree,
  workspaceFolder,
} from "../src/core/run/workspace.js";
import { runChoices, runChoicesLine } from "../src/core/run/run-choices.js";
import { runStop } from "../src/core/run/stop-marker.js";
import { checkedValue, producedValues, runValues } from "../src/core/run/run-variables.js";
import type { VariableValues } from "../src/core/flow/variables.js";
import { fullEventLines } from "../src/core/run/workspace-reader.js";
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

const variablesPath = (ws: string, name: string) => `${runFolder(ws, name)}/variables.json`;

const readValues = (ws: string, name: string): VariableValues => {
  const path = variablesPath(ws, name);
  if (!existsSync(path)) return {};
  const values: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(values)) return {};
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, string | boolean] =>
        typeof entry[1] === "string" || typeof entry[1] === "boolean",
    ),
  );
};

const recordValues = (ws: string, name: string, values: VariableValues): void => {
  replace(variablesPath(ws, name), canonicalJson({ ...readValues(ws, name), ...values }));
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

const eventsOf = (ws: string, name: string) =>
  fullEventLines(readFileSync(`${runFolder(ws, name)}/events.jsonl`, "utf8"));

const currentPrefix = () => sessionPrefix(process.env["FLOWDECK_SESSION_PREFIX"]);

const hubPermissionModePath = (ws: string) => `${runsFolder(ws)}/${hubPermissionModeFile}`;

const runPrompt = (prefix: string, choices: string | undefined): string =>
  choices === undefined ? `/${prefix}:run` : `/${prefix}:run ${runChoicesLine(choices)}`;

async function aliveSessions(state: RunState): Promise<Set<string>> {
  const names = Object.values(state.sessions ?? {}).map((session) => session.name);
  const alive = await Promise.all(
    names.map(async (name) =>
      (await new TmuxSessionHost({ socketName: name }).has(name)) ? [name] : [],
    ),
  );
  return new Set(alive.flat());
}

async function writeSessionStates(
  ws: string,
  name: string,
  pending: readonly EventLine[] = [],
): Promise<void> {
  const state = readState(ws, name);
  const states = containerSessionStates(
    readFlow(ws),
    state,
    [...eventsOf(ws, name), ...pending],
    await aliveSessions(state),
    currentPrefix(),
    basename(ws),
  );
  const content = renderSessionStates(states);
  replace(`${runFolder(ws, name)}/${sessionStatesFile}`, content);
  replace(`${runsFolder(ws)}/${sessionStatesFile}`, content);
}

const placeOf = (ws: string, container: FlowData["containers"][number]): string =>
  container.worktree === null ? workspaceFolder(ws) : sessionWorktree(ws, container.worktree);

const sessionPart = (
  ws: string,
  container: FlowData["containers"][number],
  state: RunState,
): string[] => {
  if (container.worktree === null) return [];
  const recorded = state.sessions?.[container.slug];
  return recorded === undefined
    ? [`its session is not started: start it with ${containerStartLine(ws, container.slug)}`]
    : [`session ${recorded.name}`];
};

const choicesLines = (state: RunState): string[] =>
  state.choices === undefined ? [] : [runChoicesLine(state.choices)];

const stepLines = (flow: FlowData, ws: string, state: RunState): string[] => {
  const stop = runStop(state, eventsOf(ws, state.ticket));
  if (stop !== undefined) {
    const at = stop.node === undefined ? "" : ` at NODE ${stop.node}`;
    return [
      `Container ${stop.slug} stopped the run${at}. Start no other step: tell the user, then close the run with ${runCloseLine(ws)}`,
    ];
  }
  if (state.frontier.length === 0) {
    const unreported = Object.entries(state.sessions ?? {}).filter(
      ([slug]) => state.ended?.[slug] === undefined,
    );
    if (unreported.length === 0) return ["No step is left."];
    return unreported.map(
      ([slug, { name }]) =>
        `Container ${slug} has not reported its end yet. Start no step: end your turn; its session ${name} messages you when its run ends.`,
    );
  }
  return state.frontier.map((node) => {
    const step = flow.steps.find((each) => each.node === node);
    const container = flow.containers.find((each) => each.slug === step?.container);
    if (step === undefined || container === undefined) return node;
    const branch = state.branches[container.slug];
    return [
      `${node} (${step.label}): container ${container.slug}, worktree ${placeOf(ws, container)}`,
      ...(branch === undefined ? [] : [`branch ${branch}`]),
      ...sessionPart(ws, container, state),
    ].join(", ");
  });
};

const nextLines = (flow: FlowData, ws: string, state: RunState): string[] => [
  ...choicesLines(state),
  ...stepLines(flow, ws, state),
];

const callOf = (payload: Payload): WorkspaceCall => {
  const input = isRecord(payload["tool_input"]) ? payload["tool_input"] : {};
  const prompt = text(input["prompt"]);
  const sessionId = text(payload["session_id"]);
  return {
    tool: String(payload["tool_name"] ?? ""),
    inSubagent: text(payload["agent_id"]) !== undefined,
    ...(prompt === undefined ? {} : { prompt }),
    ...(sessionId === undefined ? {} : { sessionId }),
  };
};

const realOrAsGiven = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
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
  return { cwd: realOrAsGiven(cwd), branch: checkout?.branch };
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

function saveHubPermissionMode(ws: string): void {
  try {
    const mode = text(readPayload()["permission_mode"]);
    if (mode !== undefined) writeFileSync(hubPermissionModePath(ws), mode);
  } catch {
    return;
  }
}

const readOrNothing = (path: string): string | undefined => {
  try {
    return text(readFileSync(path, "utf8").trim());
  } catch {
    return undefined;
  }
};

const removeIfPossible = (path: string): void => {
  try {
    rmSync(path, { force: true, recursive: true });
  } catch {
    return;
  }
};

function takeHubPermissionMode(ws: string): string | undefined {
  const path = hubPermissionModePath(ws);
  const mode = readOrNothing(path);
  removeIfPossible(path);
  return mode;
}

async function guard(ws: string): Promise<void> {
  const name = activeName(ws);
  if (name === undefined) {
    saveHubPermissionMode(ws);
    return;
  }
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

async function outcome(ws: string): Promise<void> {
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
  const answer = ok ? answerOf(payload) : undefined;
  const rows = flow.steps.find((step) => step.node === node)?.produces ?? [];
  const produced = answer === undefined ? {} : producedValues(answer, rows, flow.variables ?? []);
  await withRunLockAsync(runFolder(ws, name), async () => {
    if (Object.keys(produced).length > 0) recordValues(ws, name, produced);
    writeState(ws, afterStep(flow, readState(ws, name), { node, ok }));
    await writeSessionStates(
      ws,
      name,
      fullEventLines(eventLine(payload, new Date().toISOString())),
    );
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

const claudeAgents = (): string => {
  try {
    return execFileSync("claude", ["agents", "--json"], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
};

const sessionNames = (ws: string, flow: FlowData) => {
  const prefix = currentPrefix();
  return flow.containers
    .filter((container) => container.kind === "session")
    .map(({ slug }) => ({ slug, name: containerSessionName(prefix, basename(ws), slug) }));
};

const isContainerSession = (state: RunState | undefined, sessionId: string | undefined) =>
  Object.values(state?.sessions ?? {}).some((session) => session.sessionId === sessionId);

function exportSessionEnv(ws: string): void {
  const envFile = text(process.env["CLAUDE_ENV_FILE"]);
  if (envFile === undefined) return;
  const lines = sessionEnvExports({
    names: sessionNames(ws, readFlow(ws)),
    statesPath: `${runsFolder(ws)}/session-states`,
  });
  appendFileSync(envFile, `${lines.join("\n")}\n`);
}

function recordHubName(ws: string, name: string, sessionId: string): void {
  if (readState(ws, name).sessionId !== sessionId) return;
  const hubName = hubNameOf(claudeAgents(), sessionId);
  if (hubName === undefined) return;
  withRunLock(runFolder(ws, name), () => {
    const state = readState(ws, name);
    if (state.sessionId === sessionId && state.hubName !== hubName)
      writeState(ws, { ...state, hubName });
  });
}

function adoptAfterClear(ws: string, payload: Payload): void {
  const name = activeName(ws);
  const cwd = text(payload["cwd"]);
  if (name === undefined || payload["source"] !== "clear" || cwd === undefined) return;
  withRunLock(runFolder(ws, name), () => {
    const state = readState(ws, name);
    const adopted = adoptClearedHub(state, payload, realOrAsGiven(cwd) === ws);
    if (adopted !== state) writeState(ws, adopted);
  });
}

async function sessionStart(ws: string): Promise<void> {
  const payload = readPayload();
  const sessionId = text(payload["session_id"]);
  adoptAfterClear(ws, payload);
  const resumed = payload["source"] === "resume" && sessionId !== undefined;
  if (resumed) resumeStopped(ws, sessionId);
  const name = activeName(ws);
  const inHub = !isContainerSession(
    name === undefined ? undefined : readState(ws, name),
    sessionId,
  );
  if (inHub) exportSessionEnv(ws);
  if (name === undefined) return;
  if (inHub && sessionId !== undefined) recordHubName(ws, name, sessionId);
  const state = readState(ws, name);
  const failures =
    inHub && resumed && state.status === "running" ? await restartContainers(ws, name) : [];
  const context = [
    renderStateMd(state),
    "Next steps:",
    ...nextLines(readFlow(ws), ws, state),
    ...failures,
  ].join("\n");
  const output = {
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

async function sessionEnd(ws: string): Promise<void> {
  try {
    const name = activeName(ws);
    if (name === undefined) return;
    const payload = readPayload();
    await withRunLockAsync(runFolder(ws, name), async () => {
      const state = readState(ws, name);
      const finished = finishedContainers(readFlow(ws), eventsOf(ws, name), state.ended);
      if (sessionEndStops(state, payload, finished)) {
        await stopRun(fs, ws);
      } else {
        const marked = markCleared(state, payload);
        if (marked !== state) writeState(ws, marked);
      }
      await writeSessionStates(ws, name);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`flowdeck-workspace-run: ${message.replace(/\s+/g, " ")}\n`);
  }
}

const withoutSession = (state: RunState, slug: string, sessionId: string): RunState => {
  if (state.sessions?.[slug]?.sessionId !== sessionId) return state;
  return {
    ...state,
    sessions: Object.fromEntries(Object.entries(state.sessions).filter(([key]) => key !== slug)),
  };
};

type SessionContainer = { slug: string; worktree: string; prefix: string; model: string };

function sessionContainer(flow: FlowData, slug: string): SessionContainer {
  const container = flow.containers.find(
    (each) => each.slug === slug && each.kind === "session" && each.worktree !== null,
  );
  if (container?.worktree == null) throw new Refusal(`No session container is called ${slug}`);
  const { worktree, prefix, model } = container;
  if (prefix === undefined || model === undefined) {
    throw new Refusal(
      `flow.json names no plugin prefix or model for ${slug}; this build is too old to start container sessions`,
    );
  }
  return { slug, worktree, prefix, model };
}

function liveHubName(state: RunState, slug: string): string {
  if (state.sessionId === null) {
    throw new Refusal(
      `No hub session is recorded for run ${state.ticket}; start the run's steps from the hub's Claude session first`,
    );
  }
  const hubName = hubNameOf(claudeAgents(), state.sessionId);
  if (hubName === undefined) {
    throw new Refusal(
      `claude agents lists no session with the hub's id ${state.sessionId}, so ${slug}'s session would not know where to report`,
    );
  }
  return hubName;
}

async function launchSession(
  ws: string,
  ticket: string,
  container: SessionContainer,
  session: { name: string; sessionId: string; resume: boolean },
  choices: string | undefined,
): Promise<void> {
  const { slug, worktree, prefix, model } = container;
  const names = sessionNames(ws, readFlow(ws));
  const variables = sessionEnvNames(names.map((each) => ({ kind: "session" as const, ...each })));
  const env = {
    ...Object.fromEntries(
      names.flatMap((each) => {
        const variable = variables.get(each.slug)?.tmux;
        return each.slug === slug || variable === undefined ? [] : [[variable, each.name]];
      }),
    ),
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  };
  const folder = sessionFolder(ws, slug);
  const configDir = text(process.env["CLAUDE_CONFIG_DIR"]);
  const cli = new ClaudeCli({
    sessions: new TmuxSessionHost({ socketName: session.name }),
    ...(configDir === undefined ? {} : { configDir }),
  });
  await cli.start(
    session.name,
    sessionWorktree(ws, worktree),
    { sessionId: session.sessionId, resume: session.resume, name: session.name, model },
    {
      settingsPath: `${folder}/settings.json`,
      pluginDirs: [`${folder}/plugin`],
      addDir: [workspaceFolder(ws), runsFolder(ws)],
      rulesFile: `${folder}/CLAUDE.md`,
      env,
    },
  );
  await cli.waitUntilReady(session.name);
  await cli.sendPrompt(session.name, runPrompt(prefix, choices));
  await withRunLockAsync(runFolder(ws, ticket), () => writeSessionStates(ws, ticket));
}

async function wakeSession(
  container: SessionContainer,
  name: string,
  choices: string | undefined,
): Promise<void> {
  const configDir = text(process.env["CLAUDE_CONFIG_DIR"]);
  const cli = new ClaudeCli({
    sessions: new TmuxSessionHost({ socketName: name }),
    ...(configDir === undefined ? {} : { configDir }),
  });
  await cli.waitUntilReady(name);
  await cli.sendPrompt(name, runPrompt(container.prefix, choices));
}

async function startContainer(ws: string, slug: string): Promise<string> {
  const flow = readFlow(ws);
  const container = sessionContainer(flow, slug);
  const ticket = activeName(ws);
  const state = ticket === undefined ? undefined : readState(ws, ticket);
  if (state?.status === "stopped" && state.sessionId !== null) {
    throw new Refusal(
      `Run ${state.ticket} is stopped; resume it with: ${resumeCommand(ws, state.sessionId)}`,
    );
  }
  if (ticket === undefined || state?.status !== "running")
    throw new Refusal("No run is in progress");
  const recorded = state.sessions?.[slug];
  if (recorded !== undefined) return `${slug}'s session ${recorded.name} is already started`;
  const hubName = liveHubName(state, slug);
  const name = sessionNames(ws, flow).find((each) => each.slug === slug)?.name ?? "";
  if (await new TmuxSessionHost({ socketName: name }).has(name)) {
    throw new Refusal(
      `A tmux session called ${name} is running but is not recorded for run ${ticket}; end it before starting ${slug}'s session`,
    );
  }
  const sessionId = randomUUID();
  const taken = await withRunLockAsync(runFolder(ws, ticket), async () => {
    const current = readState(ws, ticket);
    const holder = Object.entries(current.sessions ?? {}).find(
      ([, session]) => session.name === name,
    )?.[0];
    if (holder !== undefined) return holder;
    writeState(ws, {
      ...current,
      hubName,
      sessions: { ...current.sessions, [slug]: { name, sessionId } },
    });
    await writeSessionStates(ws, ticket);
    return undefined;
  });
  if (taken === slug) return `${slug}'s session ${name} is already started`;
  if (taken !== undefined) {
    throw new Refusal(`The session name ${name} is already recorded for ${taken}`);
  }
  try {
    await launchSession(ws, ticket, container, { name, sessionId, resume: false }, state.choices);
  } catch (error) {
    await withRunLockAsync(runFolder(ws, ticket), async () => {
      const current = readState(ws, ticket);
      const cleared = withoutSession(current, slug, sessionId);
      if (cleared !== current) writeState(ws, cleared);
      await writeSessionStates(ws, ticket);
    });
    throw error;
  }
  return `Started ${slug}'s session ${name}`;
}

const recordedHubName = (state: RunState): string => {
  if (state.hubName === undefined) {
    throw new Refusal(
      `Run ${state.ticket} records no name for its workspace session; write what you would send it into your output and end your turn`,
    );
  }
  return state.hubName;
};

const reportedLine = (slug: string, end: ContainerEnd, hubName: string) =>
  end === "finished"
    ? `Recorded ${slug} as finished. Send \`${slug} finished\` to ${hubName} with SendMessage, then end your turn.`
    : `Recorded ${slug} as stopped. Send your \`${slug} stopped at NODE <id>: <what the step shows>\` line to ${hubName} with SendMessage, then end your turn.`;

async function reportContainer(ws: string, slug?: string, end?: string): Promise<string> {
  const ended = containerEnds.find((each) => each === end);
  if (slug === undefined || ended === undefined) {
    throw new Refusal("report needs a container slug and finished or stopped");
  }
  const flow = readFlow(ws);
  if (!flow.containers.some((each) => each.slug === slug && each.kind === "session")) {
    throw new Refusal(`No session container is called ${slug}`);
  }
  const ticket = activeName(ws);
  if (ticket === undefined) throw new Refusal("No run is in progress");
  const caller = text(process.env["CLAUDE_CODE_SESSION_ID"]);
  return withRunLockAsync(runFolder(ws, ticket), async () => {
    const state = readState(ws, ticket);
    const refusal = containerSessionRefusal(ws, state, slug, caller, `The report for ${slug}`);
    if (refusal !== undefined) throw new Refusal(refusal);
    const earlier = state.ended?.[slug];
    if (earlier !== undefined) {
      throw new Refusal(
        `Container ${slug} already reported ${earlier}; send the workspace session that line again instead`,
      );
    }
    const events = eventsOf(ws, ticket);
    const values = readValues(ws, ticket);
    if (ended === "finished" && !reachedStop(flow, slug, events, values)) {
      const loop = openLoop(flow, slug, events, values);
      throw new Refusal(
        loop === undefined
          ? `Container ${slug} has not reached its Stop step, so it is not finished; go on with its next step`
          : `Container ${slug} is still inside Loop NODE ${loop}: its latest recorded round is not done and the Loop has not reached its cap, so it is not finished. If the round you just ran is not recorded yet, record it with \`${containerRoundLine(ws, slug, loop, "done")}\` when the Loop's condition holds, otherwise with \`${containerRoundLine(ws, slug, loop, "continue")}\`. Then run the next round, or report finished once its latest round records done or the Loop reaches its cap.`,
      );
    }
    const hubName = recordedHubName(state);
    writeState(ws, endContainer(flow, state, slug, ended));
    await writeSessionStates(ws, ticket);
    return reportedLine(slug, ended, hubName);
  });
}

async function recordRound(
  ws: string,
  slug?: string,
  loop?: string,
  decision?: string,
): Promise<string> {
  const decided = loopDecisions.find((each) => each === decision);
  if (slug === undefined || loop === undefined || decided === undefined) {
    throw new Refusal(
      `round needs a container slug, a Loop's NODE id and continue or done, as in ${containerRoundLine(ws, "<slug>", "<loop>", "continue")}`,
    );
  }
  const flow = readFlow(ws);
  if (!flow.containers.some((each) => each.slug === slug && each.kind === "session")) {
    throw new Refusal(`No session container is called ${slug}`);
  }
  if (
    !flow.steps.some(
      (step) => step.node === loop && step.type === "loop" && step.container === slug,
    )
  ) {
    throw new Refusal(
      `NODE ${loop} is not a Loop of container ${slug}; record the round of the Loop whose step line gave you this command`,
    );
  }
  const ticket = activeName(ws);
  if (ticket === undefined) throw new Refusal("No run is in progress");
  const caller = text(process.env["CLAUDE_CODE_SESSION_ID"]);
  return withRunLock(runFolder(ws, ticket), () => {
    const refusal = containerSessionRefusal(
      ws,
      readState(ws, ticket),
      slug,
      caller,
      `The round of Loop NODE ${loop}`,
    );
    if (refusal !== undefined) throw new Refusal(refusal);
    appendFileSync(
      `${runFolder(ws, ticket)}/events.jsonl`,
      `${JSON.stringify(loopRoundLine(new Date().toISOString(), caller ?? "", loop, decided))}\n`,
    );
    return `Recorded ${decided} for Loop NODE ${loop}. Go on as the Loop's step line says.`;
  });
}

function recordVariable(ws: string, name?: string, raw?: string): string {
  if (name === undefined || raw === undefined) {
    throw new Refusal(
      `variable needs a name and a value, as in ${runVariableLine(ws, "<name>", "<value>")}`,
    );
  }
  const ticket = activeName(ws);
  if (ticket === undefined) throw new Refusal("No run is in progress");
  const declared = (readFlow(ws).variables ?? []).find((variable) => variable.name === name);
  if (declared === undefined) throw new Refusal(`The blueprint declares no variable ${name}`);
  const checked = checkedValue(declared, raw);
  if (!checked.ok) throw new Refusal(checked.reason);
  withRunLock(runFolder(ws, ticket), () => recordValues(ws, ticket, { [name]: checked.value }));
  return `Recorded ${name}=${String(checked.value)}`;
}

async function restartContainers(ws: string, ticket: string): Promise<string[]> {
  const state = readState(ws, ticket);
  if (Object.values(state.ended ?? {}).includes("stopped")) return [];
  const flow = readFlow(ws);
  const finished = finishedContainers(flow, eventsOf(ws, ticket), state.ended);
  const alive = await aliveSessions(state);
  const dead = Object.entries(state.sessions ?? {}).filter(
    ([slug, session]) => !finished.has(slug) && !alive.has(session.name),
  );
  const parked = Object.entries(state.sessions ?? {}).filter(
    ([slug, session]) =>
      state.parked?.includes(slug) === true && !finished.has(slug) && alive.has(session.name),
  );
  const failures: string[] = [];
  const prompted: string[] = [];
  for (const [slug, session] of dead) {
    try {
      await launchSession(
        ws,
        ticket,
        sessionContainer(flow, slug),
        { ...session, resume: true },
        state.choices,
      );
      prompted.push(slug);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`Could not restart ${slug}'s session ${session.name}: ${message}`);
    }
  }
  for (const [slug, session] of parked) {
    try {
      await wakeSession(sessionContainer(flow, slug), session.name, state.choices);
      prompted.push(slug);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`Could not wake ${slug}'s session ${session.name}: ${message}`);
    }
  }
  if (prompted.length > 0) {
    withRunLock(runFolder(ws, ticket), () => {
      const current = readState(ws, ticket);
      const left = (current.parked ?? []).filter((slug) => !prompted.includes(slug));
      if (left.length !== (current.parked ?? []).length)
        writeState(ws, { ...current, parked: left });
    });
  }
  return failures;
}

async function endSessions(state: RunState): Promise<void> {
  for (const { name } of Object.values(state.sessions ?? {})) {
    const host = new TmuxSessionHost({ socketName: name });
    if (await host.has(name)) await host.stop(name);
  }
}

const refuseUnless = <T>(result: { kind: "refused"; reason: string } | T): T => {
  if (isRecord(result) && result["kind"] === "refused") throw new Refusal(String(result["reason"]));
  return result as T;
};

async function open(ws: string): Promise<string> {
  const permissionMode = takeHubPermissionMode(ws);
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
  const choices = runChoices(brief, permissionMode);
  const opened = refuseUnless(
    await openRun(fs, ws, {
      brief,
      ...(choices === undefined ? {} : { choices }),
      frontier: firstSteps(flow),
      branches,
      repo,
      branch: first === undefined ? "" : (branches[first.container.slug] ?? ""),
      worktree: first === undefined ? "" : sessionWorktree(ws, first.container.worktree ?? ""),
    }),
  );
  await withRunLockAsync(runFolder(ws, opened.state.ticket), () =>
    writeSessionStates(ws, opened.state.ticket),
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
  stop: async (ws) => {
    const { state } = refuseUnless(await underActiveLock(ws, () => stopRun(fs, ws)));
    await endSessions(state);
    return `Run ${state.ticket} is stopped`;
  },
  close: async (ws) => {
    const { state } = refuseUnless(await underActiveLock(ws, () => closeRun(fs, ws)));
    await endSessions(state);
    return `Run ${state.ticket} is done`;
  },
  start: async (ws, [slug]) => {
    if (slug === undefined) throw new Refusal("start needs a container slug");
    return startContainer(ws, slug);
  },
  report: async (ws, [slug, end]) => reportContainer(ws, slug, end),
  round: async (ws, [slug, loop, decision]) => recordRound(ws, slug, loop, decision),
  variable: async (ws, [name, raw]) => recordVariable(ws, name, raw),
  variables: async (ws) => {
    const ticket = activeName(ws);
    if (ticket === undefined) throw new Refusal("No run is in progress");
    return JSON.stringify(runValues(readFlow(ws).variables ?? [], readValues(ws, ticket)));
  },
  hub: async (ws) => {
    const ticket = activeName(ws);
    if (ticket === undefined) throw new Refusal("No run is in progress");
    return recordedHubName(readState(ws, ticket));
  },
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
  "session-end": sessionEnd,
};

async function main(): Promise<number> {
  const [mode = "", given, ...args] = process.argv.slice(2);
  try {
    if (given === undefined) throw new Error("no workspace folder given");
    const ws = realpathSync(resolve(given));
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
