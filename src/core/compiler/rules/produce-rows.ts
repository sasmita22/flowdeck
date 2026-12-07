import { hostVariables, unknownLibraries } from "../../flow/libraries.js";
import { labelOf } from "../../flow/labels.js";
import type { Variable } from "../../flow/variables.js";
import type { ProduceRow } from "../../nodes/agent/settings.js";
import type { Rule, ValidationError } from "../validate.js";

const id = "produce-rows";

const blank = (text: string | undefined) => (text ?? "").trim() === "";

const listed = (parts: readonly string[], joiner: string) =>
  parts.map((part) => JSON.stringify(part)).join(joiner);

const missingGuidance = (row: ProduceRow, declared: Variable): string | undefined => {
  const name = JSON.stringify(row.variable);
  if (declared.type === "text") {
    return blank(row.write)
      ? `produces ${name} without saying what to write in it; say what to write.`
      : undefined;
  }
  if (declared.type === "enum") {
    const unsaid = declared.options.filter((option) => blank(row.ifs?.[option]));
    return unsaid.length === 0
      ? undefined
      : `produces ${name} without an if for ${listed(unsaid, " and ")}; say when it is each one.`;
  }
  const unsaid = [
    ...(blank(row.trueIf) ? ["true if"] : []),
    ...(blank(row.falseIf) ? ["false if"] : []),
  ];
  return unsaid.length === 0
    ? undefined
    : `produces ${name} without a ${listed(unsaid, " or a ")}; say when it is true and when it is false.`;
};

export const rule: Rule = {
  id,
  message:
    "Each variable an Agent produces names a declared variable and says when it is true and when false, when it is each option, or what to write.",
  check: (flow, context) => {
    const variables = hostVariables(flow, context?.libraries ?? unknownLibraries);
    return flow.nodes.flatMap((node): ValidationError[] => {
      if (node.type !== "agent") return [];
      const agent = labelOf(flow, node.id);
      return (node.settings.produces ?? []).flatMap((row): ValidationError[] => {
        if (row.variable === "") {
          return [
            {
              rule: id,
              node: node.id,
              field: "produces",
              message: `${agent} has a produced variable with no name picked; pick one.`,
            },
          ];
        }
        const declared = variables.find(({ name }) => name === row.variable);
        const problem = declared === undefined ? undefined : missingGuidance(row, declared);
        return problem === undefined
          ? []
          : [{ rule: id, node: node.id, field: "produces", message: `${agent} ${problem}` }];
      });
    });
  },
};
