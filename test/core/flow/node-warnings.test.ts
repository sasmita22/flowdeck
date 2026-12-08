import { describe, expect, it } from "vitest";
import { validate } from "../../../src/core/compiler/validate.js";
import { nodeWarnings } from "../../../src/core/flow/node-warnings.js";
import { unknownLibraries } from "../../../src/core/flow/libraries.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import {
  agent,
  branch,
  fork,
  gate,
  join,
  loop,
  onWorkspaceMainFlow,
  output,
  thenWire,
  trigger,
  workspaceFlow,
} from "../../fixtures/flow-builders.js";
import { knownLibrary, libraryGiving, reviewUse } from "../../fixtures/known-library.js";

const alone = (node: { id: string }): Flow => onWorkspaceMainFlow([node], []);

const warningsOf = (flow: Flow, id: string): string[] =>
  nodeWarnings(flow, unknownLibraries)[id] ?? [];

const verdict = libraryGiving([
  { name: "verdict", type: "true/false", options: [], mode: "mandatory", role: "internal" },
]);

const libraryWarningsOf = (flow: Flow, id: string): string[] =>
  nodeWarnings(flow, verdict)[id] ?? [];

const mapping = (id: string, label: string) => ({
  ...reviewUse(id, { verdict: "approved" }),
  label,
});

const producing = (id: string, label: string) => ({
  ...agent(id, {
    settings: { produces: [{ variable: "approved", trueIf: "it holds", falseIf: "it does not" }] },
  }),
  label,
});

describe("nodeWarnings", () => {
  it("gives an Always Gate no warning", () => {
    expect(warningsOf(alone(gate("g")), "g")).toEqual([]);
  });

  it("gives a Conditional Gate no warning", () => {
    expect(
      warningsOf(alone(gate("g", { settings: { stopWhen: "conditional", condition: "x" } })), "g"),
    ).toEqual([]);
  });

  it.each([
    ["an Agent", agent("a")],
    ["a Loop", loop("l")],
    ["a Branch", branch("b", "mode")],
    ["a Fork", fork("f")],
    ["a Join", join("j")],
  ])("gives %s no warning", (_name, node) => {
    expect(warningsOf(alone(node), node.id)).toEqual([]);
  });

  it.each([
    ["a Start", trigger("t")],
    ["a Stop", output("o")],
  ])("gives %s no warning", (_name, node) => {
    expect(warningsOf(workspaceFlow([node], []), node.id)).toEqual([]);
  });

  describe("two Agents producing one variable", () => {
    const inSequence = () =>
      onWorkspaceMainFlow(
        [
          producing("review", "Reviewer"),
          producing("recheck", "Rechecker"),
          branch("decide", "approved"),
        ],
        [thenWire("review", "recheck"), thenWire("recheck", "decide")],
      );

    it("warns the earlier of two in a row before the Branch, naming the later one", () => {
      const warnings = warningsOf(inSequence(), "review");

      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Rechecker");
      expect(warnings[0]).toContain('"approved"');
    });

    it("gives the later one no warning", () => {
      expect(warningsOf(inSequence(), "recheck")).toEqual([]);
    });

    it("still lets the blueprint build", () => {
      expect(validate(inSequence()).filter(({ node }) => node === "review")).toEqual([]);
    });

    it("warns each of two side by side in a parallel section before the Branch", () => {
      const flow = onWorkspaceMainFlow(
        [
          fork("split"),
          producing("review", "Reviewer"),
          producing("recheck", "Rechecker"),
          join("meet"),
          branch("decide", "approved"),
        ],
        [
          thenWire("split", "review"),
          thenWire("split", "recheck"),
          thenWire("review", "meet"),
          thenWire("recheck", "meet"),
          thenWire("meet", "decide"),
        ],
      );

      expect(warningsOf(flow, "review")).toEqual([expect.stringContaining("Rechecker")]);
      expect(warningsOf(flow, "recheck")).toEqual([expect.stringContaining("Reviewer")]);
    });

    const parallel = (after: { id: string }[]) =>
      onWorkspaceMainFlow(
        [
          fork("split"),
          producing("review", "Reviewer"),
          producing("recheck", "Rechecker"),
          join("meet"),
          ...after,
        ],
        [
          thenWire("split", "review"),
          thenWire("split", "recheck"),
          thenWire("review", "meet"),
          thenWire("recheck", "meet"),
          ...after.map(({ id }) => thenWire("meet", id)),
        ],
      );

    it("tells each of two side by side that what reads it after the Join gets the last to finish", () => {
      expect(warningsOf(parallel([branch("decide", "approved")]), "review")).toEqual([
        'Reviewer and Rechecker both set "approved" side by side; what reads it gets whichever finishes last.',
      ]);
    });

    it("tells each of two side by side that the Output passes up the last to finish when only an Output reads it", () => {
      const sideBySide = parallel([]);
      const flow: Flow = {
        ...sideBySide,
        settings: { ...sideBySide.settings, outputs: [{ name: "result", source: "approved" }] },
      };

      expect(warningsOf(flow, "review")).toEqual([
        'Reviewer and Rechecker both set "approved" side by side; the Output passes up whichever finishes last.',
      ]);
    });

    it("warns the earlier of two in a row before a Library node whose input is bound to the variable", () => {
      const flow = onWorkspaceMainFlow(
        [
          producing("review", "Reviewer"),
          producing("recheck", "Rechecker"),
          {
            id: "send",
            type: "library",
            label: "Sender",
            position: { x: 0, y: 0 },
            settings: {
              libraryId: "sending-library",
              label: "send",
              overrides: {},
              inputs: { approved: { kind: "variable", name: "approved" } },
              outputs: {},
            },
          },
        ],
        [thenWire("review", "recheck"), thenWire("recheck", "send")],
      );

      expect(nodeWarnings(flow, knownLibrary)["review"]).toEqual([
        'Reviewer sets "approved", but Rechecker sets it again later, so what reads it gets Rechecker\'s value.',
      ]);
    });
  });

  describe("a Library node mapping an output onto a variable another node produces", () => {
    const sideBySide = (first: { id: string }, second: { id: string }, read = true) =>
      onWorkspaceMainFlow(
        [
          fork("split"),
          first,
          second,
          join("meet"),
          ...(read ? [branch("decide", "approved")] : []),
        ],
        [
          thenWire("split", first.id),
          thenWire("split", second.id),
          thenWire(first.id, "meet"),
          thenWire(second.id, "meet"),
          ...(read ? [thenWire("meet", "decide")] : []),
        ],
      );

    it("warns an Agent and a Library node side by side before the Branch, each naming the other", () => {
      const flow = sideBySide(producing("review", "Reviewer"), mapping("lib", "Checker"));

      expect(libraryWarningsOf(flow, "review")).toEqual([expect.stringContaining("Checker")]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([expect.stringContaining("Reviewer")]);
    });

    it("warns two Library nodes side by side before the Branch", () => {
      const flow = sideBySide(mapping("one", "First"), mapping("two", "Second"));

      expect(libraryWarningsOf(flow, "one")).toEqual([expect.stringContaining("Second")]);
      expect(libraryWarningsOf(flow, "two")).toEqual([expect.stringContaining("First")]);
    });

    it("warns an Agent the Library node after it overrides before the Branch", () => {
      const flow = onWorkspaceMainFlow(
        [producing("review", "Reviewer"), mapping("lib", "Checker"), branch("decide", "approved")],
        [thenWire("review", "lib"), thenWire("lib", "decide")],
      );

      expect(libraryWarningsOf(flow, "review")).toEqual([expect.stringContaining("Checker")]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([]);
    });

    it("warns no one when nothing reads the variable later", () => {
      const flow = sideBySide(producing("review", "Reviewer"), mapping("lib", "Checker"), false);

      expect(libraryWarningsOf(flow, "review")).toEqual([]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([]);
    });

    it("warns an Agent the Library node after it overrides before an Agent reading the variable", () => {
      const flow = onWorkspaceMainFlow(
        [
          producing("review", "Reviewer"),
          mapping("lib", "Checker"),
          agent("merge", { settings: { instructions: "Merge only when {{approved}} is true." } }),
        ],
        [thenWire("review", "lib"), thenWire("lib", "merge")],
      );

      expect(libraryWarningsOf(flow, "review")).toEqual([
        'Reviewer sets "approved", but Checker sets it again later, so what reads it gets Checker\'s value.',
      ]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([]);
    });

    it("warns an Agent the Library node after it overrides when the variable is an Output's source", () => {
      const sequence = onWorkspaceMainFlow(
        [producing("review", "Reviewer"), mapping("lib", "Checker")],
        [thenWire("review", "lib")],
      );
      const flow: Flow = {
        ...sequence,
        settings: { ...sequence.settings, outputs: [{ name: "result", source: "approved" }] },
      };

      expect(libraryWarningsOf(flow, "review")).toEqual([
        'Reviewer sets "approved", but Checker sets it again later, so the Output passes up Checker\'s value.',
      ]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([]);
    });

    it("warns no one when two in a row have no reader of any kind", () => {
      const flow = onWorkspaceMainFlow(
        [producing("review", "Reviewer"), mapping("lib", "Checker")],
        [thenWire("review", "lib")],
      );

      expect(libraryWarningsOf(flow, "review")).toEqual([]);
      expect(libraryWarningsOf(flow, "lib")).toEqual([]);
    });
  });

  it("gives a lone producer no warning", () => {
    const flow = onWorkspaceMainFlow(
      [producing("review", "Reviewer"), branch("decide", "approved")],
      [thenWire("review", "decide")],
    );

    expect(warningsOf(flow, "review")).toEqual([]);
  });
});
