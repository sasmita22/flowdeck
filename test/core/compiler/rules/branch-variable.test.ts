import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/branch-variable.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable, VariableType } from "../../../../src/core/flow/variables.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  loop,
  output,
  thenWire,
  trigger,
  wire,
} from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const check = (nodes: unknown[], wires: unknown[] = []) => rule.check(flow(nodes, wires));

const declared = (type: VariableType): Variable => ({
  name: "go",
  type,
  options: type === "enum" ? ["bug", "feature"] : [],
  mode: "mandatory",
});

const checkDeclaring = (variables: Variable[], nodes: unknown[]) => {
  const blueprint = flow(nodes, []);
  return rule.check({ ...blueprint, settings: { ...blueprint.settings, variables } } as Flow);
};

describe("branch-variable", () => {
  it("reports a branch with no variable picked", () => {
    const errors = check([trigger("start"), branch("ife2e", "")]);

    expect(errors.map(({ rule, node }) => ({ rule, node }))).toEqual([
      { rule: "branch-variable", node: "ife2e" },
    ]);
  });

  it("asks for a true/false or enum variable when none is picked, never a yes/no", () => {
    const [error] = check([trigger("start"), branch("ife2e", "")]);

    expect(error?.message).toContain("true/false");
    expect(error?.message).not.toMatch(/\byes\b|\bno\b/i);
  });

  it("reports a branch on a text variable on its variable field, naming it", () => {
    const errors = checkDeclaring([declared("text")], [trigger("start"), branch("ife2e", "go")]);

    expect(errors.map(({ rule, node, field }) => ({ rule, node, field }))).toEqual([
      { rule: "branch-variable", node: "ife2e", field: "variable" },
    ]);
    expect(errors[0]?.message).toContain('"go"');
    expect(errors[0]?.message).toContain("true/false");
    expect(errors[0]?.message).not.toMatch(/\byes\b|\bno\b/i);
  });

  it.each<VariableType>(["true/false", "enum"])("accepts a branch on a %s variable", (type) => {
    expect(checkDeclaring([declared(type)], [trigger("start"), branch("ife2e", "go")])).toEqual([]);
  });

  it.each<[VariableType, string[]]>([
    ["true/false", []],
    ["text", ["ife2e"]],
  ])("treats a library's %s output as a variable of that type", (type, reported) => {
    const output: Variable = { ...declared(type), name: "verdict", role: "internal" };
    const host = flow(
      [
        trigger("start"),
        reviewUse("use", { verdict: "review-verdict" }),
        branch("ife2e", "review-verdict"),
      ],
      [],
      { ...flowSettings, variables: [] },
    );

    expect(
      rule.check(host, { libraries: libraryGiving([output]) }).map(({ node }) => node),
    ).toEqual(reported);
  });

  it("leaves a branch on an undeclared variable to variable-declared", () => {
    expect(checkDeclaring([], [trigger("start"), branch("ife2e", "go")])).toEqual([]);
  });

  it("accepts a branch with a variable name, with nothing declared", () => {
    expect(check([trigger("start"), branch("ife2e", "proceed-e2e")])).toEqual([]);
  });

  it("reports a branch inside a loop", () => {
    const errors = check([
      trigger("start"),
      loop("body"),
      branch("ife2e", "e2e", { parent: "body" }),
    ]);

    expect(errors.map(({ rule, node }) => ({ rule, node }))).toEqual([
      { rule: "branch-variable", node: "ife2e" },
    ]);
    expect(errors[0]?.message).toMatch(/cannot sit inside a loop body\./i);
  });

  it.each(["true", "false"])("accepts a branch wired only on %s", (port) => {
    expect(
      check(
        [trigger("start"), branch("ife2e", "e2e"), agent("next"), output("done")],
        [thenWire("start", "ife2e"), wire("ife2e", port, "next", "in"), thenWire("next", "done")],
      ),
    ).toEqual([]);
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/branch-variable.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(validate(fixture).map(({ rule, node, field }) => ({ rule, node, field }))).toEqual([
      { rule: "branch-variable", node: "ife2e", field: "variable" },
    ]);
  });
});
