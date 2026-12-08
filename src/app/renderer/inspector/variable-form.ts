import { z } from "zod";
import { producedVariables, type LibraryLookup } from "../../../core/flow/libraries.js";
import { FlowSettings, type Flow } from "../../../core/flow/schema.js";
import { isWorkflow } from "../../../core/flow/structure.js";
import { Variable, type BlueprintOutput, type VariableType } from "../../../core/flow/variables.js";
import {
  assignField,
  describeFields,
  type FieldDescription,
  type FieldRow,
  type FieldValue,
  type Form,
} from "./schema-form.js";

type Path = readonly string[];

const variablesSchema = z.object({ variables: z.array(Variable) });

const variablesForm: Form = {
  prefix: "settings",
  labels: {
    variables: "Variables",
    "variables.name": "Name",
    "variables.type": "Type",
    "variables.options": "Options",
    "variables.mode": "Mode",
    "variables.default": "Default",
  },
  optionLabels: { "variables.mode": { mandatory: "Mandatory", optional: "Optional" } },
  placeholders: { "variables.options": "One per line" },
  addLabels: { variables: "+ Add variable" },
  hidden: new Set(["variables.role"]),
};

type Role = Variable["role"];

const newVariable = (role: Role): Variable => ({
  name: "",
  type: "text",
  options: [],
  mode: "mandatory",
  role,
});

export const defaultChoices = (variable: Variable): readonly string[] | undefined => {
  if (variable.type === "true/false") return ["true", "false"];
  if (variable.type === "enum") return variable.options;
  return undefined;
};

export const asSelect = (
  field: FieldDescription,
  options: readonly string[],
): FieldDescription => ({
  control: "select",
  path: field.path,
  testId: field.testId,
  label: field.label,
  options: [...options],
  optionLabels: Object.fromEntries(options.map((option) => [option, option])),
  variants: {},
});

const typedRow = (row: FieldRow, variable: Variable): FieldRow => ({
  ...row,
  fields: row.fields.flatMap((field) => {
    const key = field.path[2];
    if (key === "options") return variable.type === "enum" ? [field] : [];
    if (key !== "default") return [field];
    if (variable.mode !== "optional") return [];
    const choices = defaultChoices(variable);
    return [choices === undefined ? field : asSelect(field, choices)];
  }),
});

export const describeVariableFields = (variables: readonly Variable[]): FieldDescription[] =>
  describeFields(variablesSchema, variablesForm, { variables }).map((field) =>
    field.control === "rows"
      ? {
          ...field,
          rows: field.rows.map((row, index) => {
            const variable = variables[index];
            return variable === undefined ? row : typedRow(row, variable);
          }),
        }
      : field,
  );

export type VariableSection = {
  readonly role: Role;
  readonly label: string;
  readonly rows: readonly (FieldRow & { readonly index: number })[];
};

const sectionLabels: readonly (readonly [Role, string])[] = [
  ["input", "Inputs"],
  ["internal", "Variables"],
];

export const variableSections = (flow: Flow): VariableSection[] => {
  const variables = flow.settings.variables ?? [];
  const [list] = describeVariableFields(variables);
  const rows = (list?.control === "rows" ? list.rows : []).map((row, index) => ({
    ...row,
    index,
  }));
  if (isWorkflow(flow)) return [{ role: "internal", label: "Variables", rows }];
  return sectionLabels.map(([role, label]) => ({
    role,
    label,
    rows: rows.filter(({ index }) => variables[index]?.role === role),
  }));
};

const isAdd = (value: FieldValue): boolean =>
  typeof value === "object" && "row" in value && value.row === "add";

export const applyVariableSetting = (
  settings: FlowSettings,
  path: Path,
  value: FieldValue,
  role: Role = "internal",
): FlowSettings => {
  const current = settings.variables ?? [];
  const next =
    path.length === 1 && isAdd(value)
      ? [...current, newVariable(role)]
      : (assignField(FlowSettings, settings, path, value) as FlowSettings).variables;
  return { ...settings, variables: (next ?? []).map((variable) => Variable.parse(variable)) };
};

export type OutputRow = {
  readonly index: number;
  readonly name: string;
  readonly source: string;
  readonly sources: readonly string[];
  readonly type?: VariableType;
  readonly options: readonly string[];
};

export const outputRows = (flow: Flow, lookup: LibraryLookup): OutputRow[] => {
  const owned = producedVariables(flow, lookup);
  const sources = owned.map(({ name }) => name);
  return (flow.settings.outputs ?? []).map(({ name, source }, index): OutputRow => {
    const variable = owned.find((candidate) => candidate.name === source);
    return variable === undefined
      ? { index, name, source, sources, options: [] }
      : { index, name, source, sources, type: variable.type, options: variable.options };
  });
};

const withOutputs = (settings: FlowSettings, outputs: BlueprintOutput[]): FlowSettings => ({
  ...settings,
  outputs,
});

export const addOutput = (settings: FlowSettings): FlowSettings =>
  withOutputs(settings, [...(settings.outputs ?? []), { name: "", source: "" }]);

export const removeOutput = (settings: FlowSettings, index: number): FlowSettings =>
  withOutputs(
    settings,
    (settings.outputs ?? []).filter((_, at) => at !== index),
  );

export const applyOutputSetting = (
  settings: FlowSettings,
  index: number,
  field: keyof BlueprintOutput,
  value: string,
): FlowSettings =>
  withOutputs(
    settings,
    (settings.outputs ?? []).map((output, at) =>
      at === index ? { ...output, [field]: value } : output,
    ),
  );
