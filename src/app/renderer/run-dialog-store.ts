import { createStore, type StoreApi } from "zustand/vanilla";
import { flowDataSchema, type FlowData } from "../../core/compiler/flow-data.js";
import type { Variable } from "../../core/flow/variables.js";
import type { FlowdeckBridge } from "../preload/bridge.js";
import type { FieldValue } from "./inspector/schema-form.js";
import { editRunDraft, newRunDraft, type RunDraft } from "./run-dialog-form.js";

type RunDialogBridge = Pick<FlowdeckBridge, "buildVariables">;

export type RunDialog = {
  buildId: string;
  variables: Variable[] | null;
  draft: RunDraft;
  error: string | null;
};

export type RunDialogState = {
  dialog: RunDialog | null;
  open(buildId: string): Promise<void>;
  edit(path: readonly string[], value: FieldValue): string | null;
  close(): void;
};

const writtenVariables = flowDataSchema.shape.variables.unwrap();

const dialogVariable = ({
  default: written,
  ...declared
}: NonNullable<FlowData["variables"]>[number]): Variable =>
  written === undefined ? declared : { ...declared, default: String(written) };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const createRunDialogStore = ({
  bridge,
}: {
  bridge: RunDialogBridge;
}): StoreApi<RunDialogState> =>
  createStore<RunDialogState>()((set, get) => ({
    dialog: null,
    open: async (buildId) => {
      const opened: RunDialog = { buildId, variables: null, draft: newRunDraft([]), error: null };
      set({ dialog: opened });
      const stillOpen = () => get().dialog === opened;
      try {
        const variables = writtenVariables
          .parse(await bridge.buildVariables({ buildId }))
          .map(dialogVariable);
        if (stillOpen()) set({ dialog: { ...opened, variables, draft: newRunDraft(variables) } });
      } catch (error) {
        if (stillOpen()) set({ dialog: { ...opened, error: messageOf(error) } });
      }
    },
    edit: (path, value) => {
      const { dialog } = get();
      if (dialog !== null)
        set({ dialog: { ...dialog, draft: editRunDraft(dialog.draft, path, value) } });
      return null;
    },
    close: () => set({ dialog: null }),
  }));
