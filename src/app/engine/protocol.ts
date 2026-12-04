import type { VariableValues } from "../../core/flow/variables.js";
import type { ActivityEntry } from "../../core/run/activity.js";
import type { BuildProgressEntry } from "../../core/run/build-progress.js";
import type { WorkspaceRunDetail } from "../../core/run/listing.js";

export type EngineRequest = {
  id: number;
  type:
    | "version"
    | "store-status"
    | "save-flow"
    | "list-flows"
    | "rename-flow"
    | "pin-flow"
    | "delete-flow"
    | "open-flow"
    | "expand-flow"
    | "list-runs"
    | "load-run"
    | "follow-run"
    | "unfollow-run"
    | "follow-runs"
    | "unfollow-runs"
    | "build-step-full-text"
    | "doctor"
    | "build-version"
    | "build-rebuild"
    | "build-progress-list"
    | "build-stop"
    | "build-activity"
    | "list-builds"
    | "build-files"
    | "build-tree"
    | "build-project"
    | "build-entries"
    | "pending-build-tree"
    | "build-picture"
    | "stop-run"
    | "workspace-info"
    | "list-branches"
    | "checked-out-branches"
    | "delete-build"
    | "delete-run"
    | "delete-pending-build"
    | "delete-preview"
    | "delete-pending-preview"
    | "doctor-worktrees"
    | "default-branch"
    | "blueprint-session-start"
    | "blueprint-session-stop"
    | "blueprint-session-stop-all"
    | "going-runs"
    | "stop-going-runs"
    | "assistant-list-builds"
    | "assistant-read-build";
  payload?: unknown;
};

export type EngineResponse =
  { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

export type WorkspaceRunState = WorkspaceRunDetail & { runId: string };

export type EnginePush =
  | { push: "run-state"; value: WorkspaceRunState }
  | { push: "runs-changed" }
  | { push: "session"; runId: string; value: string | null }
  | { push: "build-activity"; pendingId: string; entry: ActivityEntry }
  | ({ push: "build-progress" } & BuildProgressEntry);

export type EngineMessage = EngineResponse | EnginePush;

export type AssistantReadBuild = {
  repo: string | null;
  base: string | null;
  values: VariableValues | null;
  workspace: { path: string; exists: boolean; tree: string[] };
  worktree: {
    path: string;
    exists: boolean;
    dirty: boolean | null;
    unpushed: boolean | null;
  } | null;
};

export type StepFullText =
  { kept: false } | { kept: true; texts: Partial<Record<"input" | "output" | "report", string>> };

export type BlueprintSessionStarted = { session: string };

export type BuildVersionStarted = { kind: "started"; pendingId: string };

export type StoreOpenResult = { kind: "ready" } | { kind: "error"; message: string };
