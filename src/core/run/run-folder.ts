import { z } from "zod";
import { canonicalJson } from "../compiler/canonical-json.js";
import { runsFolder } from "./workspace.js";

export const activeRunFile = "active";
export const handoffFolderName = "handoff";

export const sessionStatesFile = "session-states";
export const hubPermissionModeFile = "hub-permission-mode";

const reservedNames: readonly string[] = [
  activeRunFile,
  "app-handoff",
  sessionStatesFile,
  hubPermissionModeFile,
];

export const ticketSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .refine((ticket) => !reservedNames.includes(ticket));

export const runStatuses = ["running", "stopped", "failed", "done"] as const;

export const containerEnds = ["finished", "stopped"] as const;

export type ContainerEnd = (typeof containerEnds)[number];

export const runStateSchema = z.object({
  ticket: ticketSchema,
  brief: z.string(),
  repo: z.string(),
  branch: z.string(),
  worktree: z.string(),
  step: z.string().nullable(),
  sessionName: z.string().nullable(),
  sessionId: z.string().nullable(),
  hubName: z.string().optional(),
  status: z.enum(runStatuses),
  frontier: z.array(z.string()),
  branches: z.record(z.string(), z.string()),
  retries: z.record(z.string(), z.number()),
  failed: z.string().nullable(),
  clearedSessionId: z.string().optional(),
  sessions: z.record(z.string(), z.object({ name: z.string(), sessionId: z.string() })).optional(),
  ended: z.record(z.string(), z.enum(containerEnds)).optional(),
  parked: z.array(z.string()).optional(),
  choices: z.string().optional(),
});

export type RunState = z.infer<typeof runStateSchema>;

export type RunInput = Pick<
  RunState,
  "brief" | "frontier" | "branches" | "repo" | "branch" | "worktree" | "choices"
>;

export type Refused = { kind: "refused"; reason: string };

type RunFolderFileSystem = {
  exists(path: string): Promise<boolean>;
  writeFile(path: string, content: string): Promise<void>;
  readFile(path: string): Promise<string>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  folders(dir: string): Promise<string[]>;
};

type HookPayload = Readonly<Record<string, unknown>>;

export const runFolder = (ws: string, ticket: string): string => `${runsFolder(ws)}/${ticket}`;

export const activeRunPath = (ws: string): string => `${runsFolder(ws)}/${activeRunFile}`;

export const stopFile = "stop";
export const stateLockFile = "state.lock";

export const stopFilePath = (ws: string, name: string): string =>
  `${runFolder(ws, name)}/${stopFile}`;

export const resumeCommand = (ws: string, sessionId: string): string =>
  `cd ${ws} && claude --resume ${sessionId}`;

const ticketId = /\b[A-Z][A-Z0-9]+-\d+\b/;
const longestWords = 40;

const numbered = (base: string, taken: readonly string[], first: number): string => {
  let n = first;
  while (taken.includes(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
};

export function runName(brief: string, taken: readonly string[]): string {
  const [id] = brief.match(ticketId) ?? [];
  if (id !== undefined) return taken.includes(id) ? numbered(id, taken, 2) : id;
  const words = brief.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4).join(" ");
  const base = (words.match(/[a-z0-9]+/g) ?? [])
    .join("-")
    .slice(0, longestWords)
    .replace(/-+$/, "");
  return numbered(base === "" ? "run" : base, taken, 1);
}

export const renderStateMd = (state: RunState): string =>
  [
    `# Run ${state.ticket}`,
    "",
    `- Brief: ${state.brief}`,
    `- Ticket: ${state.ticket}`,
    `- Repository: ${state.repo}`,
    `- Branch: ${state.branch}`,
    `- Worktree: ${state.worktree}`,
    `- Status: ${state.status}`,
    `- Current step: ${state.step ?? "not started"}`,
    `- Next steps: ${state.frontier.length === 0 ? "none" : state.frontier.join(", ")}`,
    `- Session name: ${state.sessionName ?? "not started"}`,
    `- Session id: ${state.sessionId ?? "not started"}`,
    "",
  ].join("\n");

const stringField = (payload: HookPayload, key: string): string | null => {
  const value = payload[key];
  return typeof value === "string" ? value : null;
};

export const eventLine = (payload: HookPayload, at: string): string =>
  `${JSON.stringify({
    at,
    event: stringField(payload, "hook_event_name"),
    sessionId: stringField(payload, "session_id"),
    payload,
  })}\n`;

export const eventLineSchema = z.object({
  at: z.string(),
  event: z.string().nullable(),
  sessionId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
});

export type EventLine = z.infer<typeof eventLineSchema>;

export const loopDecisions = ["continue", "done"] as const;

export type LoopDecision = (typeof loopDecisions)[number];

const loopRoundEvent = "LoopRound";

const loopRoundSchema = z.object({ node: z.string(), decision: z.enum(loopDecisions) });

export const loopRoundLine = (
  at: string,
  sessionId: string,
  node: string,
  decision: LoopDecision,
): EventLine => ({ at, event: loopRoundEvent, sessionId, payload: { node, decision } });

export const loopRoundOf = (
  line: EventLine,
): { node: string; decision: LoopDecision } | undefined => {
  if (line.event !== loopRoundEvent) return undefined;
  const parsed = loopRoundSchema.safeParse(line.payload);
  return parsed.success ? parsed.data : undefined;
};

const containerOf = (state: RunState, sessionId: string | null): string | undefined =>
  Object.entries(state.sessions ?? {}).find(([, session]) => session.sessionId === sessionId)?.[0];

export const withSession = (state: RunState, payload: HookPayload): RunState => {
  const id = stringField(payload, "session_id");
  if (state.sessionId !== null || id === null || containerOf(state, id) !== undefined) return state;
  return { ...state, sessionId: id };
};

const cleared = (payload: HookPayload): boolean => payload["reason"] === "clear";

const hubOf = (state: RunState, payload: HookPayload): string | undefined => {
  const id = stringField(payload, "session_id");
  return id !== null && id === state.sessionId ? id : undefined;
};

const endsUnfinishedContainer = (
  state: RunState,
  payload: HookPayload,
  finished: ReadonlySet<string>,
): boolean => {
  const slug = containerOf(state, stringField(payload, "session_id"));
  return slug !== undefined && !finished.has(slug);
};

export const sessionEndStops = (
  state: RunState,
  payload: HookPayload,
  finished: ReadonlySet<string>,
): boolean =>
  state.status === "running" &&
  !cleared(payload) &&
  (hubOf(state, payload) !== undefined || endsUnfinishedContainer(state, payload, finished));

export const markCleared = (state: RunState, payload: HookPayload): RunState => {
  const hub = hubOf(state, payload);
  return cleared(payload) && hub !== undefined ? { ...state, clearedSessionId: hub } : state;
};

export const adoptClearedHub = (
  state: RunState,
  payload: HookPayload,
  cwdIsWorkspace: boolean,
): RunState => {
  const id = stringField(payload, "session_id");
  if (
    payload["source"] !== "clear" ||
    !cwdIsWorkspace ||
    id === null ||
    state.sessionId === null ||
    state.clearedSessionId !== state.sessionId
  ) {
    return state;
  }
  const adopted: RunState = { ...state, sessionId: id };
  delete adopted.clearedSessionId;
  return adopted;
};

const writeState = async (fs: RunFolderFileSystem, ws: string, state: RunState) => {
  const folder = runFolder(ws, state.ticket);
  await fs.writeFile(`${folder}/state.json`, canonicalJson(state));
  await fs.writeFile(`${folder}/state.md`, renderStateMd(state));
};

const noRun: Refused = { kind: "refused", reason: "No run is in progress" };

export async function activeRun(
  fs: RunFolderFileSystem,
  ws: string,
): Promise<RunState | undefined> {
  if (!(await fs.exists(activeRunPath(ws)))) return undefined;
  const name = ticketSchema.parse((await fs.readFile(activeRunPath(ws))).trim());
  return runStateSchema.parse(JSON.parse(await fs.readFile(`${runFolder(ws, name)}/state.json`)));
}

const inProgress = (ws: string, run: RunState): string =>
  run.sessionId === null
    ? `Run ${run.ticket} is in progress and has no session yet; stop it with /flowdeck:stop first`
    : `Run ${run.ticket} is in progress; resume it with: ${resumeCommand(ws, run.sessionId)}`;

export async function openRun(
  fs: RunFolderFileSystem,
  ws: string,
  input: RunInput,
): Promise<{ kind: "opened"; state: RunState } | Refused> {
  if (input.brief.trim() === "") {
    return { kind: "refused", reason: "A run needs a brief: say what the run is for" };
  }
  const active = await activeRun(fs, ws);
  if (active?.status === "running") return { kind: "refused", reason: inProgress(ws, active) };
  const taken = (await fs.exists(runsFolder(ws))) ? await fs.folders(runsFolder(ws)) : [];
  const name = runName(input.brief, taken);
  const folder = runFolder(ws, name);
  if (await fs.exists(folder)) throw new Error(`Run ${name} already exists`);
  const state: RunState = {
    ticket: name,
    brief: input.brief,
    repo: input.repo,
    branch: input.branch,
    worktree: input.worktree,
    step: null,
    sessionName: null,
    sessionId: null,
    status: "running",
    frontier: input.frontier,
    branches: input.branches,
    retries: {},
    failed: null,
    ...(input.choices === undefined ? {} : { choices: input.choices }),
  };
  await writeState(fs, ws, state);
  await fs.writeFile(`${folder}/events.jsonl`, "");
  await fs.mkdir(`${folder}/${handoffFolderName}`);
  await fs.writeFile(activeRunPath(ws), name);
  return { kind: "opened", state };
}

export async function closeRun(
  fs: RunFolderFileSystem,
  ws: string,
): Promise<{ kind: "closed"; state: RunState } | Refused> {
  const active = await activeRun(fs, ws);
  if (active === undefined) return noRun;
  const state: RunState = { ...active, status: "done" };
  await writeState(fs, ws, state);
  await fs.remove(activeRunPath(ws));
  return { kind: "closed", state };
}

export async function stopRun(
  fs: RunFolderFileSystem,
  ws: string,
): Promise<{ kind: "stopped"; state: RunState } | Refused> {
  const active = await activeRun(fs, ws);
  if (active?.status !== "running") return noRun;
  const state: RunState = { ...active, status: "stopped" };
  await fs.writeFile(stopFilePath(ws, state.ticket), "");
  await writeState(fs, ws, state);
  return { kind: "stopped", state };
}

const unfinished: readonly RunState["status"][] = ["running", "stopped"];

export const statusLines = (ws: string, runs: readonly RunState[]): string[] =>
  runs.flatMap((run) => [
    `${run.ticket}: ${run.status}, step ${run.step ?? "not started"}`,
    ...(unfinished.includes(run.status) && run.sessionId !== null
      ? [resumeCommand(ws, run.sessionId)]
      : []),
  ]);

export const editRefusal = (active: RunState | undefined): string | undefined =>
  active?.status === "running"
    ? `Run ${active.ticket} is in progress; stop it with /flowdeck:stop before editing the build`
    : undefined;
