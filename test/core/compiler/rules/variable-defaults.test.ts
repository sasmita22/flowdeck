import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/variable-defaults.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable, VariableType } from "../../../../src/core/flow/variables.js";
import { agent, onMainFlow } from "../../../fixtures/flow-builders.js";

const optional = (name: string, type: VariableType, fallback?: string): Variable => ({
  name,
  type,
  options: type === "enum" ? ["bug", "feature"] : [],
  mode: "optional",
  ...(fallback === undefined ? {} : { default: fallback }),
});

const ticket: Variable = { name: "ticket", type: "text", options: [], mode: "mandatory" };

const check = (...variables: Variable[]) => {
  const blueprint = onMainFlow([agent("plan")], []);
  return rule.check({ ...blueprint, settings: { ...blueprint.settings, variables } } as Flow);
};

const placed = (errors: ReturnType<typeof check>) =>
  errors.map(({ rule: id, node, container, field }) => ({ rule: id, node, container, field }));

const onDefault = (index: number) => ({
  rule: "variable-defaults",
  node: undefined,
  container: undefined,
  field: `variables.${index}.default`,
});

describe("variable-defaults", () => {
  it.each<[VariableType, string]>([
    ["text", "main"],
    ["true/false", "true"],
    ["true/false", "false"],
    ["enum", "feature"],
  ])("accepts an Optional %s variable defaulting to %j", (type, fallback) => {
    expect(check(optional("x", type, fallback))).toEqual([]);
  });

  it("accepts a Mandatory variable with no default", () => {
    expect(check(ticket)).toEqual([]);
  });

  it.each<[VariableType, string | undefined]>([
    ["text", undefined],
    ["text", ""],
    ["true/false", undefined],
    ["enum", ""],
  ])("reports an Optional %s variable with default %j as missing its default", (type, fallback) => {
    const errors = check(ticket, optional("x", type, fallback));

    expect(placed(errors)).toEqual([onDefault(1)]);
    expect(errors[0]?.message).toContain('"x"');
  });

  it.each(["yes", "no", "True", "1"])(
    "reports a true/false default of %j, saying it is true or false",
    (fallback) => {
      const errors = check(optional("ship", "true/false", fallback));

      expect(placed(errors)).toEqual([onDefault(0)]);
      expect(errors[0]?.message).toContain('"ship"');
      expect(errors[0]?.message).toMatch(/true.*false/);
    },
  );

  it("reports an enum default that is not one of its options, naming the default", () => {
    const errors = check(optional("kind", "enum", "chore"));

    expect(placed(errors)).toEqual([onDefault(0)]);
    expect(errors[0]?.message).toContain('"chore"');
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/variable-defaults.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(validate(fixture).map(({ rule: id, field }) => ({ rule: id, field }))).toEqual([
      { rule: "variable-defaults", field: "variables.0.default" },
    ]);
  });
});
