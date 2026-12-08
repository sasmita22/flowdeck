import { labelOf } from "./labels.js";
import { effectiveInputs, outputNames, type LibraryLookup } from "./libraries.js";
import { reachableFrom } from "./paths.js";
import type { Flow } from "./schema.js";
import { producedNames, referencedVariables } from "./variables.js";

const producerWarnings = (flow: Flow, lookup: LibraryLookup): Map<string, string[]> => {
  const warnings = new Map<string, string[]>();
  const warn = (id: string, text: string) => warnings.set(id, [...(warnings.get(id) ?? []), text]);
  const later = new Map(flow.nodes.map((node) => [node.id, reachableFrom(flow, node.id)]));
  const after = (from: string, to: string) => from !== to && (later.get(from)?.has(to) ?? false);
  const reads = (node: Flow["nodes"][number], name: string): boolean =>
    (node.type === "branch" && node.settings.variable === name) ||
    (node.type === "agent" && referencedVariables(node.settings.instructions).includes(name)) ||
    (node.type === "library" &&
      Object.values(effectiveInputs(flow, node, lookup)).some(
        (input) => input.kind === "variable" && input.name === name,
      ));
  const passedUp = (name: string) =>
    (flow.settings.outputs ?? []).some(({ source }) => source === name);
  const mapped = outputNames(flow, lookup);
  const sets = (node: Flow["nodes"][number]): string[] => [
    ...producedNames(node),
    ...Object.values(mapped[node.id] ?? {}),
  ];
  const names = new Set(flow.nodes.flatMap(sets));
  for (const name of names) {
    const producers = flow.nodes.filter((node) => sets(node).includes(name)).map((node) => node.id);
    const readers = flow.nodes.filter((node) => reads(node, name)).map((node) => node.id);
    const readByNodeLater = (id: string) => readers.some((reader) => after(id, reader));
    const readLater = (id: string) => passedUp(name) || readByNodeLater(id);
    for (const first of producers) {
      for (const second of producers) {
        if (first === second || !readLater(second)) continue;
        if (after(first, second)) {
          warn(
            first,
            `${labelOf(flow, first)} sets "${name}", but ${labelOf(flow, second)} sets it again later, so ${readByNodeLater(second) ? "what reads it gets" : "the Output passes up"} ${labelOf(flow, second)}'s value.`,
          );
        } else if (!after(second, first) && readLater(first)) {
          warn(
            first,
            `${labelOf(flow, first)} and ${labelOf(flow, second)} both set "${name}" side by side; ${readByNodeLater(first) ? "what reads it gets" : "the Output passes up"} whichever finishes last.`,
          );
        }
      }
    }
  }
  return warnings;
};

export const nodeWarnings = (flow: Flow, lookup: LibraryLookup): Record<string, string[]> => {
  const fromProducers = producerWarnings(flow, lookup);
  return Object.fromEntries(
    flow.nodes.flatMap((node) => {
      const warnings = fromProducers.get(node.id) ?? [];
      return warnings.length === 0 ? [] : [[node.id, warnings]];
    }),
  );
};
