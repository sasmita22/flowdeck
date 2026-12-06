import { scopeLine, type ScopeParts } from "../../compiler/scope-line.js";
import { handoffFolderLine } from "../../flow/handoff.js";
import type { Node } from "../../flow/schema.js";

type AgentCompileInputs = {
  piece: string;
  scope: ScopeParts;
};

export function compileAgent(
  node: Extract<Node, { type: "agent" }>,
  inputs: AgentCompileInputs,
): {
  path: string;
  content: string;
} {
  const { piece, scope } = inputs;
  const { instructions, model } = node.settings;
  const fields: [string, string | undefined][] = [
    ["name", piece],
    ["description", `${scopeLine(scope)} ${instructions}`],
    ["model", model === "" ? undefined : model],
  ];
  const frontmatter = fields
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
    .join("");
  const body = [
    "@unfilled: the build agents replace this draft with the finished agent.",
    "## Role",
    instructions,
    "## Inputs",
    handoffFolderLine(scope.kind),
    "## Steps",
    instructions,
    "## Output",
    "## When to stop",
    "Stop once the output is written.",
  ].join("\n\n");
  return {
    path: `plugin/agents/${piece}.md`,
    content: `---\n${frontmatter}---\n${body}\n`,
  };
}
