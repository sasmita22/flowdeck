import type { CSSProperties } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { Field } from "./inspector/field.js";
import { CommandCopy } from "./pages/command-copy.js";
import { runDialogFields, runDraftCommand } from "./run-dialog-form.js";
import type { RunDialogState } from "./run-dialog-store.js";
import { pageTestIds } from "./test-ids.js";

const bodyStyle: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 8,
  width: 520,
  maxWidth: "90vw",
};

const errorStyle: CSSProperties = { margin: 0, color: "var(--warn)", fontSize: "var(--fs-sm)" };

export function RunDialog({ runDialog }: { runDialog: StoreApi<RunDialogState> }) {
  const dialog = useStore(runDialog, (state) => state.dialog);
  if (dialog === null) return null;
  const { variables, draft, error } = dialog;
  const { edit, close } = runDialog.getState();
  return (
    <div className="fd-overlay">
      <div
        className="fd-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-dialog-title"
        style={bodyStyle}
      >
        <h2 id="run-dialog-title">Run this build</h2>
        {error !== null && (
          <p role="alert" style={errorStyle}>
            {error}
          </p>
        )}
        {variables !== null && (
          <>
            {runDialogFields(variables).map((field) => (
              <Field key={field.testId} field={field} values={draft} commit={edit} />
            ))}
            <CommandCopy
              command={runDraftCommand(draft, variables)}
              commandTestId={pageTestIds.runDialogCommand}
              copyTestId={pageTestIds.runDialogCopy}
              copyTitle="Copy the command that starts this run in the build's workspace terminal"
            />
          </>
        )}
        <div className="fd-dialog-actions" style={{ justifyContent: "flex-end" }}>
          <button className="fd-btn" data-testid={pageTestIds.runDialogClose} onClick={close}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

export function RunBuildButton({
  buildId,
  runDialog,
}: {
  buildId: string;
  runDialog: StoreApi<RunDialogState>;
}) {
  return (
    <>
      <button
        className="fd-btn fd-btn-primary"
        data-testid={pageTestIds.buildRunButton}
        title="Fill in the run's values and copy its command"
        onClick={() => void runDialog.getState().open(buildId)}
      >
        Run
      </button>
      <RunDialog runDialog={runDialog} />
    </>
  );
}
