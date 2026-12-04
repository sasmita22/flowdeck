import type { Node } from "../../flow/schema.js";
import { nodeMarker } from "../../run/agent-calls.js";
import { answerContext } from "../gate/execute.js";
import type { ProduceRow } from "./settings.js";

type AgentTurnNode = { id: string; produces?: readonly ProduceRow[] };

export const agentTurnNode = (node: { id: string; settings: Node["settings"] }): AgentTurnNode => {
  const produces = producedRows(node.settings);
  return { id: node.id, ...(produces.length === 0 ? {} : { produces }) };
};

export const producedRows = (settings: object): readonly ProduceRow[] =>
  "produces" in settings && Array.isArray(settings.produces)
    ? (settings.produces as ProduceRow[])
    : [];

export function agentType(prefix: string, piece: string): string {
  return `${prefix}:${piece}`;
}

export const yesNoEntry = (name: string, answer: boolean): string =>
  `${JSON.stringify(name)}: ${String(answer)}`;

const oneLine = (text: string) => text.replace(/[\r\n]+/g, " ");

const producedObject = (names: readonly string[]): string =>
  `{${names.map((name) => yesNoEntry(name, true)).join(", ")}}`;

const namesOf = (rows: readonly ProduceRow[]) => rows.map((row) => row.variable);

function produceLines(rows: readonly ProduceRow[]): string {
  if (rows.length === 0) return "";
  const criteria = rows.map(
    (row) =>
      `- ${JSON.stringify(row.variable)}: true if ${oneLine(row.yesIf)}, false if ${oneLine(row.noIf)}`,
  );
  return [
    "Acceptance criteria: set each of these to true or false.",
    ...criteria,
    `End your reply with a fenced code block tagged json that holds one object with every one of them, for example ${producedObject(namesOf(rows))}.`,
  ].join("\n");
}

export function agentPrompt(node: AgentTurnNode, answers: readonly string[] = []): string {
  return [nodeMarker(node.id), answerContext(answers), "Go", produceLines(node.produces ?? [])]
    .filter((line) => line !== "")
    .join("\n");
}
