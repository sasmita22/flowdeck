import { describe, expect, it } from "vitest";
import { contextWindows } from "../../../src/core/run/context.js";

describe("context windows", () => {
  it("knows each model's window, a million tokens except Haiku 4.5", () => {
    expect(contextWindows).toEqual({
      "claude-fable-5-1": 1_000_000,
      "claude-mythos-5-1": 1_000_000,
      "claude-fable-5": 1_000_000,
      "claude-opus-5-5": 1_000_000,
      "claude-opus-5": 1_000_000,
      "claude-opus-4-8": 1_000_000,
      "claude-opus-4-7": 1_000_000,
      "claude-opus-4-6": 1_000_000,
      "claude-sonnet-5-5": 1_000_000,
      "claude-sonnet-5": 1_000_000,
      "claude-sonnet-4-6": 1_000_000,
      "claude-haiku-5-5": 1_000_000,
      "claude-haiku-4-5": 200_000,
    });
  });
});
