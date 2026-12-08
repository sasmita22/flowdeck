import { describe, expect, it } from "vitest";
import { nodeDefaults } from "../../../../src/app/renderer/canvas/store.js";
import * as nodeForm from "../../../../src/app/renderer/inspector/node-form.js";
import {
  applyNodeSetting,
  describeNodeFields,
} from "../../../../src/app/renderer/inspector/node-form.js";
import {
  describeFields,
  type FieldDescription,
} from "../../../../src/app/renderer/inspector/schema-form.js";
import { NodeType, type Flow, type Node } from "../../../../src/core/flow/schema.js";
import { registry } from "../../../../src/core/nodes/registry.js";
import {
  agentProducesAddTestId,
  agentProduceRowTestIds,
} from "../../../../src/app/renderer/test-ids.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  onMainFlow,
  thenWire,
} from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";
import { z } from "zod";

const summary = (field: FieldDescription) => [field.control, field.path.join("."), field.testId];

const nodeOf = (type: NodeType, settings?: Record<string, unknown>): Node =>
  ({
    id: `${type}-1`,
    type,
    label: nodeDefaults[type].label,
    position: { x: 0, y: 0 },
    settings: structuredClone(settings ?? nodeDefaults[type].settings),
  }) as Node;

const applied = (node: Node, path: string[], value: Parameters<typeof applyNodeSetting>[2]) => {
  const result = applyNodeSetting(node, path, value);
  if ("error" in result) throw new Error(`unexpected error: ${result.error}`);
  return result.node;
};

describe("describeNodeFields", () => {
  it.each<[NodeType, string[][]]>([
    [
      "agent",
      [
        ["multiline", "instructions", "node-setting-instructions"],
        ["select", "model", "node-setting-model"],
        ["rows", "produces", "node-setting-produces"],
      ],
    ],
    [
      "gate",
      [
        ["select", "stopWhen", "node-setting-stop-when"],
        ["multiline", "instruction", "node-setting-instruction"],
      ],
    ],
    [
      "loop",
      [
        ["multiline", "condition", "node-setting-condition"],
        ["number", "cap", "node-setting-cap"],
        ["select", "onCap", "node-setting-on-cap"],
      ],
    ],
    ["trigger", []],
    [
      "output",
      [
        ["text", "name", "node-setting-name"],
        ["text", "type", "node-setting-type"],
      ],
    ],
    ["fork", []],
    [
      "join",
      [
        ["select", "wait", "node-setting-wait"],
        ["select", "onBranchFail", "node-setting-on-branch-fail"],
      ],
    ],
    ["library", []],
    ["branch", [["select", "variable", "node-setting-variable"]]],
  ])("describes the %s settings", (type, expected) => {
    expect(describeNodeFields(type).map(summary)).toEqual(expected);
  });

  it("covers every node type", () => {
    for (const type of NodeType.options) expect(() => describeNodeFields(type)).not.toThrow();
  });

  it("gives every field a plain-word label, never its raw key", () => {
    for (const type of NodeType.options) {
      for (const field of describeNodeFields(type)) {
        const key = field.path.at(-1) ?? "";
        expect(field.label, `${type}.${key}`).toMatch(/^[A-Z]/);
        expect(field.label, `${type}.${key}`).not.toBe(key);
        expect(field.label, `${type}.${key}`).not.toMatch(/[a-z][A-Z]/);
      }
    }
  });

  it("refuses a field with no label", () => {
    const schema = z.object({ unlabelled: z.string() });

    expect(() =>
      describeFields(schema, { prefix: "node-setting", labels: {}, optionLabels: {} }),
    ).toThrow("No label for unlabelled");
  });

  it("names every choice in plain words", () => {
    const options = (type: NodeType) =>
      describeNodeFields(type).flatMap((field) =>
        field.control === "select" ? [field.optionLabels] : [],
      );

    expect(options("loop")).toEqual([{ ask: "Ask me", fail: "Fail the run" }]);
    expect(options("join")).toEqual([
      { all: "Every branch is done", first: "The first branch is done" },
      { wait: "Wait for me to decide", skip: "Go on without it", stop: "Stop the run" },
    ]);
  });

  it("picks an agent's model from Claude Code's models, or the session's", () => {
    const model = describeNodeFields("agent").find((field) => field.path[0] === "model");
    if (model?.control !== "select") throw new Error("expected a select");

    expect(model.options.slice(0, 4)).toEqual(["", "sonnet", "opus", "haiku"]);
    expect(model.optionLabels[""]).toBe("Same as the session");
  });

  it("hints at the agent's task in its empty instructions", () => {
    expect(
      describeNodeFields("agent").find((field) => field.path[0] === "instructions"),
    ).toMatchObject({ placeholder: "Describe the agent's task." });
  });

  it("shows an Agent's Instructions, Model and Variables, and no Role", () => {
    const fields = describeNodeFields("agent");

    expect(fields.map((field) => field.label)).toEqual([
      "Instructions",
      "Model",
      "Variables it produces",
    ]);
    expect(fields.map((field) => field.path.join("."))).not.toContain("role");
    expect(fields.map((field) => field.label)).not.toContain("Role");
  });

  it("lists no tools field for an Agent", () => {
    const paths = describeNodeFields("agent").map((field) => field.path.join("."));

    expect(paths).not.toContain("tools");
  });

  describe("a Branch's Variable name", () => {
    const declaring = (variables: unknown[]): Flow => {
      const blueprint = onMainFlow(
        [branch("first", "approved"), branch("second", "size")],
        [thenWire("first", "second")],
      );
      return { ...blueprint, settings: { ...blueprint.settings, variables } } as Flow;
    };
    const declared = declaring([
      { name: "approved", type: "true/false", options: [], mode: "mandatory" },
      { name: "ticket", type: "text", options: [], mode: "mandatory" },
      { name: "size", type: "enum", options: ["small", "large"], mode: "mandatory" },
      { name: "docs", type: "true/false", options: [], mode: "optional", default: "false" },
    ]);

    it("is the only field: a pick of the declared true/false and enum variables, never a text one", () => {
      const fields = describeNodeFields("branch", declared, { variable: "size" });

      expect(fields).toEqual([
        {
          control: "select",
          path: ["variable"],
          testId: "node-setting-variable",
          label: "Variable name",
          options: ["approved", "size", "docs"],
          optionLabels: { approved: "approved", size: "size", docs: "docs" },
          variants: {},
        },
      ]);
    });

    it("offers the variable this Branch already follows, and those another Branch follows", () => {
      const [variable] = describeNodeFields("branch", declared, { variable: "approved" });

      expect(variable).toMatchObject({ options: ["approved", "size", "docs"] });
    });

    it("offers nothing on a blueprint that declares only text variables", () => {
      const textOnly = declaring([
        { name: "approved", type: "text", options: [], mode: "mandatory" },
      ]);

      const [variable] = describeNodeFields("branch", textOnly, { variable: "approved" });

      expect(variable).toMatchObject({ options: [] });
    });
  });

  describe("an Agent's produce rows", () => {
    const blueprint = onMainFlow([agent("check")], []);
    const declared = {
      ...blueprint,
      settings: {
        ...blueprint.settings,
        variables: [
          { name: "approved", type: "true/false", options: [], mode: "mandatory" },
          { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
          { name: "summary", type: "text", options: [], mode: "optional", default: "none" },
        ],
      },
    } as Flow;
    const rows = {
      produces: [
        { variable: "approved", trueIf: "tests pass", falseIf: "tests fail" },
        { variable: "kind", ifs: { bug: "it crashes" } },
        { variable: "summary", write: "" },
        { variable: "" },
      ],
    };
    const producesField = (settings: Record<string, unknown>) => {
      const field = describeNodeFields("agent", declared, settings).find(
        ({ path }) => path[0] === "produces",
      );
      if (field?.control !== "rows") throw new Error("expected produce rows");
      return field;
    };

    it("shows one row per produced variable, its guidance fields following the variable's type", () => {
      const field = producesField(rows);

      expect(field.label).toBe("Variables it produces");
      expect(field.addLabel).toBe("+ Produce variable");
      expect(field.addTestId).toBe(agentProducesAddTestId);
      expect(field.rows.map(({ removeTestId }) => removeTestId)).toEqual(
        [0, 1, 2, 3].map(agentProduceRowTestIds.remove),
      );
      expect(field.rows.map(({ fields }) => fields.map(summary))).toEqual([
        [
          ["select", "produces.0.variable", agentProduceRowTestIds.variable(0)],
          ["text", "produces.0.trueIf", agentProduceRowTestIds.trueIf(0)],
          ["text", "produces.0.falseIf", agentProduceRowTestIds.falseIf(0)],
        ],
        [
          ["select", "produces.1.variable", agentProduceRowTestIds.variable(1)],
          ["text", "produces.1.ifs.bug", agentProduceRowTestIds.if(1, "bug")],
          ["text", "produces.1.ifs.feature", agentProduceRowTestIds.if(1, "feature")],
        ],
        [
          ["select", "produces.2.variable", agentProduceRowTestIds.variable(2)],
          ["text", "produces.2.write", agentProduceRowTestIds.write(2)],
        ],
        [["select", "produces.3.variable", agentProduceRowTestIds.variable(3)]],
      ]);
    });

    it("labels a true/false row's fields true if and false if", () => {
      const [first] = producesField(rows).rows;

      expect(first?.fields.map(({ label }) => label)).toEqual([
        "Variable name",
        "True if",
        "False if",
      ]);
    });

    it("names each option in an enum row's if labels", () => {
      const [, second] = producesField(rows).rows;

      expect(second?.fields[1]?.label).toContain("bug");
      expect(second?.fields[2]?.label).toContain("feature");
    });

    it("offers every declared variable in each row, of any type, in declaration order", () => {
      for (const row of producesField(rows).rows) {
        expect(row.fields[0]).toMatchObject({ options: ["approved", "kind", "summary"] });
      }
    });

    it("shows only the variable pick for a row naming an undeclared variable", () => {
      const [row] = producesField({ produces: [{ variable: "gone" }] }).rows;

      expect(row?.fields.map(summary)).toEqual([
        ["select", "produces.0.variable", agentProduceRowTestIds.variable(0)],
      ]);
    });

    it("shows no rows for an Agent that produces nothing, or was saved before rows existed", () => {
      expect(producesField({ produces: [] }).rows).toEqual([]);
      expect(producesField({}).rows).toEqual([]);
    });
  });

  describe("a Gate's Condition to stop", () => {
    it("offers Always and Conditional, labelled in plain words", () => {
      const [stopWhen] = describeNodeFields("gate");

      expect(stopWhen).toMatchObject({
        control: "select",
        path: ["stopWhen"],
        testId: "node-setting-stop-when",
        label: "Condition to stop",
        options: ["always", "conditional"],
        optionLabels: { always: "Always", conditional: "Conditional" },
      });
    });

    it("shows Condition to stop and Instruction for an Always Gate, with no condition, Shown or Skippable field", () => {
      const paths = describeNodeFields("gate", undefined, nodeDefaults.gate.settings).map((field) =>
        field.path.join("."),
      );

      expect(paths).toEqual(["stopWhen", "instruction"]);
      expect(paths).not.toContain("condition");
      expect(paths).not.toContain("shown");
      expect(paths).not.toContain("skippable");
    });

    it("shows the condition field between them for a Conditional Gate", () => {
      expect(
        describeNodeFields("gate", undefined, {
          stopWhen: "conditional",
          condition: "",
          instruction: "",
        }).map(summary),
      ).toEqual([
        ["select", "stopWhen", "node-setting-stop-when"],
        ["multiline", "condition", "node-setting-condition"],
        ["multiline", "instruction", "node-setting-instruction"],
      ]);
    });
  });
});

describe("applyNodeSetting", () => {
  it.each<[NodeType, string[], Parameters<typeof applyNodeSetting>[2], Record<string, unknown>]>([
    ["agent", ["instructions"], "Line one\nLine two", { instructions: "Line one\nLine two" }],
    [
      "gate",
      ["instruction"],
      "Check the plan",
      { stopWhen: "always", condition: "", instruction: "Check the plan" },
    ],
    [
      "gate",
      ["stopWhen"],
      "conditional",
      { stopWhen: "conditional", condition: "", instruction: "" },
    ],
    ["gate", ["condition"], "tests fail", { condition: "tests fail" }],
    ["loop", ["cap"], "5", { cap: 5, onCap: "fail" }],
    ["loop", ["onCap"], "ask", { cap: 3, onCap: "ask" }],
    ["output", ["name"], "result", { name: "result", type: "" }],
    ["join", ["wait"], "first", { wait: "first" }],
    ["join", ["onBranchFail"], "skip", { wait: "all", onBranchFail: "skip" }],
    ["branch", ["variable"], "deep", { variable: "deep" }],
    ["agent", ["produces"], { row: "add" }, { produces: [{ variable: "" }] }],
  ])("sets %s %s and keeps the settings valid", (type, path, value, expected) => {
    const before = nodeOf(type);

    const after = applied(before, path, value);

    expect(after.settings).toMatchObject(expected);
    expect(registry[type].settings.parse(after.settings)).toEqual(after.settings);
    expect({ ...after, settings: before.settings }).toEqual(before);
    expect(before.settings).toEqual(nodeDefaults[type].settings);
  });

  it.each<[NodeType, string[], string, string]>([
    ["loop", ["onCap"], "retry", "Choose what happens at the round limit"],
    ["join", ["wait"], "any", "Choose when to continue"],
    ["join", ["onBranchFail"], "retry", "Choose what happens when a branch fails"],
  ])("refuses an invalid %s %s and says why", (type, path, value, reason) => {
    const result = applyNodeSetting(nodeOf(type), path, value);

    expect(result).toEqual({ error: reason });
  });

  it("stores a picked Branch variable as the Branch's only setting", () => {
    expect(applied(nodeOf("branch"), ["variable"], "approved").settings).toEqual({
      variable: "approved",
    });
  });

  it("adds produce rows one after another, each empty", () => {
    const once = applied(nodeOf("agent"), ["produces"], { row: "add" });
    const twice = applied(once, ["produces"], { row: "add" });

    expect(twice.settings).toMatchObject({ produces: [{ variable: "" }, { variable: "" }] });
  });

  it("adds a produce row to an Agent saved before rows existed", () => {
    const old = nodeOf("agent", { instructions: "Go.", model: "sonnet" });

    expect(applied(old, ["produces"], { row: "add" }).settings).toEqual({
      instructions: "Go.",
      model: "sonnet",
      produces: [{ variable: "" }],
    });
  });

  it("fills one field of one produce row and leaves the others", () => {
    const three = nodeOf("agent", {
      ...nodeDefaults.agent.settings,
      produces: [{ variable: "approved" }, { variable: "kind" }, { variable: "summary" }],
    });

    const truly = applied(three, ["produces", "0", "trueIf"], "tests pass");
    const option = applied(truly, ["produces", "1", "ifs", "bug"], "it crashes");
    const written = applied(option, ["produces", "2", "write"], "one line on the fix");
    const renamed = applied(written, ["produces", "0", "variable"], "ship");

    expect(renamed.settings).toMatchObject({
      produces: [
        { variable: "ship", trueIf: "tests pass" },
        { variable: "kind", ifs: { bug: "it crashes" } },
        { variable: "summary", write: "one line on the fix" },
      ],
    });
  });

  it("removes row 0 of two and keeps only the other in the settings", () => {
    const two = nodeOf("agent", {
      ...nodeDefaults.agent.settings,
      produces: [
        { variable: "approved", trueIf: "a", falseIf: "b" },
        { variable: "docs", trueIf: "c", falseIf: "d" },
      ],
    });

    expect(applied(two, ["produces", "0"], { row: "remove" }).settings).toMatchObject({
      produces: [{ variable: "docs", trueIf: "c", falseIf: "d" }],
    });
  });

  it("refuses done as a produced variable, the name a Loop's verdict uses", () => {
    const row = applied(nodeOf("agent"), ["produces"], { row: "add" });

    expect(applyNodeSetting(row, ["produces", "0", "variable"], "done")).toEqual({
      error: expect.stringContaining("done") as string,
    });
  });

  it("never offers a given-files or written-file field", () => {
    const paths = describeNodeFields("agent").map((field) => field.path.join("."));

    expect(paths).not.toContain("given");
    expect(paths).not.toContain("writes");
  });

  it("keeps the loop cap when the text is not a number", () => {
    expect(applied(nodeOf("loop"), ["cap"], "lots").settings).toEqual(nodeDefaults.loop.settings);
  });

  it.each([["libraryId"], ["label"], ["overrides"], ["inputs"], ["outputs"]])(
    "refuses to change a library node's hidden %s",
    (key) => {
      const result = applyNodeSetting(nodeOf("library"), [key], "x");

      expect(result).toEqual({ error: "This setting is locked" });
    },
  );
});

describe("the Branch no-variables hint", () => {
  it("is gone, since any typed name is a variable", () => {
    expect(Object.keys(nodeForm)).not.toContain("missingYesNoVariable");
  });
});

describe("a host that uses a library's Outputs", () => {
  const verdictOutput = {
    name: "verdict",
    type: "enum" as const,
    options: ["pass", "fail"],
    mode: "mandatory" as const,
    role: "internal" as const,
  };
  const notesOutput = { ...verdictOutput, name: "notes", type: "text" as const, options: [] };
  const libraries = libraryGiving([verdictOutput, notesOutput]);
  const host = flow(
    [branch("b", ""), agent("check"), reviewUse("use", { verdict: "review-verdict" })],
    [],
    {
      ...flowSettings,
      variables: [
        { name: "approved", type: "true/false", options: [], mode: "mandatory", role: "internal" },
      ],
    },
    { containers: [] },
  );

  it("offers a Branch the library's true/false and enum Outputs under their names here", () => {
    const [variable] = describeNodeFields("branch", host, { variable: "" }, libraries);

    expect(variable).toMatchObject({ options: ["approved", "review-verdict"] });
  });

  it("offers an Agent's produce rows every Output under its name here", () => {
    const field = describeNodeFields(
      "agent",
      host,
      { produces: [{ variable: "" }] },
      libraries,
    ).find(({ path }) => path[0] === "produces");
    if (field?.control !== "rows") throw new Error("expected produce rows");

    expect(field.rows[0]?.fields[0]).toMatchObject({
      options: ["approved", "review-verdict", "notes"],
    });
  });

  it("shows no inputs or outputs field on a Library node that assigns them", () => {
    const fields = describeNodeFields(
      "library",
      host,
      {
        libraryId: "review",
        label: "use",
        overrides: {},
        inputs: { strict: { kind: "value", value: "true" } },
        outputs: { verdict: "review-verdict" },
      },
      libraries,
    );

    expect(fields).toEqual([]);
  });
});
