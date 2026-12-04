import { z } from "zod";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { Problem } from "../../core/compiler/problems.js";
import { openedFlowSchema } from "../../core/flow/flow-store.js";
import { labelPrefix, unknownLibraries, type LibraryLookup } from "../../core/flow/libraries.js";
import { mainFlow } from "../../core/flow/main-flow.js";
import { Flow, type BuildConfig } from "../../core/flow/schema.js";
import {
  blueprintVariables,
  groupVariables,
  type FoundVariable,
  type LibraryUse,
} from "../../core/flow/variables.js";
import {
  isValidBranchName,
  recommendedBranch,
  type RequestBranch,
} from "../../core/run/branch-name.js";
import {
  deleteBuildResultSchema,
  deletePreviewSchema,
  type DeletePreview,
  type KeptAfterDelete,
} from "../../core/run/delete-build.js";
import {
  buildVersionResultSchema,
  workspaceRunDetailSchema,
  workspaceRunSummarySchema,
  type WorkspaceRunDetail,
  type WorkspaceRunSummary,
} from "../../core/run/listing.js";
import type { FlowdeckBridge } from "../preload/bridge.js";
import { selectDirty, type CanvasState } from "./canvas/store.js";
import { labelFor } from "../../core/nodes/defaults.js";
import type { SaveState } from "./save-store.js";
import { buildTarget, sessionFolder, type BuildTarget } from "./workspace-store.js";

type RunBridge = Pick<
  FlowdeckBridge,
  | "buildVersion"
  | "listRuns"
  | "loadRun"
  | "followRun"
  | "unfollowRun"
  | "followRuns"
  | "unfollowRuns"
  | "onRunsChanged"
  | "onRunState"
  | "stopRun"
  | "deleteBuild"
  | "deleteRun"
  | "deletePendingBuild"
  | "deletePreview"
  | "deletePendingPreview"
  | "defaultBranch"
  | "listBranches"
  | "checkedOutBranches"
  | "openFlow"
  | "expandFlow"
>;

type IgnoredNode = { id: string; label: string };

export type BranchMode = "new" | "existing";

type ExistingBranch = { name: string; reason: string | null };

export type BuildDialog = {
  flowId: string;
  version: number;
  name: string;
  repo: string;
  base: string;
  variables: FoundVariable[];
  values: Record<string, string | boolean>;
  buildModel: string;
  branches: string[];
  checkedOut: Record<string, string>;
  branchMode: BranchMode;
  branchName: string;
  branchNameEdited: boolean;
  existingBranch: string | null;
  ignored: readonly IgnoredNode[];
  target: BuildTarget;
  step: "form" | "confirm";
  error: string | null;
  problem: string | null;
};

type BuildDialogEdit = Partial<
  Pick<
    BuildDialog,
    "name" | "repo" | "base" | "buildModel" | "branchMode" | "branchName" | "existingBranch"
  >
>;

type BuildSource = {
  flowId: string;
  version: number;
  buildConfig: BuildConfig;
  variables: FoundVariable[];
  problem?: string;
};

type VariableGroup = {
  path: string | null;
  heading: string | null;
  variables: FoundVariable[];
};

const toAsk = (flow: Flow): FoundVariable[] => blueprintVariables(flow, unknownLibraries).toAsk;

export const variableGroups = (variables: readonly FoundVariable[]): VariableGroup[] => {
  const used = new Map<string, VariableGroup>();
  for (const variable of variables) {
    if (variable.group === undefined) continue;
    const { path, name } = variable.group;
    const group = used.get(path) ?? { path, heading: `${path} · ${name}`, variables: [] };
    group.variables.push(variable);
    used.set(path, group);
  }
  return [
    {
      path: null,
      heading: null,
      variables: variables.filter((variable) => variable.group === undefined),
    },
    ...[...used.values()].sort((a, b) => (a.path ?? "").localeCompare(b.path ?? "")),
  ];
};

const expandAnswerSchema = z.union([
  z.object({ problem: z.string() }),
  z.object({
    flow: Flow,
    uses: z.array(
      z.object({
        path: z.string(),
        name: z.string(),
        kind: z.enum(["node-library", "session-library"]),
      }),
    ),
  }),
]);

const unexpandable = "The libraries could not be expanded";

const usedLibraries = (flow: Flow, uses: readonly LibraryUse[]): LibraryLookup => {
  const byId = new Map(
    flow.nodes.flatMap((node) => {
      if (node.type !== "library") return [];
      const use = uses.find(({ path }) => path === labelPrefix(node.settings.label));
      return use === undefined ? [] : [[node.settings.libraryId, use] as const];
    }),
  );
  return (libraryId) => {
    const use = byId.get(libraryId);
    return use && { name: use.name, kind: use.kind, sessions: [], uses: [], sends: [] };
  };
};

type KeptBuild = { buildId: string } & KeptAfterDelete;

type DeleteQuestion =
  | { kind: "build"; id: string }
  | { kind: "pending"; id: string }
  | { kind: "run"; id: string; from: "runs" | "run-page" };

export type ConfirmingDelete =
  | (Exclude<DeleteQuestion, { kind: "run" }> & { preview: DeletePreview })
  | Extract<DeleteQuestion, { kind: "run" }>;

export const losesWork = (question: ConfirmingDelete): boolean =>
  question.kind !== "run" && (question.preview.dirtyWorktree || question.preview.unpushedBranch);

type DeleteWorktree = { path: string; branch: string; losesWork: boolean };

export const selectDeleteWorktrees = (question: ConfirmingDelete): DeleteWorktree[] =>
  question.kind === "run"
    ? []
    : (question.preview.worktrees ?? []).map(({ path, branch, dirtyWorktree, unpushedBranch }) => ({
        path,
        branch,
        losesWork: dirtyWorktree || unpushedBranch,
      }));

export type RunState = {
  runs: WorkspaceRunSummary[];
  runDetails: Record<string, WorkspaceRunDetail>;
  runningOrder: string[];
  starting: boolean;
  error: string | null;
  problems: Problem[] | null;
  buildDialog: BuildDialog | null;
  kept: KeptBuild[] | null;
  menuOpen: string | null;
  confirmingDelete: ConfirmingDelete | null;
  connect(): Promise<void>;
  watchRun(runId: string): () => void;
  watchRuns(): () => void;
  openBuild(source?: BuildSource): Promise<void>;
  editBuild(patch: BuildDialogEdit): void;
  setValue(name: string, value: string | boolean): void;
  confirmBuild(): Promise<string | null>;
  cancelBuild(): void;
  dismissProblems(): void;
  deleteBuild(buildId: string): Promise<boolean>;
  stop(runId: string): Promise<void>;
  openMenu(key: string): void;
  closeMenu(): void;
  askDelete(question: DeleteQuestion): Promise<void>;
  cancelDelete(): void;
  deleteRun(runId: string): Promise<boolean>;
  deletePendingBuild(id: string): Promise<boolean>;
};

export const selectRunningCount = (run: Pick<RunState, "runs">): number =>
  run.runs.filter(({ status }) => status === "running").length;

export const selectLiveRun = (
  run: Pick<RunState, "runs" | "runningOrder">,
): WorkspaceRunSummary | null => {
  const latest = run.runningOrder.at(-1);
  return run.runs.find(({ id, status }) => id === latest && status === "running") ?? null;
};

export const selectExistingBranches = (run: Pick<RunState, "buildDialog">): ExistingBranch[] => {
  const dialog = run.buildDialog;
  if (dialog === null) return [];
  return dialog.branches.map((name) => {
    const path = dialog.checkedOut[name];
    return { name, reason: path === undefined ? null : `Checked out in ${path}` };
  });
};

const oneSessionTarget: BuildTarget = {
  repoOverride: true,
  existingBranch: true,
  branch: true,
  sessions: [],
};

const chosenBranch = (dialog: BuildDialog): RequestBranch | null => {
  if (dialog.branchMode === "new" || !dialog.target.existingBranch) {
    const name = dialog.branchName;
    const base = dialog.target.repoOverride ? dialog.base : "";
    return isValidBranchName(name) ? { mode: "new", name, base } : null;
  }
  const name = dialog.existingBranch;
  const free = name !== null && dialog.branches.includes(name) && !(name in dialog.checkedOut);
  return free ? { mode: "existing", name } : null;
};

const emptyTextValues = ({ variables, values }: BuildDialog): string[] =>
  variables
    .filter(({ kind, name }) => kind === "text" && (values[name] ?? "") === "")
    .map(({ name }) => name);

export const selectBuildRefusal = (run: Pick<RunState, "buildDialog">): string | null => {
  if (run.buildDialog?.problem != null) return run.buildDialog.problem;
  const empty = run.buildDialog === null ? [] : emptyTextValues(run.buildDialog);
  return empty.length === 0 ? null : `Give a value for ${empty.join(", ")}`;
};

export const selectCanBuild = (run: Pick<RunState, "buildDialog">): boolean => {
  const dialog = run.buildDialog;
  if (dialog === null) return false;
  const { repoOverride } = dialog.target;
  return (
    dialog.problem === null &&
    dialog.name.trim() !== "" &&
    (!repoOverride || dialog.repo !== "") &&
    (!repoOverride || dialog.branchMode === "existing" || dialog.base !== "") &&
    (!dialog.target.branch || chosenBranch(dialog) !== null) &&
    emptyTextValues(dialog).length === 0
  );
};

export const needsSessionSetup = (problems: readonly Problem[] | null): boolean =>
  problems?.some(
    ({ container, node, field }) =>
      container !== undefined && node === undefined && field !== undefined,
  ) ?? false;

const branchKeptBecause = {
  commits: "holds commits, so it was kept.",
  "open-pr": "was kept: an open pull request uses it.",
  "pr-unknown": "was kept: its pull request status could not be checked.",
  "remote-delete-failed": "on GitHub could not be deleted.",
} as const;

const branchNote = ({ branch, reason, remotes }: Extract<KeptBuild, { kind: "branch" }>) =>
  reason === "remote-moved"
    ? `${branch} on ${(remotes ?? []).join(", ")} has work this build didn't make, so it was kept.`
    : `${branch} ${branchKeptBecause[reason ?? "commits"]}`;

export const selectKeptNote = (kept: KeptBuild): string => {
  switch (kept.kind) {
    case "worktree":
      return `The build is deleted. Its worktree held work, so it was kept at ${kept.path}`;
    case "branch":
      return `The build is deleted. Its branch ${branchNote(kept)}`;
    case "folder":
      return `The build is deleted. Its folder ${kept.path} is outside FLOWDECK_HOME, so it was left in place.`;
  }
};

export const selectKeptNotes = ({ kept }: Pick<RunState, "kept">): string[] =>
  (kept ?? []).map(selectKeptNote);

const defaults = (variables: readonly FoundVariable[]): Record<string, string | boolean> =>
  Object.fromEntries(
    variables.flatMap(({ name, kind }) => (kind === "yes-no" ? [[name, false]] : [])),
  );

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const buildIdOf = (runId: string): string => runId.slice(0, runId.indexOf("/"));

type RunBuildOption = { buildId: string; label: string };

export const runBuildOptions = (runs: readonly WorkspaceRunSummary[]): RunBuildOption[] => {
  const options = new Map<string, RunBuildOption>();
  for (const run of runs) {
    const buildId = buildIdOf(run.id);
    if (!options.has(buildId)) options.set(buildId, { buildId, label: run.buildName });
  }
  return [...options.values()];
};

export const runsOfBuild = (
  runs: readonly WorkspaceRunSummary[],
  buildId: string | undefined,
): WorkspaceRunSummary[] =>
  buildId === undefined ? [...runs] : runs.filter((run) => buildIdOf(run.id) === buildId);

const workspaceRunStateSchema = workspaceRunDetailSchema.extend({ runId: z.string() });

export const createRunStore = ({
  bridge,
  save,
  canvas,
}: {
  bridge: RunBridge;
  save: StoreApi<SaveState>;
  canvas: StoreApi<CanvasState>;
}): StoreApi<RunState> =>
  createStore<RunState>()((set, get) => {
    let refusedDelete: { runId: string; message: string } | undefined;

    const clearRefusedDelete = () => {
      if (refusedDelete !== undefined && get().error === refusedDelete.message) {
        set({ error: null });
      }
      refusedDelete = undefined;
    };

    const clearRefusedDeleteOnceStopped = (runId: string, running: boolean) => {
      if (refusedDelete?.runId === runId && !running) clearRefusedDelete();
    };

    const setDetail = (runId: string, detail: WorkspaceRunDetail) => {
      set({ runDetails: { ...get().runDetails, [runId]: detail } });
      clearRefusedDeleteOnceStopped(runId, detail.status === "running");
    };

    const loadRuns = async () => {
      try {
        const runs = z.array(workspaceRunSummarySchema).parse(await bridge.listRuns());
        const running = runs.filter(({ status }) => status === "running").map(({ id }) => id);
        const still = get().runningOrder.filter((id) => running.includes(id));
        const started = running.filter((id) => !still.includes(id));
        set({ runs, runningOrder: [...still, ...started] });
        if (refusedDelete !== undefined) {
          clearRefusedDeleteOnceStopped(refusedDelete.runId, running.includes(refusedDelete.runId));
        }
      } catch (thrown) {
        set({ error: messageOf(thrown) });
      }
    };

    const failed = (thrown: unknown) => set({ error: messageOf(thrown) });

    let runsWatchers = 0;

    const saveFirst = (): Promise<boolean> => {
      const saver = save.getState();
      if (selectDirty(canvas.getState())) return saver.save();
      if (!saver.hasSavedVersion) return saver.save({ force: true });
      return Promise.resolve(true);
    };

    const savedSource = async (): Promise<BuildSource | null> => {
      if (!(await saveFirst())) {
        const { saveCancelled, error } = save.getState();
        if (!saveCancelled) set({ error: error ?? "The blueprint could not be saved" });
        return null;
      }
      const { flowId, version } = save.getState();
      if (flowId === null || version === null) {
        set({ error: "Save the blueprint before building it" });
        return null;
      }
      const { flow } = canvas.getState();
      const source = { flowId, version, buildConfig: sessionFolder(flow) };
      const answer = expandAnswerSchema.safeParse(await bridge.expandFlow({ flow }));
      if (!answer.success) {
        return { ...source, variables: toAsk(flow), problem: unexpandable };
      }
      if ("problem" in answer.data) {
        return { ...source, variables: toAsk(flow), problem: answer.data.problem };
      }
      const { flow: expanded, uses } = answer.data;
      return { ...source, variables: groupVariables(toAsk(expanded), uses) };
    };

    const startingBase = async ({ repo, base }: BuildConfig): Promise<string> => {
      if (base !== undefined) return base;
      if (repo === undefined || repo === "") return "";
      const answer = z.string().safeParse(await bridge.defaultBranch({ repo }));
      return answer.success ? answer.data : "";
    };

    const branchesSchema = z.array(z.string());
    const checkedOutSchema = z.record(z.string(), z.string());

    const repoBranches = async (
      repo: string,
    ): Promise<Pick<BuildDialog, "branches" | "checkedOut">> => {
      if (repo === "") return { branches: [], checkedOut: {} };
      const [branches, checkedOut] = await Promise.all([
        bridge.listBranches({ repo }).then((answer) => branchesSchema.parse(answer)),
        bridge.checkedOutBranches({ repo }).then((answer) => checkedOutSchema.parse(answer)),
      ]).catch(() => [[], {}] as const);
      return { branches: [...branches], checkedOut: { ...checkedOut } };
    };

    const followName = (dialog: BuildDialog): BuildDialog =>
      dialog.branchNameEdited
        ? dialog
        : { ...dialog, branchName: recommendedBranch(dialog.name, dialog.branches) };

    const expandedOrSaved = async (
      flow: Flow,
    ): Promise<{ flow: Flow; uses: readonly LibraryUse[] }> => {
      const answer = expandAnswerSchema.safeParse(await bridge.expandFlow({ flow }));
      return answer.success && "flow" in answer.data ? answer.data : { flow, uses: [] };
    };

    const openedVersion = async (
      flowId: string,
    ): Promise<{
      ignored: IgnoredNode[];
      buildModel: string;
      target: BuildTarget;
      buildConfig: BuildConfig | null;
    }> => {
      const flow = openedFlowSchema.nullable().parse(await bridge.openFlow({ flowId }))?.flow;
      const expanded = flow ? await expandedOrSaved(flow) : undefined;
      const main =
        flow && expanded ? mainFlow(flow, usedLibraries(flow, expanded.uses)) : undefined;
      return {
        ignored: (main?.ignored ?? []).map((node) => ({ id: node.id, label: labelFor(node) })),
        buildModel: flow?.settings.buildModel ?? "",
        target: expanded ? buildTarget(expanded.flow) : oneSessionTarget,
        buildConfig: expanded ? sessionFolder(expanded.flow) : null,
      };
    };

    const editDialog = (edit: (dialog: BuildDialog) => BuildDialog) => {
      const { buildDialog } = get();
      if (buildDialog !== null) set({ buildDialog: { ...edit(buildDialog), error: null } });
    };

    return {
      runs: [],
      runDetails: {},
      runningOrder: [],
      starting: false,
      error: null,
      problems: null,
      buildDialog: null,
      kept: null,
      menuOpen: null,
      confirmingDelete: null,

      connect: async () => {
        bridge.onRunState((value) => {
          const workspaceRun = workspaceRunStateSchema.safeParse(value);
          if (!workspaceRun.success) return;
          const { runId, ...detail } = workspaceRun.data;
          setDetail(runId, detail);
        });
        bridge.onRunsChanged(() => void loadRuns());
      },

      watchRun: (runId) => {
        let watching = true;
        void bridge.followRun({ runId }).catch(failed);
        void bridge
          .loadRun({ runId })
          .then((value) => {
            const parsed = workspaceRunDetailSchema.safeParse(value);
            if (watching && parsed.success) setDetail(runId, parsed.data);
          })
          .catch(failed);
        return () => {
          watching = false;
          clearRefusedDelete();
          void bridge.unfollowRun({ runId }).catch(failed);
        };
      },

      watchRuns: () => {
        runsWatchers += 1;
        if (runsWatchers === 1) void bridge.followRuns().catch(failed);
        void loadRuns();
        return () => {
          clearRefusedDelete();
          runsWatchers -= 1;
          if (runsWatchers === 0) void bridge.unfollowRuns().catch(failed);
        };
      },

      openBuild: async (source) => {
        const opened = source ?? (await savedSource());
        if (opened === null) return;
        const { flowId, version, variables, problem = null } = opened;
        const { ignored, buildModel, target, buildConfig } = await openedVersion(flowId);
        const prefill = buildConfig ?? opened.buildConfig;
        const repo = prefill.repo ?? "";
        const [base, { branches, checkedOut }] = await Promise.all([
          startingBase(prefill),
          repoBranches(repo),
        ]);
        set({
          error: null,
          buildDialog: {
            flowId,
            version,
            name: "",
            repo,
            base,
            variables,
            values: defaults(variables),
            buildModel,
            branches,
            checkedOut,
            branchMode: "new",
            branchName: recommendedBranch("", branches),
            branchNameEdited: false,
            existingBranch: null,
            ignored,
            target,
            step: "form",
            error: null,
            problem,
          },
        });
      },

      editBuild: (patch) => {
        const { repo } = patch;
        const moved = repo !== undefined && repo !== get().buildDialog?.repo;
        editDialog((dialog) =>
          followName({
            ...dialog,
            ...(moved && { base: "", branches: [], checkedOut: {}, existingBranch: null }),
            ...patch,
            branchNameEdited: dialog.branchNameEdited || patch.branchName !== undefined,
          }),
        );
        if (!moved) return;
        void repoBranches(repo).then((loaded) => {
          const dialog = get().buildDialog;
          if (dialog?.repo !== repo) return;
          set({ buildDialog: followName({ ...dialog, ...loaded }) });
        });
        if (get().buildDialog?.base !== "") return;
        void startingBase({ repo })
          .catch(() => "")
          .then((base) => {
            const dialog = get().buildDialog;
            if (dialog?.repo !== repo || dialog.base !== "") return;
            set({ buildDialog: { ...dialog, base } });
          });
      },

      setValue: (name, value) =>
        editDialog((dialog) => ({ ...dialog, values: { ...dialog.values, [name]: value } })),

      confirmBuild: async () => {
        const dialog = get().buildDialog;
        if (dialog === null || !selectCanBuild(get()) || get().starting) return null;
        const branch = dialog.target.branch ? chosenBranch(dialog) : undefined;
        if (branch === null) return null;
        if (dialog.step === "form" && dialog.ignored.length > 0) {
          set({ buildDialog: { ...dialog, step: "confirm", error: null } });
          return null;
        }
        const { flowId, version, name, values, target } = dialog;
        const repo = target.repoOverride ? dialog.repo : "";
        const base = target.repoOverride ? dialog.base : "";
        const buildModel = dialog.buildModel.trim();
        set({ starting: true });
        const refuse = (error: string, problems: Problem[] | null = null) => {
          set({ starting: false, problems, buildDialog: { ...dialog, error } });
          return null;
        };
        let answer: unknown;
        try {
          answer = await bridge.buildVersion({
            flowId,
            version,
            name,
            ...(repo === "" ? {} : { repo }),
            ...(base === "" ? {} : { base }),
            ...(branch === undefined ? {} : { branch }),
            values,
            ...(buildModel === "" ? {} : { buildModel }),
          });
        } catch (thrown) {
          return refuse(messageOf(thrown));
        }
        const result = buildVersionResultSchema.safeParse(answer);
        if (!result.success) return refuse("unexpected build result");
        if (result.data.kind === "error") {
          return refuse(result.data.message, result.data.problems ?? null);
        }
        if (result.data.kind === "started") {
          set({ starting: false, error: null, problems: null, buildDialog: null });
          return result.data.pendingId;
        }
        set({ starting: false, error: null, problems: null, buildDialog: null });
        return result.data.id;
      },

      cancelBuild: () => set({ buildDialog: null }),

      dismissProblems: () => set({ problems: null }),

      deleteBuild: async (buildId) => {
        try {
          const result = deleteBuildResultSchema.parse(await bridge.deleteBuild({ buildId }));
          if (!result.ok) {
            set({ kept: null, error: result.message });
            return false;
          }
          set({
            kept: result.kept?.map((kept) => ({ buildId, ...kept })) ?? null,
            error: null,
          });
          return true;
        } catch (thrown) {
          set({ kept: null, error: messageOf(thrown) });
          return false;
        }
      },

      stop: async (runId) => {
        try {
          await bridge.stopRun({ runId });
        } catch (thrown) {
          set({ error: messageOf(thrown) });
        }
      },

      openMenu: (key) => set({ menuOpen: key }),

      closeMenu: () => set({ menuOpen: null }),

      askDelete: async (question) => {
        if (question.kind === "run") {
          set({ confirmingDelete: question });
          return;
        }
        try {
          const preview = deletePreviewSchema.parse(
            question.kind === "build"
              ? await bridge.deletePreview({ buildId: question.id })
              : await bridge.deletePendingPreview({ id: question.id }),
          );
          set({ confirmingDelete: { ...question, preview } });
        } catch (thrown) {
          set({ error: messageOf(thrown) });
        }
      },

      cancelDelete: () => set({ confirmingDelete: null }),

      deleteRun: async (runId) => {
        try {
          await bridge.deleteRun({ runId });
          return true;
        } catch (thrown) {
          refusedDelete = { runId, message: messageOf(thrown) };
          set({ error: refusedDelete.message });
          return false;
        }
      },

      deletePendingBuild: async (id) => {
        try {
          await bridge.deletePendingBuild({ id });
          return true;
        } catch (thrown) {
          set({ error: messageOf(thrown) });
          return false;
        }
      },
    };
  });
