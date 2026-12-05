import type { z } from "zod";
import { buildIdentityFile, buildIdentitySchema } from "../compiler/build-identity.js";
import { workspaceDir } from "../compiler/build.js";
import { flowDataPath, flowDataSchema, type FlowData } from "../compiler/flow-data.js";
import { markerOf } from "./agent-calls.js";
import type { WorkspaceBuildSummary, WorkspaceRunDetail, WorkspaceRunSummary } from "./listing.js";
import {
  eventLineSchema,
  resumeCommand,
  runFolder,
  runStateSchema,
  sessionStatesFile,
  ticketSchema,
  type EventLine,
  type RunState,
} from "./run-folder.js";
import { parseSessionStates } from "./session-states.js";
import { runsFolder } from "./workspace.js";

type ReaderFileSystem = {
  exists(path: string): Promise<boolean>;
  readFile(path: string): Promise<string>;
  folders(dir: string): Promise<string[]>;
};

type StepState = WorkspaceRunDetail["steps"][number]["state"];

const workspacesFolder = (home: string): string => `${home}/workspaces`;

async function readJson<T>(
  fs: ReaderFileSystem,
  path: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  try {
    const parsed = schema.safeParse(JSON.parse(await fs.readFile(path)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const runStateOf = (fs: ReaderFileSystem, ws: string, name: string) =>
  readJson(fs, `${runFolder(ws, name)}/state.json`, runStateSchema);

async function runsOf(fs: ReaderFileSystem, ws: string): Promise<RunState[]> {
  const names = (await fs.folders(runsFolder(ws))).filter(
    (name) => ticketSchema.safeParse(name).success,
  );
  const states = await Promise.all(names.map((name) => runStateOf(fs, ws, name)));
  return states.filter((state) => state !== undefined);
}

export async function listBuildSummaries(
  fs: ReaderFileSystem,
  home: string,
): Promise<WorkspaceBuildSummary[]> {
  const ids = await fs.folders(workspacesFolder(home));
  const builds = await Promise.all(
    ids.map(async (id) => {
      const ws = workspaceDir(home, id);
      if (!(await fs.exists(`${ws}/${flowDataPath}`))) return undefined;
      const identity = await readJson(fs, `${ws}/${buildIdentityFile}`, buildIdentitySchema);
      return identity === undefined ? undefined : { id, ...identity };
    }),
  );
  return builds.filter((build) => build !== undefined);
}

export async function listRunSummaries(
  fs: ReaderFileSystem,
  home: string,
): Promise<WorkspaceRunSummary[]> {
  const builds = await listBuildSummaries(fs, home);
  const perBuild = await Promise.all(
    builds.map(async (build) =>
      (await runsOf(fs, workspaceDir(home, build.id))).map((state) => ({
        id: `${build.id}/${state.ticket}`,
        buildName: build.name,
        ticket: state.ticket,
        status: state.status,
        step: state.step,
      })),
    ),
  );
  return perBuild.flat();
}

export function parseRunId(runId: string): { workspaceId: string; name: string } | undefined {
  const slash = runId.indexOf("/");
  if (slash === -1) return undefined;
  const workspaceId = runId.slice(0, slash);
  const name = runId.slice(slash + 1);
  if (workspaceId === "" || workspaceId === "." || workspaceId === "..") return undefined;
  return ticketSchema.safeParse(name).success ? { workspaceId, name } : undefined;
}

export const fullEventLines = (content: string): EventLine[] =>
  content
    .split("\n")
    .slice(0, -1)
    .flatMap((line) => {
      try {
        const parsed = eventLineSchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });

const outcomes = new Set(["PostToolUse", "PostToolUseFailure"]);

export function agentOutcomes(
  events: readonly EventLine[],
): { node: string; event: string; payload: EventLine["payload"] }[] {
  return events.flatMap(({ event, payload }) => {
    if (event === null || !outcomes.has(event)) return [];
    if (payload["tool_name"] !== "Agent" || typeof payload["agent_id"] === "string") return [];
    const input = payload["tool_input"];
    const prompt =
      typeof input === "object" && input !== null && "prompt" in input ? input.prompt : undefined;
    const marker = markerOf(typeof prompt === "string" ? prompt : "");
    return "nodeId" in marker ? [{ node: marker.nodeId, event, payload }] : [];
  });
}

export const latestOutcomes = (events: readonly EventLine[]): Map<string, string> =>
  new Map(agentOutcomes(events).map(({ node, event }) => [node, event]));

function stepStatesOf(flow: FlowData, state: RunState, events: readonly EventLine[]) {
  const latest = latestOutcomes(events);
  const stateOf = (node: string): StepState => {
    if (state.failed === node) return "failed";
    if (latest.get(node) === "PostToolUse") return "done";
    return state.status === "running" && state.frontier.includes(node) ? "next" : "waiting";
  };
  return flow.steps
    .filter((step) => step.type === "agent")
    .map((step) => ({ node: step.node, state: stateOf(step.node) }));
}

async function readSessions(
  fs: ReaderFileSystem,
  folder: string,
): Promise<WorkspaceRunDetail["sessions"]> {
  const path = `${folder}/${sessionStatesFile}`;
  return (await fs.exists(path)) ? parseSessionStates(await fs.readFile(path)) : [];
}

async function readEvents(fs: ReaderFileSystem, folder: string): Promise<EventLine[]> {
  const path = `${folder}/events.jsonl`;
  return (await fs.exists(path)) ? fullEventLines(await fs.readFile(path)) : [];
}

export async function readRunDetail(
  fs: ReaderFileSystem,
  home: string,
  runId: string,
): Promise<WorkspaceRunDetail | undefined> {
  const parts = parseRunId(runId);
  if (parts === undefined) return undefined;
  const ws = workspaceDir(home, parts.workspaceId);
  const state = await runStateOf(fs, ws, parts.name);
  const flow = await readJson(fs, `${ws}/${flowDataPath}`, flowDataSchema);
  if (state === undefined || flow === undefined) return undefined;
  const events = await readEvents(fs, runFolder(ws, parts.name));
  return {
    status: state.status,
    brief: state.brief,
    sessionId: state.sessionId,
    resumeCommand: state.sessionId === null ? null : resumeCommand(ws, state.sessionId),
    events,
    steps: stepStatesOf(flow, state, events),
    sessions: await readSessions(fs, runFolder(ws, parts.name)),
  };
}

export async function runningRunOf(
  fs: ReaderFileSystem,
  home: string,
  workspaceId: string,
): Promise<string | undefined> {
  const runs = await runsOf(fs, workspaceDir(home, workspaceId));
  return runs.find((run) => run.status === "running")?.ticket;
}

export async function isOldWorkspace(
  fs: ReaderFileSystem,
  home: string,
  workspaceId: string,
): Promise<boolean> {
  return !(await fs.exists(`${workspaceDir(home, workspaceId)}/${flowDataPath}`));
}
