import { describe, expect, it } from "vitest";
import {
  containerPrefix,
  containerSlugs,
  pieceNames,
  pieceOf,
} from "../../../src/core/compiler/pieces.js";
import {
  agent,
  flow,
  gate,
  sessionsWorkflow,
  thenWire,
  trigger,
  twoSessionWorkflow,
} from "../../fixtures/flow-builders.js";

const labelled = (make: typeof agent) => (id: string, label: string) => ({ ...make(id), label });

const agentNamed = labelled(agent);

const namesOf = (nodes: unknown[], wires: unknown[] = []) =>
  Object.fromEntries(pieceNames(flow(nodes, wires)));

describe("pieceNames", () => {
  it("names an Agent in kebab case from its label", () => {
    expect(
      namesOf([agentNamed("a", "Sync with base branch"), agentNamed("p", "Write  the PLAN!")]),
    ).toEqual({ a: "sync-with-base-branch", p: "write-the-plan" });
  });

  it("drops letters outside ASCII", () => {
    expect(namesOf([agentNamed("a", "Revisión ✓")])).toEqual({ a: "revisin" });
  });

  it("falls back to the node type when nothing is left of the label", () => {
    expect(namesOf([agentNamed("a", "✓✓"), agentNamed("p", "  ")])).toEqual({
      a: "agent",
      p: "agent-2",
    });
  });

  it("cuts a name at 64 characters without a trailing hyphen", () => {
    const label = `${"a".repeat(63)} b${"c".repeat(10)}`;

    expect(namesOf([agentNamed("a", label)])).toEqual({ a: "a".repeat(63) });
    expect(namesOf([agentNamed("a", "x".repeat(70))])).toEqual({ a: "x".repeat(64) });
  });

  it("numbers duplicates in node-array order, whatever the wires say", () => {
    const nodes = [agentNamed("first", "Review"), agentNamed("second", "Review")];

    expect(namesOf(nodes, [thenWire("second", "first")])).toEqual({
      first: "review",
      second: "review-2",
    });
    expect(namesOf([...nodes, agentNamed("third", "review")])).toEqual({
      first: "review",
      second: "review-2",
      third: "review-3",
    });
  });

  it("keeps run for the orchestrator", () => {
    expect(namesOf([agentNamed("a", "Run")])).toEqual({ a: "run-2" });
  });

  it("gives no piece to any other node type", () => {
    expect(namesOf([trigger("t"), gate("s"), agentNamed("a", "Build")])).toEqual({
      a: "build",
    });
  });
});

describe("pieceOf", () => {
  it("returns the node's piece, or its id when the build named none", () => {
    expect(pieceOf({ id: "n1", piece: "review-2" })).toBe("review-2");
    expect(pieceOf({ id: "n1" })).toBe("n1");
  });
});

const session = (name: string) => ({ name, repo: "/repos/app", branch: "main" });

const slugsOf = (names: string[]) =>
  Object.fromEntries(containerSlugs(sessionsWorkflow(names.map(session))));

describe("containerSlugs", () => {
  it("names the workspace workspace and each session by its name", () => {
    expect(Object.fromEntries(containerSlugs(twoSessionWorkflow()))).toEqual({
      "workspace-1": "workspace",
      "session-1": "android",
      "session-2": "ios",
    });
  });

  it("gives names that slug alike different slugs, in container order", () => {
    expect(slugsOf(["My App", "my-app"])).toEqual({
      "workspace-1": "workspace",
      "session-1": "my-app",
      "session-2": "my-app-2",
    });
  });

  it("never gives a session the workspace's slug", () => {
    expect(slugsOf(["workspace", "Workspace"])).toEqual({
      "workspace-1": "workspace",
      "session-1": "workspace-2",
      "session-2": "workspace-3",
    });
  });

  it("never gives a session a name the build's root folder already uses", () => {
    expect(slugsOf(["Runs", "Sessions", "Workspace", "Android"])).toEqual({
      "workspace-1": "workspace",
      "session-1": "runs-2",
      "session-2": "sessions-2",
      "session-3": "workspace-2",
      "session-4": "android",
    });
  });

  it("keeps only lowercase letters, digits and single hyphens", () => {
    expect(slugsOf(["../Web App/v2 ✓", "a_b.c"])).toEqual({
      "workspace-1": "workspace",
      "session-1": "web-app-v2",
      "session-2": "a-b-c",
    });
  });
});

describe("containerPrefix", () => {
  it("joins the build prefix and the container slug", () => {
    expect(containerPrefix("fix-login", "android")).toBe("fix-login-android");
    expect(containerPrefix("fix-login", "workspace")).toBe("fix-login-workspace");
  });
});
