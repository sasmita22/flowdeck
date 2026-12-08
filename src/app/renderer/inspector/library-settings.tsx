import { useEffect, useId, useState, type CSSProperties } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { modelChoices } from "../../../core/flow/choices.js";
import type { LibrarySession } from "../../../core/flow/libraries.js";
import type { BranchState } from "../branch-store.js";
import {
  selectFieldIssues,
  selectNodeIssues,
  selectNodeWarnings,
  selectSelectedNode,
  type CanvasState,
} from "../canvas/store.js";
import { BranchField } from "../fields/branch-field.js";
import { noBranches } from "./container-settings.js";
import { fieldRowStyle, fieldStyle, issueStyle } from "../fields/field-style.js";
import { ModelField } from "../fields/model-field.js";
import { RepoField } from "../fields/repo-field.js";
import { Icon } from "../icons.js";
import { libraryCaption } from "../nodes/library-caption.js";
import { libraryTestIds, type LibraryOverrideField } from "../test-ids.js";
import { Field } from "./field.js";
import {
  editedLibrary,
  inputRows,
  outputRows,
  overriddenLibrary,
  renamedLibrary,
  sessionValue,
  withInputSource,
  withInputValue,
  withOutputName,
  type InputRow,
  type LibraryEdit,
  type LibraryNode,
  type OutputRow,
} from "./library-form.js";
import { NodeWarnings } from "./node-warnings.js";
import type { FieldDescription } from "./schema-form.js";

const headingStyle: CSSProperties = { fontSize: "var(--fs-md)", margin: "12px 0 4px" };

const subheadingStyle: CSSProperties = { fontSize: "var(--fs-sm)", margin: "8px 0 0" };

const labelStyle: CSSProperties = { display: "flex", flexDirection: "column", gap: 2 };

const selectedLibrary = (state: CanvasState): LibraryNode | null => {
  const node = selectSelectedNode(state);
  return node?.type === "library" ? node : null;
};

const outputNameNote =
  "The name this library output has in this blueprint. Branches and {{…}} here use it. It starts as the library's own name, with -2, -3 added when this blueprint already uses that name. It can be a new name, or an existing variable of the same type and options; then both set it, and the latest one to run wins.";

const modeLabel = { mandatory: "Mandatory", optional: "Optional" } as const;

const editSelected = (canvas: StoreApi<CanvasState>, edit: LibraryEdit) => {
  const state = canvas.getState();
  const current = selectedLibrary(state);
  if (current !== null) {
    state.updateNode(editedLibrary(state.flow, current, state.libraries, edit));
  }
};

const sourceField = (row: InputRow): FieldDescription => ({
  control: "select",
  path: ["inputs", row.name],
  testId: libraryTestIds.inputSource(row.name),
  label: "Value from",
  options: row.sources.map(({ value }) => value),
  optionLabels: Object.fromEntries(row.sources.map(({ value, label }) => [value, label])),
  variants: {},
});

function InputSection({
  canvas,
  node,
  rows,
  issues,
}: {
  canvas: StoreApi<CanvasState>;
  node: LibraryNode;
  rows: readonly InputRow[];
  issues: Readonly<Record<string, string>>;
}) {
  if (rows.length === 0) return null;
  return (
    <>
      <h3 style={subheadingStyle}>Inputs</h3>
      {rows.map((row) => {
        const assignment = node.settings.inputs?.[row.name];
        const fixed = assignment?.kind === "value" ? assignment.value : "";
        return (
          <fieldset key={row.name} style={labelStyle}>
            <legend>
              {row.name} · {modeLabel[row.mode]}
            </legend>
            <Field
              field={sourceField(row)}
              values={{ inputs: { [row.name]: row.source } }}
              issues={issues}
              commit={(_, source) => {
                editSelected(canvas, (flow, use, lookup) =>
                  withInputSource(flow, use, lookup, row.name, String(source)),
                );
                return null;
              }}
            />
            {row.value !== undefined && (
              <Field
                field={row.value}
                values={{ inputs: { [row.name]: fixed } }}
                commit={(_, value) => {
                  editSelected(canvas, (flow, use, lookup) =>
                    withInputValue(flow, use, lookup, row.name, String(value)),
                  );
                  return null;
                }}
              />
            )}
          </fieldset>
        );
      })}
    </>
  );
}

function OutputField({
  canvas,
  row,
  issue,
}: {
  canvas: StoreApi<CanvasState>;
  row: OutputRow;
  issue: string | undefined;
}) {
  const id = useId();
  const [explained, setExplained] = useState(false);
  const testId = libraryTestIds.outputName(row.name);
  const infoTextId = libraryTestIds.outputInfoText(row.name);
  const rename = (here: string) => {
    if (here !== row.here) {
      editSelected(canvas, (flow, use, lookup) =>
        withOutputName(flow, use, lookup, row.name, here),
      );
    }
  };
  return (
    <fieldset style={labelStyle}>
      <legend>{row.name}</legend>
      <div style={fieldStyle}>
        <div style={fieldRowStyle}>
          <label htmlFor={id}>Name here</label>
          <button
            type="button"
            className="fd-field-info"
            data-testid={libraryTestIds.outputInfo(row.name)}
            aria-label="About Name here"
            aria-expanded={explained}
            aria-controls={`${id}-info`}
            onClick={() => setExplained((shown) => !shown)}
          >
            <Icon name="info" />
          </button>
        </div>
        {explained && (
          <span id={`${id}-info`} className="fd-hint" data-testid={infoTextId}>
            {outputNameNote}
          </span>
        )}
        <input
          key={row.here}
          id={id}
          data-testid={testId}
          type="text"
          defaultValue={row.here}
          onBlur={(event) => rename(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        {issue !== undefined && (
          <span data-testid={`${testId}-issue`} role="status" style={issueStyle}>
            {issue}
          </span>
        )}
      </div>
    </fieldset>
  );
}

function SessionOverrides({
  canvas,
  node,
  session,
  branches,
}: {
  canvas: StoreApi<CanvasState>;
  node: LibraryNode;
  session: LibrarySession;
  branches: StoreApi<BranchState>;
}) {
  const change = (field: LibraryOverrideField) => (value: string) => {
    editSelected(canvas, (_flow, use) => overriddenLibrary(use, session, field, value));
  };
  const repo = sessionValue(node, session, "repo");

  useEffect(() => {
    void branches.getState().load(repo);
  }, [branches, repo]);

  const repoTestId = libraryTestIds.override(session.id, "repo");
  const branchTestId = libraryTestIds.override(session.id, "branch");
  return (
    <fieldset data-testid={`library-session-${session.id}`} style={labelStyle}>
      <legend>Session “{session.name}”</legend>
      <RepoField
        value={repo}
        testId={repoTestId}
        browseTestId={`${repoTestId}-browse`}
        onCommit={change("repo")}
        onBrowse={() => void branches.getState().browse(change("repo"))}
      />
      <BranchField
        repo={repo}
        value={sessionValue(node, session, "branch")}
        branches={branches}
        testId={branchTestId}
        infoTestId={`${branchTestId}-info`}
        errorTestId={`${branchTestId}-error`}
        onChange={change("branch")}
      />
      <ModelField
        label="Model"
        value={sessionValue(node, session, "model")}
        choices={modelChoices}
        testId={libraryTestIds.override(session.id, "model")}
        onChange={change("model")}
      />
    </fieldset>
  );
}

export function LibrarySettings({
  canvas,
  branches,
}: {
  canvas: StoreApi<CanvasState>;
  branches?: StoreApi<BranchState> | undefined;
}) {
  const node = useStore(canvas, selectedLibrary);
  const libraries = useStore(canvas, (state) => state.libraries);
  const flow = useStore(canvas, (state) => state.flow);
  if (node === null) return null;
  const library = libraries(node.settings.libraryId);
  const problems = selectNodeIssues(flow, libraries)[node.id] ?? [];
  const fieldIssues = selectFieldIssues(flow, node.id, libraries);
  const warnings = selectNodeWarnings(flow, libraries, node.id);
  const outputs = outputRows(flow, node, libraries);
  const rename = (label: string) => {
    const current = selectedLibrary(canvas.getState());
    if (current !== null && label !== current.settings.label) {
      editSelected(canvas, (_flow, use) => renamedLibrary(use, label));
    }
  };
  return (
    <section
      key={node.id}
      data-testid="node-settings"
      aria-label="Library"
      style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
    >
      <h2 style={headingStyle}>Library</h2>
      <span className="fd-palette-description">
        {libraryCaption(node.settings.libraryId, libraries)}
      </span>
      {problems.length > 0 && (
        <ul className="fd-node-problems" data-testid="node-problems" aria-label="Problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
      <NodeWarnings warnings={warnings} />
      <label style={labelStyle}>
        Label
        <input
          key={node.settings.label}
          data-testid={libraryTestIds.label}
          type="text"
          defaultValue={node.settings.label}
          onBlur={(event) => rename(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </label>
      {library?.kind === "session-library" &&
        library.sessions.map((session) => (
          <SessionOverrides
            key={session.id}
            canvas={canvas}
            node={node}
            session={session}
            branches={branches ?? noBranches}
          />
        ))}
      <InputSection
        canvas={canvas}
        node={node}
        rows={inputRows(flow, node, libraries)}
        issues={fieldIssues}
      />
      {outputs.length > 0 && (
        <>
          <h3 style={subheadingStyle}>Outputs</h3>
          {outputs.map((row) => (
            <OutputField
              key={row.name}
              canvas={canvas}
              row={row}
              issue={fieldIssues[`outputs.${row.name}`]}
            />
          ))}
        </>
      )}
    </section>
  );
}
