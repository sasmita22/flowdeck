import type { BlueprintKind, LibraryLookup } from "../../src/core/flow/libraries.js";
import type { Variable } from "../../src/core/flow/variables.js";

const approved: Variable = { name: "approved", type: "true/false", options: [], mode: "mandatory" };

const knownLibraries: Record<string, { name: string; uses: string[]; sent: Variable[] }> = {
  "known-library": { name: "Known", uses: [], sent: [] },
  "loop-a": { name: "Loop A", uses: ["loop-b"], sent: [] },
  "loop-b": { name: "Loop B", uses: ["loop-a"], sent: [] },
  "sending-library": { name: "Sending", uses: [], sent: [approved] },
};

export const knownLibrary: LibraryLookup = (flowId) => {
  const library = knownLibraries[flowId];
  return library === undefined
    ? undefined
    : {
        name: library.name,
        kind: "node-library",
        sessions: [],
        uses: library.uses,
        sends: library.sent.map(({ name }) => name),
        sentVariables: library.sent,
      };
};

export const libraryOf =
  (kinds: Record<string, BlueprintKind>): LibraryLookup =>
  (flowId) => {
    const kind = kinds[flowId];
    return kind === undefined
      ? undefined
      : { name: flowId, kind, sessions: [], uses: [], sends: [] };
  };
