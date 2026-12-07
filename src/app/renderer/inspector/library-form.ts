import {
  acceptsVariable,
  effectiveInputs,
  hostVariables,
  outputNames,
  type LibraryLookup,
  type LibrarySession,
} from "../../../core/flow/libraries.js";
import type { Flow, Node } from "../../../core/flow/schema.js";
import type { Variable } from "../../../core/flow/variables.js";
import { libraryTestIds, type LibraryOverrideField } from "../test-ids.js";
import type { FieldDescription } from "./schema-form.js";
import { asSelect, defaultChoices } from "./variable-form.js";

export type LibraryNode = Extract<Node, { type: "library" }>;

type Override = LibraryNode["settings"]["overrides"][string];

type Inputs = NonNullable<LibraryNode["settings"]["inputs"]>;

type Assignment = Inputs[string];

export type SourceOption = { readonly value: string; readonly label: string };

export type InputRow = {
  readonly name: string;
  readonly type: Variable["type"];
  readonly mode: Variable["mode"];
  readonly sources: readonly SourceOption[];
  readonly source: string;
  readonly value?: FieldDescription;
};

export type OutputRow = { readonly name: string; readonly here: string };

const notSet = "not-set";
const fixedValue = "value";
const variablePrefix = "variable:";

const libraryInputs = (use: LibraryNode, lookup: LibraryLookup): readonly Variable[] =>
  lookup(use.settings.libraryId)?.inputs ?? [];

const libraryOutputs = (use: LibraryNode, lookup: LibraryLookup): readonly Variable[] =>
  lookup(use.settings.libraryId)?.outputs ?? [];

const sourceOf = (assignment: Assignment | undefined): string => {
  if (assignment === undefined) return notSet;
  return assignment.kind === "value" ? fixedValue : `${variablePrefix}${assignment.name}`;
};

const valueField = (input: Variable): FieldDescription => {
  const field: FieldDescription = {
    control: "text",
    path: ["inputs", input.name],
    testId: libraryTestIds.inputValue(input.name),
    label: "Value",
  };
  const choices = defaultChoices(input);
  return choices === undefined ? field : asSelect(field, choices);
};

export function inputRows(flow: Flow, use: LibraryNode, lookup: LibraryLookup): InputRow[] {
  const own = new Set(Object.values(outputNames(flow, lookup)[use.id] ?? {}));
  const available = hostVariables(flow, lookup).filter(({ name }) => !own.has(name));
  const assignments = effectiveInputs(flow, use, lookup);
  return libraryInputs(use, lookup).map((input) => {
    const assignment = assignments[input.name];
    return {
      name: input.name,
      type: input.type,
      mode: input.mode,
      sources: [
        { value: notSet, label: "Not set" },
        { value: fixedValue, label: "Fixed value" },
        ...available
          .filter((variable) => acceptsVariable(input, variable))
          .map(({ name }) => ({ value: `${variablePrefix}${name}`, label: name })),
      ],
      source: sourceOf(assignment),
      ...(assignment?.kind === "value" ? { value: valueField(input) } : {}),
    };
  });
}

const withInputs = (
  flow: Flow,
  use: LibraryNode,
  lookup: LibraryLookup,
  name: string,
  assignment: Assignment | undefined,
): LibraryNode => {
  const current = effectiveInputs(flow, use, lookup);
  const inputs: Inputs = Object.fromEntries(
    libraryInputs(use, lookup).flatMap(({ name: declared }) => {
      const kept = declared === name ? assignment : current[declared];
      return kept === undefined ? [] : [[declared, kept]];
    }),
  );
  return { ...use, settings: { ...use.settings, inputs } };
};

export function withInputSource(
  flow: Flow,
  use: LibraryNode,
  lookup: LibraryLookup,
  name: string,
  source: string,
): LibraryNode {
  const input = libraryInputs(use, lookup).find((declared) => declared.name === name);
  const assignment: Assignment | undefined =
    source === fixedValue
      ? { kind: "value", value: input?.default ?? "" }
      : source.startsWith(variablePrefix)
        ? { kind: "variable", name: source.slice(variablePrefix.length) }
        : undefined;
  return withInputs(flow, use, lookup, name, assignment);
}

export const withInputValue = (
  flow: Flow,
  use: LibraryNode,
  lookup: LibraryLookup,
  name: string,
  value: string,
): LibraryNode => withInputs(flow, use, lookup, name, { kind: "value", value });

export function outputRows(flow: Flow, use: LibraryNode, lookup: LibraryLookup): OutputRow[] {
  const named = outputNames(flow, lookup)[use.id] ?? {};
  return libraryOutputs(use, lookup).map(({ name }) => ({ name, here: named[name] ?? name }));
}

export function withOutputName(
  flow: Flow,
  use: LibraryNode,
  lookup: LibraryLookup,
  name: string,
  here: string,
): LibraryNode {
  const outputs = Object.fromEntries(
    outputRows(flow, use, lookup).map((row) => [row.name, row.name === name ? here : row.here]),
  );
  return { ...use, settings: { ...use.settings, outputs } };
}

export type LibraryEdit = (flow: Flow, use: LibraryNode, lookup: LibraryLookup) => LibraryNode;

export const editedLibrary = (
  flow: Flow,
  use: LibraryNode,
  lookup: LibraryLookup,
  edit: LibraryEdit,
): LibraryNode => {
  const edited = edit(flow, use, lookup);
  if (edited.settings.inputs !== undefined) return edited;
  return {
    ...edited,
    settings: { ...edited.settings, inputs: effectiveInputs(flow, use, lookup) },
  };
};

export const renamedLibrary = (node: LibraryNode, label: string): LibraryNode => ({
  ...node,
  label,
  settings: { ...node.settings, label },
});

export const sessionValue = (
  node: LibraryNode,
  session: LibrarySession,
  field: LibraryOverrideField,
): string => node.settings.overrides[session.id]?.[field] ?? session[field];

export function overriddenLibrary(
  node: LibraryNode,
  session: LibrarySession,
  field: LibraryOverrideField,
  value: string,
): LibraryNode {
  const { [session.id]: current = {}, ...others } = node.settings.overrides;
  const kept: Override = Object.fromEntries(
    Object.entries(current).filter(([key]) => key !== field),
  );
  const next: Override =
    value === "" || value === session[field] ? kept : { ...kept, [field]: value };
  const overrides = Object.keys(next).length === 0 ? others : { ...others, [session.id]: next };
  return { ...node, settings: { ...node.settings, overrides } };
}
