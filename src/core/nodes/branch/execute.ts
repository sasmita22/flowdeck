import type { Node } from "../../flow/schema.js";
import { producedRows } from "../agent/execute.js";

export const producersOf = (
  nodes: readonly { id: string; settings: Node["settings"] }[],
  name: string,
): ReadonlySet<string> =>
  new Set(
    nodes
      .filter((node) => producedRows(node.settings).some((row) => row.variable === name))
      .map((node) => node.id),
  );
