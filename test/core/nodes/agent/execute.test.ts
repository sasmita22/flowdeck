import { describe, expect, it } from "vitest";
import { agentPrompt, agentTurnNode, agentType } from "../../../../src/core/nodes/agent/execute.js";
import type { Variable } from "../../../../src/core/flow/variables.js";

describe("agentType", () => {
  it("names the build's agent as <prefix>:<piece>", () => {
    expect(agentType("h1", "review")).toBe("h1:review");
  });
});

describe("agentPrompt for an Agent that produces variables", () => {
  const variables: Variable[] = [
    { name: "approved", type: "true/false", options: [], mode: "mandatory" },
    { name: "docs", type: "true/false", options: [], mode: "mandatory" },
    { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
    { name: "summary", type: "text", options: [], mode: "optional", default: "none" },
  ];
  const producing = (produces: unknown[]) =>
    agentPrompt(
      agentTurnNode(
        { id: "a1", settings: { instructions: "", model: "", produces } as never },
        variables,
      ),
    );
  const everyType = () =>
    producing([
      { variable: "approved", trueIf: "tests pass", falseIf: "tests fail" },
      { variable: "docs", trueIf: "docs\nchanged", falseIf: "no docs changed" },
      { variable: "kind", ifs: { bug: "it\ncrashes", feature: "it asks for more" } },
      { variable: "summary", write: "one line on\nthe fix" },
    ]);
  const lineOf = (prompt: string, name: string) =>
    prompt.split("\n").find((line) => line.startsWith(`- ${JSON.stringify(name)}: `)) ?? "";
  const example = (prompt: string): Record<string, unknown> => {
    const match = /for example (\{.*\})/.exec(prompt);
    return JSON.parse(match?.[1] ?? "null") as Record<string, unknown>;
  };

  it("lists a true/false variable with its true if and false if", () => {
    const prompt = everyType();

    expect(prompt.startsWith("NODE a1\n")).toBe(true);
    expect(prompt).toMatch(/acceptance criteri/i);
    expect(prompt).toContain('- "approved": true if tests pass, false if tests fail');
    expect(prompt).toContain('- "docs": true if docs changed, false if no docs changed');
  });

  it("lists an enum variable with each option and its if", () => {
    const kind = lineOf(everyType(), "kind");

    expect(kind).toContain('"bug" if it crashes');
    expect(kind).toContain('"feature" if it asks for more');
  });

  it("lists a text variable with what to write", () => {
    expect(lineOf(everyType(), "summary")).toContain("one line on the fix");
  });

  it("asks for one final fenced json object holding every variable in its type's shape", () => {
    const prompt = everyType();

    expect(prompt.match(/fenced code block tagged json/g) ?? []).toHaveLength(1);
    expect(prompt.indexOf("Go")).toBeLessThan(prompt.indexOf("fenced code block"));
    const shown = example(prompt);
    expect(Object.keys(shown)).toEqual(["approved", "docs", "kind", "summary"]);
    expect(typeof shown["approved"]).toBe("boolean");
    expect(typeof shown["docs"]).toBe("boolean");
    expect(["bug", "feature"]).toContain(shown["kind"]);
    expect(typeof shown["summary"]).toBe("string");
  });

  it("never words a produced value as yes or no", () => {
    expect(everyType()).not.toMatch(/\b(yes|no) if\b/i);
  });

  it("adds nothing for an Agent with no produce rows", () => {
    expect(agentPrompt({ id: "a1", produces: [] })).toBe("NODE a1\nGo");
    expect(producing([])).toBe("NODE a1\nGo");
  });
});

describe("agentPrompt for an Agent whose instructions use variables", () => {
  const variables: Variable[] = [
    { name: "ticket", type: "text", options: [], mode: "mandatory" },
    { name: "env", type: "text", options: [], mode: "optional", default: "dev" },
    { name: "approved", type: "true/false", options: [], mode: "mandatory" },
  ];
  const valuesLine = "node '/w/flowdeck-workspace-run.cjs' variables '/w'";
  const using = (instructions: string, produces: unknown[] = []) =>
    agentPrompt(
      agentTurnNode(
        { id: "a1", settings: { instructions, model: "", produces } as never },
        variables,
        valuesLine,
      ),
    );
  const fillLine = (prompt: string) =>
    prompt.split("\n").find((line) => line.includes(valuesLine)) ?? "";

  it("tells the agent to replace each {{name}} in its instructions with the value the variables line prints", () => {
    const prompt = using("Fix {{ticket}} on {{ env }}, then close {{ticket}}.");
    const line = fillLine(prompt);

    expect(prompt.startsWith("NODE a1\n")).toBe(true);
    expect(line).toMatch(/replace/i);
    expect(line).toMatch(/instructions/);
    expect(line.match(/\{\{ticket\}\}/g) ?? []).toHaveLength(1);
    expect(line).toContain("{{env}}");
    expect(line).not.toContain("{{approved}}");
  });

  it("keeps the produce lines alongside the fill line", () => {
    const prompt = using("Review {{ticket}}.", [
      { variable: "approved", trueIf: "it is fine", falseIf: "it is not" },
    ]);

    expect(fillLine(prompt)).toContain("{{ticket}}");
    expect(prompt).toContain('- "approved": true if it is fine, false if it is not');
  });

  it("adds no fill line when the instructions use no variable", () => {
    expect(using("Fix the login.")).toBe("NODE a1\nGo");
  });
});
