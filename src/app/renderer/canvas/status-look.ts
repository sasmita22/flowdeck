import { flowProblems } from "../../../core/compiler/flow-problems.js";
import { plainReason } from "../../../core/compiler/problems.js";
import type { LibraryLookup } from "../../../core/flow/libraries.js";
import type { Flow } from "../../../core/flow/schema.js";
import type { DisplayStatus } from "../../../core/run/display.js";

const colors: Record<DisplayStatus, string> = {
  waiting: "#9ca3af",
  "not-started": "#6b7280",
  sent: "#06b6d4",
  running: "#3b82f6",
  "needs you": "#ec4899",
  stopped: "#f97316",
  failed: "#ef4444",
  done: "#22c55e",
  skipped: "var(--muted)",
};

export const statusBadge = (status: DisplayStatus): { label: string; color: string } => ({
  label: status === "not-started" ? "not started" : status,
  color: colors[status],
});

export const issueSummary = (issues: readonly string[]): { text: string; title: string } => ({
  text: issues.length === 1 ? (issues[0] ?? "") : `${issues.length} problems`,
  title: issues.join("\n"),
});

export const nodeIssuesOf = (flow: Flow, libraries: LibraryLookup): Record<string, string[]> => {
  const issues: Record<string, string[]> = {};
  for (const error of flowProblems(flow, libraries)) {
    if (error.node !== undefined)
      (issues[error.node] ??= []).push(plainReason(error.node, error.message));
  }
  return issues;
};
