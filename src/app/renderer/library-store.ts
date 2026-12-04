import { z } from "zod";
import { createStore, type StoreApi } from "zustand/vanilla";
import { doctorReportSchema, type DoctorReport } from "../../core/doctor/connectors.js";
import { flowSummarySchema, type FlowSummary } from "../../core/flow/flow-store.js";
import {
  buildEntriesSchema,
  buildFileContentSchema,
  buildPictureSchema,
  buildProjectSchema,
  buildTreeSchema,
  pendingBuildTreeSchema,
  workspaceBuildSummarySchema,
  type BuildEntry,
  type BuildFileContent,
  type BuildProject,
  type BuildTree,
  type WorkspaceBuildSummary,
  type WorkspaceRunSummary,
} from "../../core/run/listing.js";
import type { SnapshotKey } from "../../core/run/build-progress.js";
import type { FlowdeckBridge } from "../preload/bridge.js";

export type LibraryBridge = Pick<
  FlowdeckBridge,
  | "listFlows"
  | "listBuilds"
  | "renameFlow"
  | "pinFlow"
  | "deleteFlow"
  | "buildFiles"
  | "buildPicture"
  | "buildTree"
  | "buildProject"
  | "buildEntries"
  | "pendingBuildTree"
  | "doctor"
  | "doctorWorktrees"
>;

type DeleteQuestion = Pick<FlowSummary, "flowId" | "name">;

export const blueprintKindLabel: Record<FlowSummary["kind"], string> = {
  workflow: "Workflow",
  "node-library": "Node library",
  "session-library": "Session library",
  incomplete: "Incomplete",
};

type BuildFiles = { buildId: string; list: BuildFileContent[]; selected: string | null };

type OpenTree = BuildTree & { buildId: string };

type OpenProject = BuildProject & { buildId: string };

export type LibraryState = {
  flows: FlowSummary[];
  builds: WorkspaceBuildSummary[];
  loaded: boolean;
  error: string | null;
  files: BuildFiles | null;
  tree: OpenTree | null;
  project: OpenProject | null;
  projectEntries: Record<string, BuildEntry[]>;
  pendingTrees: Record<string, string[] | null>;
  doctor: DoctorReport | null;
  worktrees: string[] | null;
  pictures: Record<string, string | null>;
  confirmingDelete: DeleteQuestion | null;
  refresh(): Promise<void>;
  rename(flowId: string, name: string): Promise<boolean>;
  pin(flowId: string, pinned: boolean): Promise<void>;
  askDelete(flow: DeleteQuestion): void;
  cancelDelete(): void;
  delete(flowId: string): Promise<boolean>;
  openFiles(buildId: string): Promise<void>;
  selectFile(path: string): void;
  expandProjectFolder(path: string): Promise<void>;
  loadPendingTree(pendingId: string): Promise<void>;
  loadPicture(key: SnapshotKey): Promise<void>;
  diagnose(): Promise<void>;
  listWorktrees(): Promise<void>;
};

export type BuildCard = Pick<WorkspaceBuildSummary, "id" | "name" | "createdAt" | "containers"> & {
  run: Pick<WorkspaceRunSummary, "id" | "ticket" | "status"> | null;
};

export const buildDeleteRefusal = (card: Pick<BuildCard, "run">): string | null =>
  card.run?.status === "running" ? `Stop run ${card.run.ticket} first` : null;

const pictureKey = (key: SnapshotKey) =>
  "buildId" in key ? `build:${key.buildId}` : `pending:${key.pendingId}`;

export const selectPicture = (
  state: Pick<LibraryState, "pictures">,
  key: SnapshotKey,
): string | null | undefined => state.pictures[pictureKey(key)];

const runningRun = (runs: readonly WorkspaceRunSummary[], buildId: string) => {
  const run = runs.find(
    (listed) => listed.id.startsWith(`${buildId}/`) && listed.status === "running",
  );
  return run === undefined ? null : { id: run.id, ticket: run.ticket, status: run.status };
};

export const selectBuildCards = (state: {
  builds: readonly WorkspaceBuildSummary[];
  runs: readonly WorkspaceRunSummary[];
}): BuildCard[] =>
  state.builds.map(({ id, name, createdAt, containers }) => ({
    id,
    name,
    createdAt,
    containers,
    run: runningRun(state.runs, id),
  }));

export const pinnedFirst = <T extends Pick<FlowSummary, "pinned">>(flows: readonly T[]): T[] => [
  ...flows.filter((flow) => flow.pinned),
  ...flows.filter((flow) => !flow.pinned),
];

const manifestFirst = (a: BuildFileContent, b: BuildFileContent) =>
  Number(b.path === "manifest.json") - Number(a.path === "manifest.json") ||
  a.path.localeCompare(b.path);

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const createLibraryStore = ({ bridge }: { bridge: LibraryBridge }): StoreApi<LibraryState> =>
  createStore<LibraryState>()((set, get) => ({
    flows: [],
    builds: [],
    loaded: false,
    error: null,
    files: null,
    tree: null,
    project: null,
    projectEntries: {},
    pendingTrees: {},
    doctor: null,
    worktrees: null,
    pictures: {},
    confirmingDelete: null,

    refresh: async () => {
      try {
        const [flows, builds] = await Promise.all([bridge.listFlows(), bridge.listBuilds()]);
        set({
          flows: z.array(flowSummarySchema).parse(flows),
          builds: z.array(workspaceBuildSummarySchema).parse(builds),
          loaded: true,
          error: null,
        });
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    rename: async (flowId, name) => {
      try {
        await bridge.renameFlow({ flowId, name });
      } catch (error) {
        set({ error: messageOf(error) });
        return false;
      }
      await get().refresh();
      return true;
    },

    pin: async (flowId, pinned) => {
      try {
        await bridge.pinFlow({ flowId, pinned });
      } catch (error) {
        set({ error: messageOf(error) });
        return;
      }
      await get().refresh();
    },

    askDelete: ({ flowId, name }) => set({ confirmingDelete: { flowId, name } }),

    cancelDelete: () => set({ confirmingDelete: null }),

    delete: async (flowId) => {
      try {
        await bridge.deleteFlow({ flowId });
      } catch (error) {
        set({ confirmingDelete: null, error: messageOf(error) });
        return false;
      }
      set({ confirmingDelete: null });
      await get().refresh();
      return true;
    },

    openFiles: async (buildId) => {
      set({
        files: { buildId, list: [], selected: null },
        tree: null,
        project: null,
        projectEntries: {},
      });
      const stillOpen = () => get().files?.buildId === buildId;
      try {
        const tree = buildTreeSchema.parse(await bridge.buildTree({ buildId }));
        if (!stillOpen()) return;
        set({ tree: { buildId, ...tree }, error: null });
        const [files, answer] = await Promise.all([
          bridge.buildFiles({ buildId }),
          bridge.buildProject({ buildId }),
        ]);
        if (!stillOpen()) return;
        const list = z.array(buildFileContentSchema).parse(files).sort(manifestFirst);
        const project = buildProjectSchema.nullable().parse(answer);
        set({
          files: { buildId, list, selected: list[0]?.path ?? null },
          project: project === null ? null : { buildId, ...project },
          error: null,
        });
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    expandProjectFolder: async (path) => {
      const { files, projectEntries } = get();
      if (files === null || path in projectEntries) return;
      const { buildId } = files;
      try {
        const entries = buildEntriesSchema.parse(await bridge.buildEntries({ buildId, path }));
        if (get().files?.buildId !== buildId) return;
        set((state) => ({
          projectEntries: { ...state.projectEntries, [path]: entries },
          error: null,
        }));
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    loadPendingTree: async (pendingId) => {
      try {
        const tree = pendingBuildTreeSchema
          .nullable()
          .parse(await bridge.pendingBuildTree({ pendingId }));
        set((state) => ({
          pendingTrees: { ...state.pendingTrees, [pendingId]: tree?.paths ?? null },
          error: null,
        }));
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    loadPicture: async (key) => {
      try {
        const { svg } = buildPictureSchema.parse(await bridge.buildPicture(key));
        set((state) => ({ pictures: { ...state.pictures, [pictureKey(key)]: svg }, error: null }));
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    selectFile: (path) => {
      const { files } = get();
      if (files !== null) set({ files: { ...files, selected: path } });
    },

    diagnose: async () => {
      try {
        set({ doctor: doctorReportSchema.parse(await bridge.doctor()), error: null });
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },

    listWorktrees: async () => {
      try {
        set({ worktrees: z.array(z.string()).parse(await bridge.doctorWorktrees()), error: null });
      } catch (error) {
        set({ error: messageOf(error) });
      }
    },
  }));
