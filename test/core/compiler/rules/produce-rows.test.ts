import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/produce-rows.js";
import { validate } from "../../../../src/core/compiler/validate.js";
import { parseFlow, type Flow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { agent, onMainFlow } from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const variables: Variable[] = [
  { name: "approved", type: "true/false", options: [], mode: "mandatory" },
  { name: "docs", type: "true/false", options: [], mode: "mandatory" },
  { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
  { name: "summary", type: "text", options: [], mode: "mandatory" },
];

const declaring = (blueprint: Flow): Flow =>
  ({ ...blueprint, settings: { ...blueprint.settings, variables } }) as Flow;

const check = (...produces: Record<string, unknown>[]) =>
  rule.check(
    declaring(
      onMainFlow([{ ...agent("review", { settings: { produces } }), label: "Reviewer" }], []),
    ),
  );

const onTheAgent = (errors: ReturnType<typeof check>) =>
  errors.map(({ rule: id, node, field }) => ({ rule: id, node, field }));

const reported = [{ rule: "produce-rows", node: "review", field: "produces" }];

describe("produce-rows", () => {
  it.each([
    ["true if", { variable: "approved", trueIf: "", falseIf: "tests fail" }],
    ["false if", { variable: "approved", trueIf: "tests pass", falseIf: "" }],
    ["true if", { variable: "approved", falseIf: "tests fail" }],
    ["false if", { variable: "approved", trueIf: "tests pass" }],
  ])("reports a true/false row with no %s on the Agent's produces", (field, row) => {
    const errors = check(row);

    expect(onTheAgent(errors)).toEqual(reported);
    expect(errors[0]?.message).toContain('"approved"');
    expect(errors[0]?.message.toLowerCase()).toContain(field);
    expect(errors[0]?.message).toContain("Reviewer");
  });

  it.each([{ variable: "approved", trueIf: "", falseIf: "" }, { variable: "approved" }])(
    "reports a true/false row missing both conditions once: %o",
    (row) => {
      expect(check(row)).toHaveLength(1);
    },
  );

  it("never words a true/false problem as yes or no", () => {
    const [error] = check({ variable: "approved", trueIf: "", falseIf: "" });

    expect(error?.message).not.toMatch(/\b(yes|no)\b/i);
  });

  it.each([
    ["feature", { variable: "kind", ifs: { bug: "it crashes" } }],
    ["feature", { variable: "kind", ifs: { bug: "it crashes", feature: " " } }],
    ["bug", { variable: "kind", ifs: { feature: "it asks for more" } }],
  ])("reports an enum row with no if for the option %s", (option, row) => {
    const errors = check(row);

    expect(onTheAgent(errors)).toEqual(reported);
    expect(errors[0]?.message).toContain('"kind"');
    expect(errors[0]?.message).toContain(option);
  });

  it("reports an enum row with no ifs at all once", () => {
    expect(onTheAgent(check({ variable: "kind" }))).toEqual(reported);
  });

  it.each([{ variable: "summary", write: "" }, { variable: "summary" }])(
    "reports a text row with nothing on what to write: %o",
    (row) => {
      const errors = check(row);

      expect(onTheAgent(errors)).toEqual(reported);
      expect(errors[0]?.message).toContain('"summary"');
    },
  );

  it.each([
    { variable: "approved", trueIf: "tests pass", falseIf: "tests fail" },
    { variable: "kind", ifs: { bug: "it crashes", feature: "it asks for more" } },
    { variable: "summary", write: "one line on the fix" },
  ])("accepts a row with every field its type needs: %o", (row) => {
    expect(check(row)).toEqual([]);
  });

  it("reports a row with no variable picked yet", () => {
    expect(onTheAgent(check({ variable: "" }))).toEqual(reported);
  });

  it("reports each incomplete row of one Agent", () => {
    expect(
      check(
        { variable: "approved", trueIf: "", falseIf: "tests fail" },
        { variable: "docs", trueIf: "docs changed", falseIf: "docs did not change" },
        { variable: "kind", ifs: { bug: "it crashes" } },
        { variable: "summary", write: "" },
        { variable: "" },
      ),
    ).toHaveLength(4);
  });

  it("takes a library output's type and options from the library's declaration", () => {
    const kind: Variable = {
      name: "kind",
      type: "enum",
      options: ["bug", "feature"],
      mode: "mandatory",
      role: "internal",
    };
    const blueprint = onMainFlow(
      [
        reviewUse("use", { kind: "review-kind" }),
        agent("review", {
          settings: { produces: [{ variable: "review-kind", ifs: { bug: "it crashes" } }] },
        }),
      ],
      [],
    );
    const host = { ...blueprint, settings: { ...blueprint.settings, variables: [] } } as Flow;
    const errors = rule.check(host, { libraries: libraryGiving([kind]) });

    expect(onTheAgent(errors)).toEqual(reported);
    expect(errors[0]?.message).toContain('"review-kind"');
    expect(errors[0]?.message).toContain("feature");
  });

  it("accepts an Agent with no produce rows", () => {
    expect(rule.check(declaring(onMainFlow([agent("plan")], [])))).toEqual([]);
  });

  it("is the only problem in its broken fixture", () => {
    const fixture = parseFlow(
      JSON.parse(
        readFileSync(
          new URL("../../../fixtures/broken/produce-rows.json", import.meta.url),
          "utf8",
        ),
      ),
    );

    expect(validate(fixture).map(({ rule: id, node }) => ({ rule: id, node }))).toEqual([
      { rule: "produce-rows", node: "review" },
    ]);
  });
});
