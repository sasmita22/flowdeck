import { describe, expect, expectTypeOf, it } from "vitest";
import { scopeLine } from "../../../../src/core/compiler/scope-line.js";
import { compileAgent } from "../../../../src/core/nodes/agent/compile.js";
import { bodyOf, frontmatter, sectionOf } from "../../../fixtures/frontmatter.js";
import { handoffFolderLine } from "../../../../src/core/flow/handoff.js";

const scope = { build: "fix-login", repo: "carousell-web", workspace: "/fd/workspaces/b1" };
const piece = "review-the-diff";

const agentNode = (
  settings: Partial<{
    instructions: string;
    model: string;
  }> = {},
) => ({
  id: "reviewer",
  type: "agent" as const,
  label: "Review",
  position: { x: 0, y: 0 },
  settings: {
    instructions: "Review it.",
    model: "haiku",
    ...settings,
  },
});

const compiled = (node = agentNode(), more: Partial<Parameters<typeof compileAgent>[1]> = {}) =>
  compileAgent(node, { piece, scope, ...more });

const afterScope = (content: string) => {
  const description = String(frontmatter(content).description);
  expect(description.startsWith(scopeLine(scope))).toBe(true);
  return description.slice(scopeLine(scope).length).trim();
};

const lines = (content: string) => bodyOf(content).split("\n");

describe("compileAgent", () => {
  it("writes plugin/agents/<piece>.md, named by its piece, not its node id", () => {
    expect(compiled().path).toBe("plugin/agents/review-the-diff.md");
  });

  it("names the agent with the bare piece, leaving the plugin prefix to Claude Code", () => {
    expect(frontmatter(compiled().content).name).toBe("review-the-diff");
  });

  it("opens the description with the scope line, followed by the instructions, not the label", () => {
    const description = afterScope(compiled().content);

    expect(description).toBe("Review it.");
    expect(description).not.toBe("Review");
  });

  it("keeps variable references literal in the description", () => {
    const content = compiled(
      agentNode({ instructions: "Review {{ticket}} on {{ base }}." }),
    ).content;

    expect(afterScope(content)).toBe("Review {{ticket}} on {{ base }}.");
  });

  it("takes no variable values", () => {
    expectTypeOf<Parameters<typeof compileAgent>[1]>().not.toHaveProperty("values");
  });

  it("keeps multi-line instructions with YAML-special characters on one quoted description line", () => {
    const content = compiled(agentNode({ instructions: 'a: b # "c"\nd' })).content;

    expect(content.split("\n").filter((line) => line.startsWith("description: "))).toHaveLength(1);
    expect(afterScope(content)).toBe('a: b # "c"\nd');
  });

  it("drafts the Role section from the same instructions", () => {
    expect(sectionOf(compiled().content, /^## Role$/).trim()).toBe("Review it.");
  });

  it("keeps the agent's own model and writes no tools line", () => {
    const fields = frontmatter(compiled().content);

    expect(fields.model).toBe("haiku");
    expect(fields).not.toHaveProperty("tools");
  });

  it("writes no tools line even for a node that still carries a tools list", () => {
    const node = agentNode();
    const stale = { ...node, settings: { ...node.settings, tools: ["Read", "Grep"] } };

    expect(compiled(stale).content).not.toMatch(/^tools:/m);
  });

  it("leaves the model line out when it is empty", () => {
    expect(frontmatter(compiled(agentNode({ model: "" })).content)).not.toHaveProperty("model");
  });

  it("marks the body as a draft with an @unfilled line", () => {
    expect(lines(compiled().content).some((line) => line.startsWith("@unfilled"))).toBe(true);
  });

  it("lays out the sections Role, Inputs, Steps, Output and When to stop, in that order", () => {
    expect(lines(compiled().content).filter((line) => line.startsWith("## "))).toEqual([
      "## Role",
      "## Inputs",
      "## Steps",
      "## Output",
      "## When to stop",
    ]);
  });

  it("drafts from the instructions, keeping each {{name}} for the run to fill", () => {
    const body = bodyOf(
      compiled(agentNode({ instructions: "Review {{ticket}} on {{ base }}." })).content,
    );

    expect(sectionOf(body, /^## Role$/).trim()).toBe("Review {{ticket}} on {{ base }}.");
    expect(sectionOf(body, /^## Steps$/).trim()).toBe("Review {{ticket}} on {{ base }}.");
  });

  it("points a session container's agent at the run's hand-off folder, never the repository folder", () => {
    const content = compiled(agentNode(), { scope: { ...scope, kind: "session" } }).content;

    expect(content).toContain(handoffFolderLine("session"));
    expect(content).not.toContain("`carousell-web/`");
    expect(content).not.toContain("this session's own folder");
  });

  it("writes no given or written file lines: Inputs holds only the folder line, Output nothing", () => {
    const content = compiled().content;

    expect(sectionOf(content, /inputs/i).trim()).toBe(handoffFolderLine("session"));
    expect(sectionOf(content, /output/i).trim()).toBe("");
    expect(bodyOf(content)).not.toMatch(/You are given|Write:|None\./);
  });
});
