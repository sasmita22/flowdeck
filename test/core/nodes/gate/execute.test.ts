import { describe, expect, it } from "vitest";
import { answerContext } from "../../../../src/core/nodes/gate/execute.js";

describe("answerContext", () => {
  it("is empty when the user typed nothing", () => {
    expect(answerContext([])).toBe("");
  });

  it("gives each text in order", () => {
    expect(answerContext(["use v2", "skip docs"])).toBe(
      "The user answered: use v2. The user answered: skip docs.",
    );
  });
});
