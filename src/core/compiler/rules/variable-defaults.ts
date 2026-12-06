import type { Variable } from "../../flow/variables.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "variable-defaults";

const defaultProblem = (variable: Variable): string | undefined => {
  const name = JSON.stringify(variable.name);
  const fallback = variable.default ?? "";
  if (fallback === "") return `Optional variable ${name} has no default; give it one.`;
  if (variable.type === "true/false" && fallback !== "true" && fallback !== "false") {
    return `Optional variable ${name} defaults to ${JSON.stringify(fallback)}; a true/false default is true or false.`;
  }
  if (variable.type === "enum" && !variable.options.includes(fallback)) {
    return `Optional variable ${name} defaults to ${JSON.stringify(fallback)}, which is not one of its options.`;
  }
  return undefined;
};

export const rule: Rule = {
  id,
  message:
    "An Optional variable has a default: true or false for a true/false variable, one of its options for an enum.",
  check: (flow) =>
    (flow.settings.variables ?? []).flatMap((variable, index): ValidationError[] => {
      if (variable.mode !== "optional") return [];
      const message = defaultProblem(variable);
      return message === undefined
        ? []
        : [{ rule: id, field: `variables.${index}.default`, message }];
    }),
};
