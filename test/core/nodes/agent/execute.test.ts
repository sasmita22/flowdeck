import { describe, expect, it } from "vitest";
import { agentPrompt, agentTurnNode, agentType } from "../../../../src/core/nodes/agent/execute.js";

describe("agentType", () => {
  it("names the build's agent as <prefix>:<piece>", () => {
    expect(agentType("h1", "review")).toBe("h1:review");
  });
});

describe("agentPrompt for an Agent that produces variables", () => {
  const producer = {
    id: "a1",
    produces: [
      { variable: "approved", yesIf: "tests pass", noIf: "tests fail" },
      { variable: "docs", yesIf: "docs\nchanged", noIf: "no docs changed" },
    ],
  };
  const jsonRequests = (text: string) => text.match(/fenced code block tagged json/g) ?? [];

  it("lists each variable with its Yes if and No if as an acceptance criterion", () => {
    const prompt = agentPrompt(producer);

    expect(prompt.startsWith("NODE a1\n")).toBe(true);
    expect(prompt).toMatch(/acceptance criteri/i);
    expect(prompt).toContain('"approved": true if tests pass, false if tests fail');
    expect(prompt).toContain('"docs": true if docs changed, false if no docs changed');
  });

  it("asks for one final fenced json object holding every variable", () => {
    const prompt = agentPrompt(producer);

    expect(jsonRequests(prompt)).toHaveLength(1);
    expect(prompt).toContain('{"approved": true, "docs": true}');
    expect(prompt.indexOf("Go")).toBeLessThan(prompt.indexOf("fenced code block"));
  });

  it("adds nothing for an Agent with no produce rows", () => {
    expect(agentPrompt({ id: "a1", produces: [] })).toBe("NODE a1\nGo");
  });

  it("reads the rows from the Agent's settings", () => {
    const node = agentTurnNode({
      id: "a1",
      settings: { instructions: "", model: "", produces: producer.produces },
    });

    expect(agentPrompt(node)).toBe(agentPrompt(producer));
  });
});
