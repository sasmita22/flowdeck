import { hostVariables, unknownLibraries } from "../../flow/libraries.js";
import { referencedVariables } from "../../flow/variables.js";
import type { Node } from "../../flow/schema.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "variable-declared";

type Use = { field: string; names: readonly string[] };

const picked = (names: readonly string[]) => [...new Set(names)].filter((name) => name !== "");

const uses = (node: Node): Use[] => {
  if (node.type === "branch")
    return [{ field: "variable", names: picked([node.settings.variable]) }];
  if (node.type !== "agent") return [];
  return [
    { field: "instructions", names: referencedVariables(node.settings.instructions) },
    {
      field: "produces",
      names: picked((node.settings.produces ?? []).map(({ variable }) => variable)),
    },
  ];
};

export const rule: Rule = {
  id,
  message: "Every variable a node uses is declared in the blueprint's settings.",
  check: (flow, context) => {
    const declared = new Set(
      hostVariables(flow, context?.libraries ?? unknownLibraries).map(({ name }) => name),
    );
    return flow.nodes.flatMap((node) =>
      uses(node).flatMap(({ field, names }) =>
        names
          .filter((name) => !declared.has(name))
          .map((name): ValidationError => ({
            rule: id,
            node: node.id,
            field,
            message: `{{${name}}}: variable does not exist`,
          })),
      ),
    );
  },
};
