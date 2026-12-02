import { z } from "zod";
import { canonicalJson } from "../compiler/canonical-json.js";
import { runsFolder } from "./workspace.js";

export const activeRunFile = "active";
export const handoffFolderName = "handoff";
export const appHandoffFolder = "app-handoff";

const reservedNames: readonly string[] = [activeRunFile, appHandoffFolder];

export const ticketSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
  .refine((ticket) => !reservedNames.includes(ticket));

const runInputSchema = z.object({
  ticket: ticketSchema,
  brief: z.string(),
  repo: z.string(),
  branch: z.string(),
  worktree: z.string(),
  step: z.string().nullable(),
  sessionName: z.string().nullable(),
});

export const runStateSchema = runInputSchema.extend({ sessionId: z.string().nullable() });

export type RunInput = z.infer<typeof runInputSchema>;
export type RunState = z.infer<typeof runStateSchema>;

type RunFolderFileSystem = {
  exists(path: string): Promise<boolean>;
  writeFile(path: string, content: string): Promise<void>;
  mkdir(path: string): Promise<void>;
};

type HookPayload = Readonly<Record<string, unknown>>;

export const runFolder = (ws: string, ticket: string): string => `${runsFolder(ws)}/${ticket}`;

export const activeRunPath = (ws: string): string => `${runsFolder(ws)}/${activeRunFile}`;

export const renderStateMd = (state: RunState): string =>
  [
    `# Run ${state.ticket}`,
    "",
    `- Brief: ${state.brief}`,
    `- Ticket: ${state.ticket}`,
    `- Repository: ${state.repo}`,
    `- Branch: ${state.branch}`,
    `- Worktree: ${state.worktree}`,
    `- Current step: ${state.step ?? "not started"}`,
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

export const withSession = (state: RunState, payload: HookPayload): RunState => ({
  ...state,
  sessionId: stringField(payload, "session_id") ?? state.sessionId,
});

export async function openRun(
  fs: RunFolderFileSystem,
  ws: string,
  input: RunInput,
): Promise<RunState> {
  const parsed = runInputSchema.parse(input);
  const folder = runFolder(ws, parsed.ticket);
  if (await fs.exists(folder)) throw new Error(`Run ${parsed.ticket} already exists`);
  const state: RunState = { ...parsed, sessionId: null };
  await fs.writeFile(`${folder}/state.json`, canonicalJson(state));
  await fs.writeFile(`${folder}/state.md`, renderStateMd(state));
  await fs.writeFile(`${folder}/events.jsonl`, "");
  await fs.mkdir(`${folder}/${handoffFolderName}`);
  await fs.writeFile(activeRunPath(ws), parsed.ticket);
  return state;
}
