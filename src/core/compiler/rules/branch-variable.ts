import { hostVariables, unknownLibraries } from "../../flow/libraries.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "branch-variable";

export const rule: Rule = {
  id,
  message:
    "A Branch names a true/false or enum variable to branch on and cannot sit inside a Loop body.",
  check: (flow, context) => {
    const variables = hostVariables(flow, context?.libraries ?? unknownLibraries);
    return flow.nodes.flatMap((node): ValidationError[] => {
      if (node.type !== "branch") return [];
      const errors: ValidationError[] = [];
      const { variable } = node.settings;
      if (variable === "") {
        errors.push({
          rule: id,
          node: node.id,
          field: "variable",
          message: `${node.id} needs a variable; pick a true/false or enum variable to branch on.`,
        });
      }
      const declared = variables.find(({ name }) => name === variable);
      if (declared?.type === "text") {
        errors.push({
          rule: id,
          node: node.id,
          field: "variable",
          message: `${node.id} branches on ${JSON.stringify(variable)}, a text variable; pick a true/false or enum variable.`,
        });
      }
      if (node.parent !== undefined) {
        errors.push({
          rule: id,
          node: node.id,
          message: `${node.id} is inside ${node.parent}; a Branch cannot sit inside a Loop body.`,
        });
      }
      return errors;
    });
  },
};
