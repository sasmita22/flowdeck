import { describe, expect, it } from "vitest";
import { rule } from "../../../../src/core/compiler/rules/session-required.js";
import { bareFlow, sessionsWorkflow } from "../../../fixtures/flow-builders.js";

describe("session-required", () => {
  it("refuses a workflow with no session container, saying one is needed", () => {
    const errors = rule.check(sessionsWorkflow([]));

    expect(errors).toEqual([expect.objectContaining({ rule: "session-required" })]);
    expect(errors[0]?.message).toMatch(/session container/);
  });

  it("accepts a workflow with one session container", () => {
    expect(
      rule.check(sessionsWorkflow([{ name: "main", repo: "/work/repo", branch: "main" }])),
    ).toEqual([]);
  });

  it("leaves a blueprint with no workspace, which has no session container either, to the library build check", () => {
    expect(rule.check(bareFlow())).toEqual([]);
  });
});
