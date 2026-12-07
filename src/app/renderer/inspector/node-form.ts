import type { z } from "zod";
import { agentPlaceholder } from "../../../core/compiler/rules/required-settings.js";
import { agentModelChoices } from "../../../core/flow/choices.js";
import {
  hostVariables,
  unknownLibraries,
  type LibraryLookup,
} from "../../../core/flow/libraries.js";
import type { Flow, Node, NodeType } from "../../../core/flow/schema.js";
import type { Variable, VariableType } from "../../../core/flow/variables.js";
import { producedRows } from "../../../core/nodes/agent/execute.js";
import { registry } from "../../../core/nodes/registry.js";
import { agentProduceRowTestIds } from "../test-ids.js";
import {
  asChoices,
  assignField,
  describeFields,
  withChoices,
  type FieldDescription,
  type FieldRow,
  type FieldValue,
  type Form,
} from "./schema-form.js";

type Path = readonly string[];

const typeForm = (
  labels: Record<string, string>,
  {
    multiline = [],
    hidden = [],
    optionLabels = {},
    choices = {},
    placeholders = {},
    fallbacks = {},
    addLabels = {},
  }: {
    multiline?: string[];
    hidden?: string[];
    optionLabels?: Form["optionLabels"];
    choices?: NonNullable<Form["choices"]>;
    placeholders?: NonNullable<Form["placeholders"]>;
    fallbacks?: NonNullable<Form["fallbacks"]>;
    addLabels?: NonNullable<Form["addLabels"]>;
  } = {},
): Form => ({
  prefix: "node-setting",
  labels,
  optionLabels,
  multiline: new Set(multiline),
  hidden: new Set(hidden),
  choices,
  placeholders,
  fallbacks,
  addLabels,
});

const forms: Record<NodeType, Form> = {
  agent: typeForm(
    {
      instructions: "Instructions",
      model: "Model",
      produces: "Variables it produces",
      "produces.variable": "Variable name",
      "produces.trueIf": "True if",
      "produces.falseIf": "False if",
      "produces.write": "What to write",
    },
    {
      multiline: ["instructions"],
      choices: { model: agentModelChoices },
      placeholders: { instructions: agentPlaceholder },
      addLabels: { produces: "+ Produce variable" },
    },
  ),
  gate: typeForm(
    { stopWhen: "Condition to stop", condition: "Stop when", instruction: "Instruction" },
    {
      multiline: ["condition", "instruction"],
      optionLabels: { stopWhen: { always: "Always", conditional: "Conditional" } },
    },
  ),
  loop: typeForm(
    { condition: "Repeat until", cap: "Round limit", onCap: "At the round limit" },
    {
      multiline: ["condition"],
      optionLabels: { onCap: { ask: "Ask me", fail: "Fail the run" } },
    },
  ),
  trigger: typeForm({}),
  output: typeForm({ name: "Output name", type: "Output type" }),
  fork: typeForm({}),
  join: typeForm(
    { wait: "Continue when", onBranchFail: "If a branch does not start" },
    {
      optionLabels: {
        wait: { all: "Every branch is done", first: "The first branch is done" },
        onBranchFail: {
          wait: "Wait for me to decide",
          skip: "Go on without it",
          stop: "Stop the run",
        },
      },
    },
  ),
  branch: typeForm({ variable: "Variable name" }),
  library: typeForm({}, { hidden: ["libraryId", "label", "overrides", "inputs", "outputs"] }),
};

const lockedMessage = "This setting is locked";

type SettingsSchema = z.ZodObject<z.ZodRawShape>;

const schemaOf = (type: NodeType) => registry[type].settings as SettingsSchema;

const declaredVariables = (flow: Flow | undefined, lookup: LibraryLookup): readonly Variable[] =>
  flow === undefined ? [] : hostVariables(flow, lookup);

const branchableVariables = (flow: Flow | undefined, lookup: LibraryLookup): string[] =>
  declaredVariables(flow, lookup).flatMap(({ name, type }) => (type === "text" ? [] : [name]));

const guidanceKeys: Readonly<Record<VariableType, readonly string[]>> = {
  "true/false": ["trueIf", "falseIf"],
  enum: [],
  text: ["write"],
};

const optionIfs = (index: number, options: readonly string[]): FieldDescription[] =>
  options.map((option) => ({
    control: "text",
    path: ["produces", String(index), "ifs", option],
    testId: agentProduceRowTestIds.if(index, option),
    label: `${JSON.stringify(option)} if`,
  }));

const typedProduceRow = (row: FieldRow, index: number, declared?: Variable): FieldRow => {
  const shown = new Set([
    "variable",
    ...(declared === undefined ? [] : guidanceKeys[declared.type]),
  ]);
  const kept = row.fields.filter(({ path }) => shown.has(path[2] ?? ""));
  return {
    ...row,
    fields: declared?.type === "enum" ? [...kept, ...optionIfs(index, declared.options)] : kept,
  };
};

const withTypedProduceRows = (
  fields: FieldDescription[],
  variables: readonly Variable[],
  settings: Readonly<Record<string, unknown>>,
): FieldDescription[] => {
  const rows = producedRows(settings);
  return fields.map((field) =>
    field.control === "rows" && field.path[0] === "produces"
      ? {
          ...field,
          rows: field.rows.map((row, index) =>
            typedProduceRow(
              row,
              index,
              variables.find(({ name }) => name === rows[index]?.variable),
            ),
          ),
        }
      : field,
  );
};

const gateFields = (
  fields: FieldDescription[],
  settings: Readonly<Record<string, unknown>>,
): FieldDescription[] =>
  settings["stopWhen"] === "conditional"
    ? fields
    : fields.filter(({ path }) => path[0] !== "condition");

export const describeNodeFields = (
  type: NodeType,
  flow?: Flow,
  settings: Readonly<Record<string, unknown>> = {},
  lookup: LibraryLookup = unknownLibraries,
): FieldDescription[] => {
  const fields = describeFields(schemaOf(type), forms[type], settings);
  if (type === "branch") {
    return withChoices(fields, "variable", asChoices(branchableVariables(flow, lookup)));
  }
  if (type === "agent") {
    const variables = declaredVariables(flow, lookup);
    return withChoices(
      withTypedProduceRows(fields, variables, settings),
      "produces.variable",
      asChoices(variables.map(({ name }) => name)),
    );
  }
  return type === "gate" ? gateFields(fields, settings) : fields;
};

type SettingResult = { node: Node } | { error: string };

export const applyNodeSetting = (node: Node, path: Path, value: FieldValue): SettingResult => {
  const form = forms[node.type];
  if (form.hidden?.has(path.join("."))) return { error: lockedMessage };
  const schema = schemaOf(node.type);
  const next = assignField(schema, node.settings, path, value);
  const parsed = schema.safeParse(next);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => i.message).join("; ") };
  return { node: { ...node, settings: parsed.data } as Node };
};
