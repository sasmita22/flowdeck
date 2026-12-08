import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/variable-declared.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { agent, branch, onMainFlow } from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const isSimple: Variable = { name: "isSimple", type: "true/false", options: [], mode: "mandatory" };
const ticket: Variable = { name: "ticket", type: "text", options: [], mode: "mandatory" };

const declaring = (variables: Variable[], blueprint: Flow): Flow =>
  ({ ...blueprint, settings: { ...blueprint.settings, variables } }) as Flow;

const check = (variables: Variable[], nodes: unknown[]) =>
  rule.check(declaring(variables, onMainFlow(nodes, [])));

const instructed = (id: string, instructions: string) => agent(id, { settings: { instructions } });

const producing = (id: string, variable: string) =>
  agent(id, { settings: { produces: [{ variable, trueIf: "it is", falseIf: "it is not" }] } });

const placed = (errors: ReturnType<typeof check>) =>
  errors.map(({ rule: id, node, field, message }) => ({ rule: id, node, field, message }));

describe("variable-declared", () => {
  it("reports an undeclared {{name}} on the Agent's instructions field", () => {
    expect(placed(check([], [instructed("plan", "Plan it if {{isSimple}}.")]))).toEqual([
      {
        rule: "variable-declared",
        node: "plan",
        field: "instructions",
        message: "{{isSimple}}: variable does not exist",
      },
    ]);
  });

  it("reports each undeclared name in the instructions once", () => {
    const errors = check(
      [ticket],
      [instructed("plan", "Plan {{ticket}} if {{isSimple}}, {{isSimple}} and {{scope}}.")],
    );

    expect(errors.map(({ message }) => message).sort()).toEqual([
      "{{isSimple}}: variable does not exist",
      "{{scope}}: variable does not exist",
    ]);
  });

  it("reports a Branch on an undeclared variable on its variable field", () => {
    expect(placed(check([], [branch("decide", "isSimple")]))).toEqual([
      {
        rule: "variable-declared",
        node: "decide",
        field: "variable",
        message: "{{isSimple}}: variable does not exist",
      },
    ]);
  });

  it("reports a produce row naming an undeclared variable on the Agent's produces field", () => {
    expect(placed(check([], [producing("review", "isSimple")]))).toEqual([
      {
        rule: "variable-declared",
        node: "review",
        field: "produces",
        message: "{{isSimple}}: variable does not exist",
      },
    ]);
  });

  it("clears every report once the name is declared", () => {
    expect(
      check(
        [isSimple, ticket],
        [
          instructed("plan", "Plan {{ticket}} if {{isSimple}}."),
          branch("decide", "isSimple"),
          producing("review", "isSimple"),
        ],
      ),
    ).toEqual([]);
  });

  it("leaves a Branch or produce row with no variable picked to the other rules", () => {
    expect(check([], [branch("decide", ""), producing("review", "")])).toEqual([]);
  });

  it("knows a library output by its Name here, not by the library's own name", () => {
    const verdict: Variable = {
      name: "verdict",
      type: "true/false",
      options: [],
      mode: "mandatory",
      role: "internal",
    };
    const host = declaring(
      [],
      onMainFlow(
        [
          reviewUse("use", { verdict: "review-verdict" }),
          instructed("plan", "Plan if {{review-verdict}}, not {{verdict}}."),
        ],
        [],
      ),
    );

    expect(placed(rule.check(host, { libraries: libraryGiving([verdict]) }))).toEqual([
      {
        rule: "variable-declared",
        node: "plan",
        field: "instructions",
        message: "{{verdict}}: variable does not exist",
      },
    ]);
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/variable-declared.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(
      validate(fixture).map(({ rule: id, node, field }) => ({ rule: id, node, field })),
    ).toEqual([{ rule: "variable-declared", node: "plan", field: "instructions" }]);
  });
});
