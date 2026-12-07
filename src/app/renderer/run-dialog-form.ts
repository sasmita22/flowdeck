import type { Variable } from "../../core/flow/variables.js";
import { runCommandLine } from "../../core/run/run-command.js";
import type { FieldDescription, FieldValue } from "./inspector/schema-form.js";
import { asSelect, defaultChoices } from "./inspector/variable-form.js";
import { pageTestIds } from "./test-ids.js";

export type RunDraft = {
  readonly brief: string;
  readonly values: Readonly<Record<string, string>>;
};

const briefField: FieldDescription = {
  control: "text",
  path: ["brief"],
  testId: pageTestIds.runDialogBrief,
  label: "Brief",
};

const modeText = (variable: Variable): string => {
  if (variable.mode === "mandatory") return "Mandatory";
  return variable.default === undefined ? "Optional" : `Optional, default ${variable.default}`;
};

const variableField = (variable: Variable): FieldDescription => {
  const field: FieldDescription = {
    control: "text",
    path: ["values", variable.name],
    testId: pageTestIds.runDialogVariable(variable.name),
    label: `${variable.name} · ${modeText(variable)}`,
  };
  const choices = defaultChoices(variable);
  return choices === undefined ? field : asSelect(field, choices);
};

export const runDialogFields = (variables: readonly Variable[]): FieldDescription[] => [
  briefField,
  ...variables.map(variableField),
];

export const newRunDraft = (variables: readonly Variable[]): RunDraft => ({
  brief: "",
  values: Object.fromEntries(
    variables.flatMap(({ name, mode, default: fallback }) =>
      mode === "optional" && fallback !== undefined ? [[name, fallback]] : [],
    ),
  ),
});

export const editRunDraft = (
  draft: RunDraft,
  path: readonly string[],
  value: FieldValue,
): RunDraft => {
  if (typeof value !== "string") return draft;
  const [section, name] = path;
  if (section === "brief") return { ...draft, brief: value };
  if (section === "values" && name !== undefined) {
    return { ...draft, values: { ...draft.values, [name]: value } };
  }
  return draft;
};

export const runDraftCommand = (draft: RunDraft, variables: readonly Variable[]): string =>
  runCommandLine(draft.brief.trim(), variables, draft.values);
