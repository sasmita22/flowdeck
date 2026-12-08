import { producedVariables, unknownLibraries } from "../../flow/libraries.js";
import { isVariableName } from "../../flow/variables.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "output-sources";

export const rule: Rule = {
  id,
  message:
    'Each Output of a blueprint has its own valid name and a source: a variable this blueprint produces, by an Agent or a Library node\'s "Name here", that no other Output uses.',
  check: (flow, context) => {
    const owned = new Set(
      producedVariables(flow, context?.libraries ?? unknownLibraries).map(({ name }) => name),
    );
    return (flow.settings.outputs ?? []).flatMap(
      ({ name, source }, index, outputs): ValidationError[] => {
        const quoted = JSON.stringify(name);
        const nameProblem = !isVariableName(name)
          ? `Output ${quoted} may only use letters, digits, dashes and underscores, in parts joined by single dots, each part starting with a letter or digit.`
          : outputs.findIndex((other) => other.name === name) !== index
            ? `Output ${quoted} has the same name as another Output; rename one.`
            : undefined;
        const sourceProblem =
          source === ""
            ? `Output ${quoted} has no source; pick a variable this blueprint produces.`
            : !owned.has(source)
              ? `Output ${quoted} reads "${source}", which nothing in this blueprint produces.`
              : outputs.findIndex((other) => other.source === source) !== index
                ? `Output ${quoted} reads "${source}", which another Output already reads.`
                : undefined;
        return [
          ...(nameProblem === undefined
            ? []
            : [{ rule: id, field: `outputs.${index}.name`, message: nameProblem }]),
          ...(sourceProblem === undefined
            ? []
            : [{ rule: id, field: `outputs.${index}.source`, message: sourceProblem }]),
        ];
      },
    );
  },
};
