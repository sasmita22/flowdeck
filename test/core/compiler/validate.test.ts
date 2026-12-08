import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rules, validate } from "../../../src/core/compiler/validate.js";
import { parseFlow } from "../../../src/core/flow/schema.js";
import {
  agent,
  flow,
  loop,
  output,
  sessionsWorkflow,
  thenWire,
  trigger,
  twoSessionWorkflow,
  wire,
} from "../../fixtures/flow-builders.js";
import { knownLibrary } from "../../fixtures/known-library.js";

const brokenDir = new URL("../../fixtures/broken/", import.meta.url);
const examplesDir = new URL("../../../examples/", import.meta.url);

const readJson = (dir: URL, name: string): unknown =>
  JSON.parse(readFileSync(new URL(name, dir), "utf8"));

const brokenFixtures = readdirSync(brokenDir).filter((name) => name.endsWith(".json"));

describe("validate", () => {
  it.each(brokenFixtures)("reports only its own rule for broken/%s", (name) => {
    const ruleIds = validate(parseFlow(readJson(brokenDir, name)), knownLibrary).map(
      (error) => error.rule,
    );
    expect(new Set(ruleIds)).toEqual(new Set([name.replace(/\.json$/, "")]));
  });

  it("runs the variable and container rules in place of branch-flag, session-folder and repo-required", () => {
    const ids = rules.map((rule) => rule.id);

    expect(ids).toEqual(
      expect.arrayContaining([
        "variable-declared",
        "variable-options",
        "variable-defaults",
        "variable-names",
        "branch-variable",
        "workspace-count",
        "one-stop",
        "session-settings",
        "session-names",
        "outside-container",
        "workflow-path",
        "container-wires",
        "library-use",
        "library-labels",
        "library-loops",
        "library-inputs",
        "variable-dot",
        "produce-rows",
      ]),
    );
    expect(ids).not.toContain("variable-kind");
    expect(brokenFixtures).not.toContain("variable-kind.json");
    expect(ids).not.toContain("branch-value");
    expect(brokenFixtures).not.toContain("branch-value.json");
    expect(ids).not.toContain("handoffs");
    expect(brokenFixtures).not.toContain("handoffs.json");
    expect(ids).not.toContain("repo-required");
    expect(brokenFixtures).not.toContain("repo-required.json");
    expect(ids).not.toContain("agent-tools");
    expect(ids).not.toContain("undeclared-variable");
    expect(ids).not.toContain("branch-flag");
    expect(ids).not.toContain("session-folder");
    expect(brokenFixtures).not.toContain("branch-flag.json");
    expect(brokenFixtures).not.toContain("session-folder.json");
  });

  it.each([
    "variable-declared",
    "variable-options",
    "variable-defaults",
    "variable-names",
    "branch-variable",
    "library-inputs",
    "variable-dot",
    "produce-rows",
    "gate-condition",
    "workspace-count",
    "one-start",
    "stop-required",
    "one-stop",
    "session-settings",
    "session-names",
    "session-connections",
    "outside-container",
    "workflow-path",
    "session-required",
    "container-wires",
    "library-use",
    "library-labels",
    "library-loops",
    "output-sources",
  ])("reports exactly %s for its broken fixture", (ruleId) => {
    const errors = validate(parseFlow(readJson(brokenDir, `${ruleId}.json`)), knownLibrary);

    expect(errors.length).toBeGreaterThan(0);
    expect(new Set(errors.map((error) => error.rule))).toEqual(new Set([ruleId]));
  });

  it("has one broken fixture per rule", () => {
    const fixtureIds = brokenFixtures.map((name) => name.replace(/\.json$/, ""));
    expect(new Set(fixtureIds)).toEqual(new Set(rules.map((rule) => rule.id)));
  });

  it("returns every broken rule at once, each on its node", () => {
    const input = flow(
      [
        trigger("start"),
        loop("retry", { settings: { cap: 0, onCap: "fail" } }),
        agent("build", { settings: { instructions: "   " } }),
        agent("stray"),
        loop("each"),
        agent("each-a", { parent: "each" }),
        agent("each-p", { parent: "each" }),
        { ...loop("inner"), parent: "retry" },
        agent("inner-p", { parent: "inner" }),
        output("stop"),
      ],
      [
        wire("start", "done", "stray", "in"),
        thenWire("stray", "retry"),
        thenWire("retry", "build"),
        thenWire("build", "each"),
        thenWire("each", "stop"),
      ],
    );
    expect(validate(input).map(({ rule, node }) => ({ rule, node }))).toEqual([
      { rule: "loop-cap", node: "retry" },
      { rule: "required-settings", node: "build" },
      { rule: "ports", node: "start" },
      { rule: "loop-body", node: "retry" },
      { rule: "loop-body", node: "inner" },
    ]);
  });

  it("refuses a workflow with no session container and accepts one with sessions", () => {
    const ruleIds = (input: Parameters<typeof validate>[0]) =>
      validate(input).map((error) => error.rule);

    expect(ruleIds(sessionsWorkflow([]))).toContain("session-required");
    expect(ruleIds(twoSessionWorkflow())).not.toContain("session-required");
  });

  it("runs gate-condition and no longer runs hardstop-locked", () => {
    const ids = rules.map((rule) => rule.id);

    expect(ids).toContain("gate-condition");
    expect(ids).not.toContain("hardstop-locked");
  });

  it.each(["all-types.json", "loop-review.json", "three-agents.json"])(
    "reports only the missing repository for examples/%s, on its session container",
    (name) => {
      expect(
        validate(parseFlow(readJson(examplesDir, name))).map(({ rule, container, field }) => ({
          rule,
          container,
          field,
        })),
      ).toEqual([{ rule: "session-settings", container: "session-1", field: "repo" }]);
    },
  );

  it("never reports a note, even one that reuses a node's id or has no text", () => {
    const valid = parseFlow(readJson(examplesDir, "three-agents.json"));
    const broken = parseFlow(readJson(brokenDir, "loop-cap.json"));
    const [firstNode] = valid.nodes;
    if (firstNode === undefined) throw new Error("three-agents.json has no nodes");
    const notes = [
      { id: firstNode.id, text: "", position: { x: 0, y: 0 }, size: { width: 1, height: 1 } },
      { id: "n 1!", text: "x", position: { x: -5, y: -5 }, size: { width: 200, height: 100 } },
    ];
    const noted = (flow: typeof valid) => parseFlow({ ...flow, notes });
    expect(noted(valid).notes).toHaveLength(2);

    expect(validate(noted(valid))).toEqual(validate(valid));
    expect(validate(noted(broken))).toEqual(validate(broken));
  });
});
