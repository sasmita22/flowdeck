import { useMemo } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { modelChoices } from "../../../core/flow/choices.js";
import { FlowSettings } from "../../../core/flow/schema.js";
import type { Actions } from "../actions.js";
import { selectFlowSettingsIssues, type CanvasState } from "../canvas/store.js";
import { blueprintVariableTestIds, controlTestIds, libraryTestIds } from "../test-ids.js";
import { ModelField } from "../fields/model-field.js";
import { UsedByList } from "../used-by-list.js";
import { libraryUsers } from "../used-by.js";
import { Field, type Commit } from "./field.js";
import {
  assignField,
  settingsFields,
  sharedFieldFor,
  type FieldDescription,
} from "./schema-form.js";
import { applyVariableSetting, variableSections, type VariableSection } from "./variable-form.js";

type Role = NonNullable<VariableSection["role"]>;

const sectionIds: Record<Role, { list: string; add: string; addLabel: string }> = {
  input: {
    list: libraryTestIds.blueprintInputs,
    add: libraryTestIds.blueprintAddInput,
    addLabel: "+ Add input",
  },
  output: {
    list: libraryTestIds.blueprintOutputs,
    add: libraryTestIds.blueprintAddOutput,
    addLabel: "+ Add output",
  },
  internal: {
    list: blueprintVariableTestIds.list,
    add: blueprintVariableTestIds.add,
    addLabel: "+ Add variable",
  },
};

const sectionField = (section: VariableSection, role: Role): FieldDescription => ({
  control: "rows",
  path: ["variables"],
  testId: sectionIds[role].list,
  label: section.label,
  addLabel: sectionIds[role].addLabel,
  addTestId: sectionIds[role].add,
  rows: [...section.rows],
});

export function BlueprintSettingsSection({
  canvas,
  actions,
}: {
  canvas: StoreApi<CanvasState>;
  actions: Pick<Actions, "openBlueprint"> | undefined;
}) {
  const settings = useStore(canvas, (state) => state.flow.settings);
  const summaries = useStore(canvas, (state) => state.librarySummaries);
  const openFlowId = useStore(canvas, (state) => state.openFlowId);
  const flow = useStore(canvas, (state) => state.flow);
  const libraries = useStore(canvas, (state) => state.libraries);
  const issues = useMemo(() => selectFlowSettingsIssues(flow, libraries), [flow, libraries]);
  const sections = useMemo(() => variableSections(flow), [flow]);
  const users = useMemo(
    () => libraryUsers(summaries, openFlowId ?? undefined),
    [summaries, openFlowId],
  );

  const commit: Commit = (path, value) => {
    const { flow, updateSettings } = canvas.getState();
    updateSettings(assignField(FlowSettings, flow.settings, path, value) as FlowSettings);
    return null;
  };
  const commitVariable =
    (role: Role): Commit =>
    (path, value) => {
      const { flow, updateSettings } = canvas.getState();
      updateSettings(applyVariableSetting(flow.settings, path, value, role));
      return null;
    };
  const fieldFor = (field: FieldDescription) =>
    sharedFieldFor(field.path) === "model" ? (
      <ModelField
        key={field.testId}
        label={field.label}
        value={settings.buildModel}
        choices={modelChoices}
        testId={field.testId}
        onChange={(model) => commit(field.path, model)}
      />
    ) : (
      <Field key={field.testId} field={field} values={settings} commit={commit} />
    );

  return (
    <div
      data-testid={controlTestIds.blueprintSettings}
      style={{ display: "flex", flexDirection: "column", gap: 6, flexShrink: 0 }}
    >
      {settingsFields().map(fieldFor)}
      {sections.map((section) => {
        const role = section.role ?? "internal";
        return (
          <Field
            key={role}
            field={sectionField(section, role)}
            values={settings}
            commit={commitVariable(role)}
            issues={issues}
          />
        );
      })}
      {users !== null && openFlowId !== null && (
        <>
          <h3 style={{ fontSize: "var(--fs-sm)", margin: "8px 0 0" }}>Used by</h3>
          <UsedByList
            scope="settings"
            libraryId={openFlowId}
            users={users}
            onOpen={(flowId) => void actions?.openBlueprint(flowId)}
          />
        </>
      )}
    </div>
  );
}
