import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/body-nodes.js";
import { agent, flow, gate, loop, output, trigger } from "../../../fixtures/flow-builders.js";

const reported = (nodes: unknown[]) =>
  rule.check(flow(nodes, [])).map(({ rule, node, message }) => ({ rule, node, message }));

describe("body-nodes", () => {
  it("names Start and Stop in its rule message", () => {
    expect(rule.message).toBe("A Start or Stop cannot sit inside a Loop body.");
  });

  it.each([
    [
      "a Trigger in a Loop",
      [loop("L"), agent("p", { parent: "L" }), trigger("t", { parent: "L" })],
      "t",
      "t (trigger) cannot be inside loop L.",
    ],
  ])("reports %s on that node", (_name, nodes, node, message) => {
    expect(reported(nodes)).toEqual([{ rule: "body-nodes", node, message }]);
  });

  it.each([
    ["an Always Gate", "always"],
    ["a Conditional Gate", "conditional"],
  ])("accepts %s inside a body", (_name, stopWhen) => {
    const inBody = gate("x", { parent: "L", settings: { stopWhen, condition: "tests fail" } });
    expect(reported([loop("L"), agent("p", { parent: "L" }), inBody])).toEqual([]);
  });

  it("accepts a Trigger and an Output outside every body", () => {
    expect(reported([trigger("t"), loop("L"), agent("p", { parent: "L" }), output("o")])).toEqual(
      [],
    );
  });
});
