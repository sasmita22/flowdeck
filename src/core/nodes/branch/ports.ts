import type { Port } from "../../flow/schema.js";
import type { Variable } from "../../flow/variables.js";
import type { BranchSettings } from "./settings.js";

export const ports = [
  { name: "in", direction: "in", kind: "then" },
  { name: "true", direction: "out", kind: "then" },
  { name: "false", direction: "out", kind: "then" },
] as const;

export const elsePort = "else";

const out = (name: string): Port => ({ name, direction: "out", kind: "then" });

export const branchPorts = (
  settings: BranchSettings,
  variables: readonly Variable[],
): readonly Port[] => {
  const declared = variables.find(({ name }) => name === settings.variable);
  if (declared?.type !== "enum") return ports;
  return [ports[0], ...declared.options.map(out), out(elsePort)];
};

export const branchExits = (settings: BranchSettings, variables: readonly Variable[]): string[] =>
  branchPorts(settings, variables)
    .filter(({ direction }) => direction === "out")
    .map(({ name }) => name);
