import { z } from "zod";
import { labelOf } from "./labels.js";
import type { LibraryLookup } from "./libraries.js";
import { mainFlowOnly } from "./main-flow.js";
import { coveredOnEveryPath, reachableFrom } from "./paths.js";
import type { Flow, Node } from "./schema.js";

export type VariableValues = Readonly<Record<string, string | boolean>>;

export const VariableType = z.enum(["text", "true/false", "enum"]);

const VariableSchema = z
  .object({
    name: z.string(),
    type: VariableType,
    options: z.array(z.string()),
    mode: z.enum(["mandatory", "optional"]),
    default: z.string().optional(),
    role: z.enum(["internal", "input"]).default("internal"),
  })
  .overwrite((variable) => {
    if (variable.mode === "optional") return variable;
    const kept = { ...variable };
    delete kept.default;
    return kept;
  });

export type VariableType = z.infer<typeof VariableType>;
export type Variable = z.input<typeof VariableSchema>;
export const Variable: z.ZodType<Variable, Variable> = VariableSchema;

export const BlueprintOutput = z.object({ name: z.string(), source: z.string() });

export type BlueprintOutput = z.infer<typeof BlueprintOutput>;

export type ValueProblem = "empty" | "not-true-false" | "not-an-option";

export const valueProblem = (variable: Variable, value: string): ValueProblem | undefined => {
  if (value === "") return "empty";
  if (variable.type === "true/false" && value !== "true" && value !== "false") {
    return "not-true-false";
  }
  if (variable.type === "enum" && !variable.options.includes(value)) return "not-an-option";
  return undefined;
};

export const typedValue = (variable: Variable, raw: string): string | boolean =>
  variable.type === "true/false" ? raw === "true" : raw;

export const safeName = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const reference = /\{\{\s*([^{}]*?)\s*\}\}/g;

export const isVariableName = (name: string): boolean =>
  name.split(".").every((segment) => safeName.test(segment));

export const referencedVariables = (text: string): string[] => [
  ...new Set(Array.from(text.matchAll(reference), ([, name]) => name ?? "")),
];

export const fillVariables = (text: string, values: VariableValues): string =>
  text.replace(reference, (whole, name: string) => {
    const value = values[name];
    return value === undefined ? whole : String(value);
  });

export type LibraryUse = {
  path: string;
  name: string;
  kind: "node-library" | "session-library";
};

type NodeIds = [string, ...string[]];

const collect = (entries: readonly (readonly [string, string])[]): Map<string, NodeIds> => {
  const found = new Map<string, NodeIds>();
  for (const [name, nodeId] of entries) {
    const ids = found.get(name);
    if (ids === undefined) found.set(name, [nodeId]);
    else if (!ids.includes(nodeId)) ids.push(nodeId);
  }
  return found;
};

const claimedBy = (node: Node): readonly string[] =>
  node.type === "branch" && node.settings.variable !== "" ? [node.settings.variable] : [];

const variableClaims = (flow: Flow): Map<string, NodeIds> =>
  collect(flow.nodes.flatMap((node) => claimedBy(node).map((name) => [name, node.id] as const)));

export const producedNames = (node: Node): string[] =>
  node.type === "agent"
    ? (node.settings.produces ?? []).map(({ variable }) => variable).filter((name) => name !== "")
    : [];

const producersBefore = (
  flow: Flow,
  name: string,
  claimants: readonly string[],
): string[] | undefined => {
  const producers = flow.nodes
    .filter((node) => producedNames(node).includes(name))
    .map((node) => node.id);
  if (producers.length === 0) return undefined;
  if (!claimants.every((claimant) => coveredOnEveryPath(flow, claimant, producers))) {
    return undefined;
  }
  const before = producers.filter((producer) => {
    const later = reachableFrom(flow, producer);
    return claimants.some((claimant) => later.has(claimant));
  });
  return before.length === 0 ? undefined : before;
};

type OwnedVariable = { name: string; definedBy?: string[] };

export function inferredVariables(flow: Flow): Variable[] {
  const types = new Map<string, VariableType>();
  for (const node of flow.nodes) {
    const decided = node.type === "branch" ? [node.settings.variable] : producedNames(node);
    for (const name of decided.filter((each) => each !== "")) types.set(name, "true/false");
    if (node.type !== "agent") continue;
    for (const name of referencedVariables(node.settings.instructions)) {
      if (!types.has(name)) types.set(name, "text");
    }
  }
  return [...types].map(([name, type]) => ({
    name,
    type,
    options: [],
    mode: "mandatory",
    role: "internal",
  }));
}

export type BlueprintVariables = {
  owned: OwnedVariable[];
};

const ownedVariables = (main: Flow): OwnedVariable[] =>
  [...variableClaims(main)].map(([name, claimants]): OwnedVariable => {
    const producers = producersBefore(main, name, claimants);
    return producers === undefined
      ? { name }
      : { name, definedBy: producers.map((id) => labelOf(main, id)) };
  });

export function blueprintVariables(flow: Flow, lookup: LibraryLookup): BlueprintVariables {
  return { owned: ownedVariables(mainFlowOnly(flow, lookup)) };
}

export const unproducedBranchReads = (flow: Flow): string[] =>
  ownedVariables(mainFlowOnly(flow))
    .filter(({ definedBy }) => definedBy === undefined)
    .map(({ name }) => name);
