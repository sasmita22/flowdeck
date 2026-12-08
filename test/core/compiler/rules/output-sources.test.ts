import { describe, expect, it } from "vitest";
import { validate } from "../../../../src/core/compiler/validate.js";
import type { Flow } from "../../../../src/core/flow/schema.js";
import type { BlueprintOutput, Variable } from "../../../../src/core/flow/variables.js";
import { agent, onMainFlow } from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const kind: Variable = {
  name: "kind",
  type: "enum",
  options: ["bug", "feature"],
  mode: "mandatory",
  role: "internal",
};

const note: Variable = { name: "note", type: "text", options: [], mode: "mandatory" };
const topic: Variable = { ...note, name: "topic", role: "input" };

const library = (outputs?: BlueprintOutput[]): Flow => {
  const blueprint = onMainFlow(
    [
      agent("write", { settings: { produces: [{ variable: "note", write: "a note" }] } }),
      reviewUse("review", { kind: "review-kind" }),
    ],
    [],
  );
  return {
    ...blueprint,
    settings: {
      ...blueprint.settings,
      variables: [note, topic],
      ...(outputs === undefined ? {} : { outputs }),
    },
  } as Flow;
};

const problems = (outputs?: BlueprintOutput[]) =>
  validate(library(outputs), libraryGiving([kind]))
    .filter(({ rule }) => rule === "output-sources")
    .map(({ field, message }) => ({ field, message }));

const fields = (outputs?: BlueprintOutput[]) => problems(outputs).map(({ field }) => field);

describe("output-sources", () => {
  it("accepts a source an Agent produces and a source a Library node maps", () => {
    expect(
      problems([
        { name: "note", source: "note" },
        { name: "kind", source: "review-kind" },
      ]),
    ).toEqual([]);
  });

  it("accepts a blueprint with no Outputs", () => {
    expect(problems()).toEqual([]);
  });

  it("reports an Output with no source on its source field", () => {
    const found = problems([{ name: "verdict", source: "" }]);

    expect(found.map(({ field }) => field)).toEqual(["outputs.0.source"]);
    expect(found[0]?.message).toContain("has no source");
    expect(found[0]?.message).toContain('"verdict"');
  });

  it.each([
    ["an Input nothing produces", "topic"],
    ["a name that no longer exists", "gone"],
  ])("reports a source that is %s", (_, source) => {
    const found = problems([
      { name: "note", source: "note" },
      { name: "verdict", source },
    ]);

    expect(found.map(({ field }) => field)).toEqual(["outputs.1.source"]);
    expect(found[0]?.message).toContain(`"${source}"`);
  });

  it("reports the second of two Outputs with one source", () => {
    expect(
      fields([
        { name: "note", source: "note" },
        { name: "summary", source: "note" },
      ]),
    ).toEqual(["outputs.1.source"]);
  });

  it.each([
    ["an empty name", ""],
    ["an invalid name", "two words"],
  ])("reports %s on its name field", (_, name) => {
    expect(fields([{ name, source: "note" }])).toEqual(["outputs.0.name"]);
  });

  it("reports the second of two Outputs with one name", () => {
    expect(
      fields([
        { name: "result", source: "note" },
        { name: "result", source: "review-kind" },
      ]),
    ).toEqual(["outputs.1.name"]);
  });
});
