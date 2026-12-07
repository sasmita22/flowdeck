import type { BlueprintKind, LibraryLookup } from "../../src/core/flow/libraries.js";
import type { Variable } from "../../src/core/flow/variables.js";

const approved: Variable = {
  name: "approved",
  type: "true/false",
  options: [],
  mode: "mandatory",
  role: "input",
};

const knownLibraries: Record<string, { name: string; uses: string[]; inputs: Variable[] }> = {
  "known-library": { name: "Known", uses: [], inputs: [] },
  "loop-a": { name: "Loop A", uses: ["loop-b"], inputs: [] },
  "loop-b": { name: "Loop B", uses: ["loop-a"], inputs: [] },
  "sending-library": { name: "Sending", uses: [], inputs: [approved] },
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
        inputs: library.inputs,
        outputs: [],
      };
};

export const libraryOf =
  (kinds: Record<string, BlueprintKind>): LibraryLookup =>
  (flowId) => {
    const kind = kinds[flowId];
    return kind === undefined
      ? undefined
      : { name: flowId, kind, sessions: [], uses: [], inputs: [], outputs: [] };
  };

export const libraryGiving =
  (outputs: Variable[]): LibraryLookup =>
  (flowId) =>
    flowId === "review"
      ? { name: "Review", kind: "node-library", sessions: [], uses: [], inputs: [], outputs }
      : undefined;

export const reviewUse = (id: string, outputs: Record<string, string>) => ({
  id,
  type: "library",
  label: "Review",
  position: { x: 0, y: 0 },
  settings: { libraryId: "review", label: id, overrides: {}, outputs },
});
