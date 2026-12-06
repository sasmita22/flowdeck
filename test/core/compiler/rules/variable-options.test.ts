import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/variable-options.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { agent, onMainFlow } from "../../../fixtures/flow-builders.js";

const ticket: Variable = { name: "ticket", type: "text", options: [], mode: "mandatory" };

const enumOf = (name: string, options: string[]): Variable => ({
  name,
  type: "enum",
  options,
  mode: "mandatory",
});

const check = (...variables: Variable[]) => {
  const blueprint = onMainFlow([agent("plan")], []);
  return rule.check({ ...blueprint, settings: { ...blueprint.settings, variables } } as Flow);
};

const placed = (errors: ReturnType<typeof check>) =>
  errors.map(({ rule: id, node, container, field }) => ({ rule: id, node, container, field }));

const onOptions = (index: number) => ({
  rule: "variable-options",
  node: undefined,
  container: undefined,
  field: `variables.${index}.options`,
});

describe("variable-options", () => {
  it("accepts an enum with distinct options and variables of other types with none", () => {
    expect(
      check(ticket, enumOf("kind", ["bug", "feature"]), {
        name: "ship",
        type: "true/false",
        options: [],
        mode: "mandatory",
      }),
    ).toEqual([]);
  });

  it("accepts an enum with a single option", () => {
    expect(check(enumOf("kind", ["bug"]))).toEqual([]);
  });

  it("reports an enum with no options on its options field, naming it", () => {
    const errors = check(ticket, enumOf("kind", []));

    expect(placed(errors)).toEqual([onOptions(1)]);
    expect(errors[0]?.message).toContain('"kind"');
  });

  it("reports an enum that repeats an option, naming the option", () => {
    const errors = check(enumOf("kind", ["bug", "feature", "bug"]));

    expect(placed(errors)).toEqual([onOptions(0)]);
    expect(errors[0]?.message).toContain('"bug"');
  });

  it.each(["else", "in"])("reports an enum option named %s, which is a reserved exit", (option) => {
    const errors = check(enumOf("kind", ["bug", option]));

    expect(placed(errors)).toEqual([onOptions(0)]);
    expect(errors[0]?.message).toContain(`"${option}"`);
  });

  it("reports an empty option on its options field", () => {
    const errors = check(enumOf("kind", ["bug", ""]));

    expect(placed(errors)).toEqual([onOptions(0)]);
    expect(errors[0]?.message).toContain("empty option");
  });

  it("reports an option that is not a safe name, naming the option", () => {
    const errors = check(enumOf("kind", ["bug", "bug,fix"]));

    expect(placed(errors)).toEqual([onOptions(0)]);
    expect(errors[0]?.message).toContain('"bug,fix"');
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/variable-options.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(validate(fixture).map(({ rule: id, field }) => ({ rule: id, field }))).toEqual([
      { rule: "variable-options", field: "variables.0.options" },
    ]);
  });
});
