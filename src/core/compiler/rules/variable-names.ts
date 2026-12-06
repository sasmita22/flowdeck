import { isVariableName } from "../../flow/variables.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "variable-names";

export const rule: Rule = {
  id,
  message:
    "Each variable has its own name, using only letters, digits, dashes and underscores, in parts joined by single dots, each part starting with a letter or digit.",
  check: (flow) =>
    (flow.settings.variables ?? []).flatMap(({ name }, index, variables): ValidationError[] => {
      const field = `variables.${index}.name`;
      const quoted = JSON.stringify(name);
      if (!isVariableName(name)) {
        return [
          {
            rule: id,
            field,
            message: `Variable ${quoted} may only use letters, digits, dashes and underscores, in parts joined by single dots, each part starting with a letter or digit.`,
          },
        ];
      }
      const repeat = variables.findIndex((other) => other.name === name) !== index;
      return repeat
        ? [
            {
              rule: id,
              field,
              message: `Variable ${quoted} is declared more than once; rename one.`,
            },
          ]
        : [];
    }),
};
