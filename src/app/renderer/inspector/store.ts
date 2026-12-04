import type { ActivityEntry } from "../../../core/run/activity.js";

function stepOutcome(entry: Extract<ActivityEntry, { kind: "tool" }>, ended: boolean): string {
  if (entry.result !== undefined) {
    const duration =
      entry.durationMs === undefined ? "" : ` · ${(entry.durationMs / 1000).toFixed(1)}s`;
    return ` · ${entry.result}${duration}`;
  }
  if (entry.input === undefined) return "";
  return ended ? " · no result" : " · running";
}

export function entryText(
  entry: ActivityEntry,
  { ended = false }: { ended?: boolean } = {},
): string {
  switch (entry.kind) {
    case "tool":
      return `${entry.tool} ${entry.summary}${stepOutcome(entry, ended)}`;
    case "subagent":
      return `${entry.agentType} ${entry.summary} ${entry.state}`;
    case "turn":
      return `Turn ended: ${entry.summary}`;
    case "failure":
      return `Failed: ${entry.summary}`;
    case "context":
    case "kept":
      return entry.summary;
    case "pr":
      return `Opened ${entry.url}`;
  }
}
