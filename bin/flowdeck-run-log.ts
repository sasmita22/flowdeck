import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { canonicalJson } from "../src/core/compiler/canonical-json.js";
import { appSessionRunLogFlag } from "../src/core/compiler/hook-settings.js";
import {
  activeRunPath,
  eventLine,
  renderStateMd,
  runFolder,
  runStateSchema,
  ticketSchema,
  withSession,
} from "../src/core/run/run-folder.js";
import { withRunLock } from "./run-lock.js";

const replace = (path: string, content: string): void => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function log(ws: string): void {
  const payload: unknown = JSON.parse(readFileSync(0, "utf8"));
  if (!isRecord(payload)) throw new Error("the hook payload is not a JSON object");
  const active = activeRunPath(ws);
  if (!existsSync(active)) return;
  const ticket = ticketSchema.parse(readFileSync(active, "utf8"));
  const folder = runFolder(ws, ticket);
  appendFileSync(`${folder}/events.jsonl`, eventLine(payload, new Date().toISOString()));
  const statePath = `${folder}/state.json`;
  withRunLock(folder, () => {
    const state = withSession(
      runStateSchema.parse(JSON.parse(readFileSync(statePath, "utf8"))),
      payload,
    );
    replace(statePath, canonicalJson(state));
    replace(`${folder}/state.md`, renderStateMd(state));
  });
}

try {
  const [ws, ...flags] = process.argv.slice(2);
  if (ws === undefined) throw new Error("no workspace folder given");
  if (!flags.includes(appSessionRunLogFlag)) log(ws);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`flowdeck-run-log: ${message.replace(/\s+/g, " ")}\n`);
}
process.exit(0);
