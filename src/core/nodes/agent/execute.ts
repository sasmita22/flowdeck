import type { Node } from "../../flow/schema.js";
import { referencedVariables, type Variable } from "../../flow/variables.js";
import { nodeMarker } from "../../run/agent-calls.js";
import { answerContext } from "../gate/execute.js";
import type { ProduceRow } from "./settings.js";

type ProducedValue = { name: string; criterion: string; example: boolean | string };

type AgentTurnNode = { id: string; produces?: readonly ProducedValue[]; fill?: string };

const oneLine = (text: string | undefined) => (text ?? "").replace(/[\r\n]+/g, " ");

const producedValue = (row: ProduceRow, declared: Variable | undefined): ProducedValue => {
  const name = row.variable;
  if (declared?.type === "enum") {
    const ifs = declared.options.map(
      (option) => `${JSON.stringify(option)} if ${oneLine(row.ifs?.[option])}`,
    );
    return { name, criterion: ifs.join(", "), example: declared.options[0] ?? "" };
  }
  if (declared?.type === "text") {
    return { name, criterion: `a string: ${oneLine(row.write)}`, example: "..." };
  }
  return {
    name,
    criterion: `true if ${oneLine(row.trueIf)}, false if ${oneLine(row.falseIf)}`,
    example: true,
  };
};

const fillLine = (settings: object, variables: readonly Variable[], valuesLine?: string) => {
  if (valuesLine === undefined || !("instructions" in settings)) return undefined;
  const instructions = typeof settings.instructions === "string" ? settings.instructions : "";
  const used = referencedVariables(instructions).filter((name) =>
    variables.some((variable) => variable.name === name),
  );
  if (used.length === 0) return undefined;
  const names = used.map((name) => `{{${name}}}`).join(", ");
  return `Replace each of ${names} in your instructions with its value from the JSON that \`${valuesLine}\` prints.`;
};

export const agentTurnNode = (
  node: { id: string; settings: Node["settings"] },
  variables: readonly Variable[],
  valuesLine?: string,
): AgentTurnNode => {
  const produces = producedRows(node.settings).map((row) =>
    producedValue(
      row,
      variables.find(({ name }) => name === row.variable),
    ),
  );
  const fill = fillLine(node.settings, variables, valuesLine);
  return {
    id: node.id,
    ...(produces.length === 0 ? {} : { produces }),
    ...(fill === undefined ? {} : { fill }),
  };
};

export const producedRows = (settings: object): readonly ProduceRow[] =>
  "produces" in settings && Array.isArray(settings.produces)
    ? (settings.produces as ProduceRow[])
    : [];

export function agentType(prefix: string, piece: string): string {
  return `${prefix}:${piece}`;
}

const producedEntry = (name: string, value: boolean | string): string =>
  `${JSON.stringify(name)}: ${JSON.stringify(value)}`;

const producedObject = (values: readonly ProducedValue[]): string =>
  `{${values.map(({ name, example }) => producedEntry(name, example)).join(", ")}}`;

function produceLines(values: readonly ProducedValue[]): string {
  if (values.length === 0) return "";
  return [
    "Acceptance criteria: set each of these as it says.",
    ...values.map(({ name, criterion }) => `- ${JSON.stringify(name)}: ${criterion}`),
    `End your reply with a fenced code block tagged json that holds one object with every one of them, for example ${producedObject(values)}.`,
  ].join("\n");
}

export function agentPrompt(node: AgentTurnNode, answers: readonly string[] = []): string {
  return [
    nodeMarker(node.id),
    answerContext(answers),
    node.fill ?? "",
    "Go",
    produceLines(node.produces ?? []),
  ]
    .filter((line) => line !== "")
    .join("\n");
}
