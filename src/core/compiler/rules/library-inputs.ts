import {
  acceptsVariable,
  effectiveInputs,
  hostVariables,
  outputNames,
  unknownLibraries,
  type LibraryLookup,
} from "../../flow/libraries.js";
import type { Flow, Node } from "../../flow/schema.js";
import { isVariableName, valueProblem, type Variable } from "../../flow/variables.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "library-inputs";

type LibraryNode = Extract<Node, { type: "library" }>;

function inputProblem(
  input: Variable,
  assignment: ReturnType<typeof effectiveInputs>[string] | undefined,
  available: readonly Variable[],
): string | undefined {
  const { name } = input;
  if (assignment === undefined) {
    return input.mode === "mandatory"
      ? `Input "${name}" is Mandatory and has no value.`
      : undefined;
  }
  if (assignment.kind === "value") {
    const { value } = assignment;
    switch (valueProblem(input, value)) {
      case "empty":
        return `Input "${name}" has an empty value.`;
      case "not-true-false":
        return `"${value}" is not a value of true/false input "${name}"; use true or false.`;
      case "not-an-option":
        return `"${value}" is not an option of input "${name}".`;
      case undefined:
        return undefined;
    }
  }
  const variable = available.find((candidate) => candidate.name === assignment.name);
  if (variable === undefined) {
    return `Input "${name}" uses "${assignment.name}", which this blueprint does not have.`;
  }
  if (acceptsVariable(input, variable)) return undefined;
  return variable.type !== input.type
    ? `Input "${name}" is ${input.type} but "${variable.name}" is ${variable.type}.`
    : `"${variable.name}" has options that input "${name}" does not accept.`;
}

function inputErrors(flow: Flow, use: LibraryNode, lookup: LibraryLookup): ValidationError[] {
  const inputs = lookup(use.settings.libraryId)?.inputs ?? [];
  const assignments = effectiveInputs(flow, use, lookup);
  const available = hostVariables(flow, lookup);
  return inputs.flatMap((input): ValidationError[] => {
    const message = inputProblem(input, assignments[input.name], available);
    return message === undefined
      ? []
      : [{ rule: id, node: use.id, field: `inputs.${input.name}`, message }];
  });
}

function outputErrors(
  use: LibraryNode,
  named: Record<string, string>,
  declared: ReadonlySet<string>,
  counts: ReadonlyMap<string, number>,
): ValidationError[] {
  return Object.entries(named).flatMap(([output, here]): ValidationError[] => {
    const problem =
      here === ""
        ? "is empty"
        : !isVariableName(here)
          ? "is not a valid name"
          : declared.has(here) || (counts.get(here) ?? 0) > 1
            ? "is already used in this blueprint"
            : undefined;
    return problem === undefined
      ? []
      : [
          {
            rule: id,
            node: use.id,
            field: `outputs.${output}`,
            message: `"Name here" for output "${output}" ${problem}.`,
          },
        ];
  });
}

export const rule: Rule = {
  id,
  message:
    "Each Mandatory input of a library node has a value, each value given fits the input's type and options, and each output's \"Name here\" is a valid name no one else in this blueprint uses.",
  check: (flow, context): ValidationError[] => {
    const lookup = context?.libraries ?? unknownLibraries;
    const uses = flow.nodes.filter((node): node is LibraryNode => node.type === "library");
    const named = outputNames(flow, lookup);
    const declared = new Set((flow.settings.variables ?? []).map(({ name }) => name));
    const counts = new Map<string, number>();
    for (const here of Object.values(named).flatMap(Object.values)) {
      counts.set(here, (counts.get(here) ?? 0) + 1);
    }
    return uses.flatMap((use) => [
      ...inputErrors(flow, use, lookup),
      ...outputErrors(use, named[use.id] ?? {}, declared, counts),
    ]);
  },
};
