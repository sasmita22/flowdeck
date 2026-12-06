import { z } from "zod";
import { FlowSettings } from "../../../core/flow/schema.js";
import { Variable } from "../../../core/flow/variables.js";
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
};

const newVariable: Variable = { name: "", type: "text", options: [], mode: "mandatory" };

const defaultChoices = (variable: Variable): readonly string[] | undefined => {
  if (variable.type === "true/false") return ["true", "false"];
  if (variable.type === "enum") return variable.options;
  return undefined;
};

const asSelect = (field: FieldDescription, options: readonly string[]): FieldDescription => ({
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

const isAdd = (value: FieldValue): boolean =>
  typeof value === "object" && "row" in value && value.row === "add";

export const applyVariableSetting = (
  settings: FlowSettings,
  path: Path,
  value: FieldValue,
): FlowSettings => {
  const current = settings.variables ?? [];
  const next =
    path.length === 1 && isAdd(value)
      ? [...current, newVariable]
      : (assignField(FlowSettings, settings, path, value) as FlowSettings).variables;
  return { ...settings, variables: (next ?? []).map((variable) => Variable.parse(variable)) };
};
