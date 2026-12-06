import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/variable-names.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { agent, onMainFlow } from "../../../fixtures/flow-builders.js";

const text = (name: string): Variable => ({ name, type: "text", options: [], mode: "mandatory" });

const declaring = (variables: Variable[], nodes: unknown[] = [agent("plan")]): Flow => {
  const blueprint = onMainFlow(nodes, []);
  return { ...blueprint, settings: { ...blueprint.settings, variables } } as Flow;
};

const check = (...variables: Variable[]) => rule.check(declaring(variables));

const placed = (errors: ReturnType<typeof check>) =>
  errors.map(({ rule: id, node, container, field }) => ({ rule: id, node, container, field }));

const onName = (index: number) => ({
  rule: "variable-names",
  node: undefined,
  container: undefined,
  field: `variables.${index}.name`,
});

describe("variable-names", () => {
  it("accepts declared names made of letters, digits, dashes and underscores, dotted", () => {
    expect(check(text("ticket"), text("step_2"), text("proceed-e2e"), text("lib.ticket"))).toEqual(
      [],
    );
  });

  it.each(["a b", "-x", "a..b", ""])(
    "reports the declared name %j on its name field, naming it",
    (name) => {
      const errors = check(text("ticket"), text(name));

      expect(placed(errors)).toEqual([onName(1)]);
      expect(errors[0]?.message).toContain(`"${name}"`);
    },
  );

  it("says a name may join parts with dots, in the rule and in each report", () => {
    const errors = check(text("a..b"));

    expect(rule.message).toMatch(/\bdots?\b/);
    expect(errors[0]?.message).toMatch(/\bdots?\b/);
  });

  it("reports a name declared twice on the repeat, naming it", () => {
    const errors = check(text("ticket"), text("scope"), {
      name: "ticket",
      type: "true/false",
      options: [],
      mode: "mandatory",
    });

    expect(placed(errors)).toEqual([onName(2)]);
    expect(errors[0]?.message).toContain('"ticket"');
  });

  it("reports each repeat of a name declared three times", () => {
    expect(placed(check(text("ticket"), text("ticket"), text("ticket")))).toEqual([
      onName(1),
      onName(2),
    ]);
  });

  it("leaves a bad name used but not declared to variable-declared", () => {
    expect(
      rule.check(declaring([], [agent("plan", { settings: { instructions: "Plan {{a b}}." } })])),
    ).toEqual([]);
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/variable-names.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(
      validate(fixture).map(({ rule: id, node, field }) => ({ rule: id, node, field })),
    ).toEqual([{ rule: "variable-names", node: undefined, field: "variables.0.name" }]);
  });
});
