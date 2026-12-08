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

type Named = { by?: string; output?: string; variable: Variable };

const sameType = (a: Variable, b: Variable): boolean =>
  acceptsVariable(a, b) && acceptsVariable(b, a);

const withArticle = (type: Variable["type"]): string =>
  `${type.startsWith("e") ? "an" : "a"} ${type}`;

function outputErrors(use: LibraryNode, all: readonly Named[]): ValidationError[] {
  return all
    .filter(({ by }) => by === use.id)
    .flatMap(({ output, variable }): ValidationError[] => {
      const here = variable.name;
      const clash = all.find(
        (other) =>
          other.by !== use.id &&
          other.variable.name === here &&
          !sameType(variable, other.variable),
      );
      const problem =
        here === ""
          ? "is empty"
          : !isVariableName(here)
            ? "is not a valid name"
            : clash !== undefined
              ? `is already "${here}" here, ${withArticle(clash.variable.type)} variable; reuse it only with the same type and options`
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
    "Each Mandatory input of a library node has a value, each value given fits the input's type and options, and each output's \"Name here\" is a valid name: a new one, or an existing variable of this blueprint with the same type and options.",
  check: (flow, context): ValidationError[] => {
    const lookup = context?.libraries ?? unknownLibraries;
    const uses = flow.nodes.filter((node): node is LibraryNode => node.type === "library");
    const named = outputNames(flow, lookup);
    const all: Named[] = [
      ...(flow.settings.variables ?? []).map((variable) => ({ variable })),
      ...uses.flatMap((use) =>
        (lookup(use.settings.libraryId)?.outputs ?? []).map((output) => ({
          by: use.id,
          output: output.name,
          variable: { ...output, name: named[use.id]?.[output.name] ?? output.name },
        })),
      ),
    ];
    return uses.flatMap((use) => [...inputErrors(flow, use, lookup), ...outputErrors(use, all)]);
  },
};
