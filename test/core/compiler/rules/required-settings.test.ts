import { describe, expect, it } from "vitest";
import {
  agentPlaceholder,
  instructionsMinimum,
  rule,
} from "../../../../src/core/compiler/rules/required-settings.js";
import { agent, flow, loop, output } from "../../../fixtures/flow-builders.js";

const errorsFor = (node: unknown) =>
  rule.check(flow([node], [])).map(({ rule, node, field }) => ({ rule, node, field }));

const messageFor = (node: unknown) => rule.check(flow([node], []))[0]?.message;

const written = (field: string) => (field === "instructions" ? "x".repeat(200) : "Written.");

describe("required-settings", () => {
  it.each([
    ["agent", agent, "instructions"],
    ["loop", loop, "condition"],
    ["output", output, "name"],
    ["output", output, "type"],
  ] as const)("reports a %s whose %s is blank", (_type, make, field) => {
    for (const blank of ["", "  \n\t"]) {
      expect(errorsFor(make("N", { settings: { [field]: blank } }))).toEqual([
        { rule: "required-settings", node: "N", field },
      ]);
    }
  });

  it.each([
    ["agent", agent, "instructions"],
    ["loop", loop, "condition"],
    ["output", output, "name"],
    ["output", output, "type"],
  ] as const)("accepts a %s whose %s is written", (_type, make, field) => {
    expect(errorsFor(make("N", { settings: { [field]: written(field) } }))).toEqual([]);
  });

  it("reports an agent still holding the old placeholder task", () => {
    expect(
      errorsFor(agent("A", { settings: { instructions: " Describe the agent's task. " } })),
    ).toEqual([{ rule: "required-settings", node: "A", field: "instructions" }]);
  });

  it("reports an agent with 199 characters of instructions once, naming the 200 minimum", () => {
    const short = agent("A", { settings: { instructions: "x".repeat(199) } });

    expect(rule.check(flow([short], []))).toEqual([
      {
        rule: "required-settings",
        node: "A",
        field: "instructions",
        message: expect.stringContaining("200") as string,
      },
    ]);
  });

  it("accepts an agent with exactly 200 characters of instructions", () => {
    expect(errorsFor(agent("A", { settings: { instructions: "x".repeat(200) } }))).toEqual([]);
  });

  it("counts the trimmed instructions, so surrounding whitespace does not reach 200", () => {
    const padded = `  \n${"x".repeat(199)}\n\t  `;

    expect(padded.length).toBeGreaterThan(200);
    expect(errorsFor(agent("A", { settings: { instructions: padded } }))).toEqual([
      { rule: "required-settings", node: "A", field: "instructions" },
    ]);
  });

  it.each(["", "  ", agentPlaceholder])(
    "gives an agent whose instructions are %j only the blank message",
    (instructions) => {
      expect(rule.check(flow([agent("A", { settings: { instructions } })], []))).toEqual([
        {
          rule: "required-settings",
          node: "A",
          field: "instructions",
          message: "Write what the agent should do.",
        },
      ]);
    },
  );

  it("reports a stop with no output name and no type once per field", () => {
    expect(errorsFor(output("S", { settings: { name: "", type: " " } }))).toEqual([
      { rule: "required-settings", node: "S", field: "name" },
      { rule: "required-settings", node: "S", field: "type" },
    ]);
  });

  it("accepts a stop whose output name and type are written", () => {
    expect(errorsFor(output("S", { settings: { name: "summary", type: "markdown" } }))).toEqual([]);
  });

  it("says what to write in plain words, without the node id", () => {
    expect(messageFor(agent("A", { settings: { instructions: "" } }))).toBe(
      "Write what the agent should do.",
    );
    expect(messageFor(loop("L", { settings: { condition: "" } }))).toBe(
      "Write when the loop is done.",
    );
    expect(messageFor(output("S", { settings: { name: "" } }))).toBe("Name the run's output.");
    expect(messageFor(output("S", { settings: { type: "" } }))).toBe("Write the output's type.");
  });

  it("names Agents with their Instructions minimum, Loops and Stops in its rule message", () => {
    expect(rule.message).toBe(
      `Agents need instructions of at least ${instructionsMinimum} characters, Loops a condition and Stops an output name and type.`,
    );
  });
});
