import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/ports.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  output,
  thenWire,
  trigger,
  wire,
} from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const errorsFor = (nodes: unknown[], wires: unknown[]) =>
  rule.check(flow(nodes, wires)).map(({ rule, wire, node }) => ({ rule, wire, node }));

const declared = {
  ...flowSettings,
  variables: [
    { name: "go", type: "true/false", options: [], mode: "mandatory" },
    { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
  ],
};

const branchMessages = (variable: string, ports: string[]) =>
  rule
    .check(
      flow(
        [branch("b", variable), agent("x")],
        ports.map((port) => wire("b", port, "x", "in")),
        declared,
      ),
    )
    .map(({ node, message }) => ({ node, message }));

describe("ports", () => {
  it("reports a wire into a trigger", () => {
    expect(errorsFor([trigger("T"), agent("P")], [thenWire("T", "P"), thenWire("P", "T")])).toEqual(
      [{ rule: "ports", wire: 1, node: "T" }],
    );
  });

  it("reports a wire out of an output", () => {
    expect(errorsFor([output("O"), agent("P")], [thenWire("O", "P")])).toEqual([
      { rule: "ports", wire: 0, node: "O" },
    ]);
  });

  it("reports a wire leaving from an input port at its source", () => {
    expect(errorsFor([agent("A"), agent("B")], [wire("A", "in", "B", "in")])).toEqual([
      { rule: "ports", wire: 0, node: "A" },
    ]);
  });

  it("reports a wire arriving at an output port at its target", () => {
    expect(errorsFor([agent("A"), agent("B")], [wire("A", "out", "B", "out")])).toEqual([
      { rule: "ports", wire: 0, node: "B" },
    ]);
  });

  it("leaves a wire to a missing node to the references rule", () => {
    expect(errorsFor([agent("A")], [thenWire("A", "ghost")])).toEqual([]);
  });

  it("accepts trigger to agent to output", () => {
    expect(
      errorsFor([trigger("T"), agent("P"), output("O")], [thenWire("T", "P"), thenWire("P", "O")]),
    ).toEqual([]);
  });

  it("accepts wires from a true/false Branch's true and false ports", () => {
    expect(branchMessages("go", ["true", "false"])).toEqual([]);
  });

  it("reports a wire from a true/false Branch's old yes port as a missing port", () => {
    expect(branchMessages("go", ["yes"])).toEqual([
      { node: "b", message: 'branch "b" has no output port "yes".' },
    ]);
  });

  it("accepts wires from every option of an enum Branch and from its else port", () => {
    expect(branchMessages("kind", ["bug", "feature", "else"])).toEqual([]);
  });

  it("reports a wire from an option the enum no longer has as a missing port", () => {
    expect(branchMessages("kind", ["chore"])).toEqual([
      { node: "b", message: 'branch "b" has no output port "chore".' },
    ]);
  });

  it("accepts wires from each option of a library's enum output read by a host Branch", () => {
    const verdict: Variable = {
      name: "verdict",
      type: "enum",
      options: ["pass", "fail"],
      mode: "mandatory",
      role: "internal",
    };
    const host = flow(
      [reviewUse("use", { verdict: "review-verdict" }), branch("b", "review-verdict"), agent("x")],
      ["pass", "fail", "else"].map((port) => wire("b", port, "x", "in")),
      { ...flowSettings, variables: [] },
    );

    expect(rule.check(host, { libraries: libraryGiving([verdict]) })).toEqual([]);
  });

  it("reports a wire from true on an enum Branch as a missing port", () => {
    expect(branchMessages("kind", ["true"])).toEqual([
      { node: "b", message: 'branch "b" has no output port "true".' },
    ]);
  });

  it("reports a wire to the old file ports as ports the Agent does not have", () => {
    const errors = rule.check(
      flow([agent("A"), agent("B")], [wire("A", "file-out", "B", "file-in")]),
    );

    expect(errors.map(({ node, message }) => ({ node, message }))).toEqual([
      { node: "A", message: 'agent "A" has no output port "file-out".' },
      { node: "B", message: 'agent "B" has no input port "file-in".' },
    ]);
  });

  it("reports an Event wire drawn between Then ports, on both ends, in plain words", () => {
    const eventOnThen = { ...thenWire("A", "B"), kind: "event" };
    const errors = rule.check(flow([agent("A"), agent("B")], [eventOnThen]));

    expect(errors.map(({ node, message }) => ({ node, message }))).toEqual([
      { node: "A", message: 'agent "A" port "out" takes Then wires, not Event wires.' },
      { node: "B", message: 'agent "B" port "in" takes Then wires, not Event wires.' },
    ]);
  });
});
