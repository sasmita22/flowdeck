import type { EventLine, RunState } from "./run-folder.js";

type StopNode = { type: string; settings?: Record<string, unknown> };

export const stopsTheRun = (node: StopNode): boolean =>
  (node.type === "gate" && node.settings?.["stopWhen"] === "conditional") ||
  (node.type === "loop" && node.settings?.["onCap"] !== "ask");

const stopLead = "STOPPED NODE ";

export function stopMarker(nodeId: string): string {
  return `${stopLead}${nodeId}`;
}

const markerLine = new RegExp(`${stopLead}([^\\s\`]+)\`?\\s*$`);

export function runStop(
  state: RunState,
  events: readonly EventLine[],
): { slug: string; node?: string } | undefined {
  const slug = Object.entries(state.ended ?? {}).find(([, end]) => end === "stopped")?.[0];
  if (slug === undefined) return undefined;
  const sessionId = state.sessions?.[slug]?.sessionId;
  const reply = events
    .filter((line) => line.event === "Stop" && line.sessionId === sessionId)
    .at(-1)?.payload["last_assistant_message"];
  const node = typeof reply === "string" ? markerLine.exec(reply)?.[1] : undefined;
  return node === undefined ? { slug } : { slug, node };
}
