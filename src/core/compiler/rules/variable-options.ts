import { safeName, type Variable } from "../../flow/variables.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "variable-options";

const reservedExits = new Set(["else", "in"]);

const optionsProblem = ({ name, options }: Variable): string | undefined => {
  const variable = JSON.stringify(name);
  if (options.length === 0) return `Enum variable ${variable} has no options; add at least one.`;
  if (options.includes("")) return `Enum variable ${variable} has an empty option; name it.`;
  const unsafe = options.find((option) => !safeName.test(option));
  if (unsafe !== undefined) {
    return `Enum variable ${variable} has the option ${JSON.stringify(unsafe)}; use letters, digits, - and _, starting with a letter or digit.`;
  }
  const repeated = options.find((option, index) => options.indexOf(option) !== index);
  if (repeated !== undefined) {
    return `Enum variable ${variable} lists the option ${JSON.stringify(repeated)} more than once.`;
  }
  const reserved = options.find((option) => reservedExits.has(option));
  return reserved === undefined
    ? undefined
    : `Enum variable ${variable} cannot have an option named ${JSON.stringify(reserved)}; a Branch uses that name for its own exit.`;
};

export const rule: Rule = {
  id,
  message:
    "An enum variable has at least one option, each a safe name, named once and none named else or in.",
  check: (flow) =>
    (flow.settings.variables ?? []).flatMap((variable, index): ValidationError[] => {
      if (variable.type !== "enum") return [];
      const message = optionsProblem(variable);
      return message === undefined
        ? []
        : [{ rule: id, field: `variables.${index}.options`, message }];
    }),
};
