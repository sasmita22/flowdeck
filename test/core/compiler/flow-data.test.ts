import { describe, expect, it } from "vitest";
import { flowData, flowDataSchema } from "../../../src/core/compiler/flow-data.js";
import { lower } from "../../../src/core/compiler/lower.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import { branchingWorkflow, sessionsWorkflow } from "../../fixtures/flow-builders.js";

const dataOf = (input: Flow) =>
  flowData(input, lower(input, { name: "fix-login", values: {} }).manifest);

const oneAgent = () => sessionsWorkflow([{ name: "main", repo: "/work/repo", branch: "main" }]);

const stepOf = (data: ReturnType<typeof dataOf>, node: string) => {
  const found = data.steps.find((step) => step.node === node);
  if (found === undefined) throw new Error(`no step for ${node}`);
  return found;
};

const sorted = (values: readonly string[]) => [...values].sort();

describe("flowData", () => {
  describe("a workspace and one session container with one Agent", () => {
    it("starts at the workspace, which hands over to the canvas Stop", () => {
      const data = dataOf(oneAgent());

      expect(data.start).toEqual(["workspace"]);
      expect(data.containers.find((container) => container.slug === "workspace")?.next).toEqual([
        "stop",
      ]);
    });

    it("gives the session container its own worktree folder and the workspace none", () => {
      const data = dataOf(oneAgent());

      expect(data.containers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ slug: "workspace", kind: "workspace", worktree: null }),
          expect.objectContaining({ slug: "main", kind: "session", worktree: "main" }),
        ]),
      );
    });

    it("lists the Agent as a step of its container that hands over to the container's Stop", () => {
      const data = dataOf(oneAgent());

      expect(stepOf(data, "session-1-plan")).toMatchObject({
        node: "session-1-plan",
        type: "agent",
        label: "Plan",
        container: "main",
        next: ["session-1-stop"],
      });
    });

    it("parses with its own schema", () => {
      expect(() => flowDataSchema.parse(dataOf(oneAgent()))).not.toThrow();
    });
  });

  describe("names a retry limit of 2 for every step", () => {
    it.each([
      ["one Agent", oneAgent],
      ["branches, forks and loops", branchingWorkflow],
    ])("for %s", (_name, build) => {
      const data = dataOf(build());

      expect(data.retries).toBe(2);
      expect(flowDataSchema.parse(data).retries).toBe(2);
    });
  });

  describe("branches, forks and loops", () => {
    it("hands a Branch over to both of its port targets", () => {
      expect(sorted(stepOf(dataOf(branchingWorkflow()), "b").next)).toEqual(["f", "h"]);
    });

    it("hands a Fork over to every branch head", () => {
      expect(sorted(stepOf(dataOf(branchingWorkflow()), "f").next)).toEqual(["x", "y"]);
    });

    it("hands a Loop over to its body entry and its exit, and lists it with its cap", () => {
      const data = dataOf(branchingWorkflow());

      expect(sorted(stepOf(data, "l").next)).toEqual(["b", "la"]);
      expect(data.loops).toEqual([{ node: "l", cap: 4 }]);
    });

    it("names the Loop as the parent of a step inside it", () => {
      expect(stepOf(dataOf(branchingWorkflow()), "la")).toMatchObject({
        parent: "l",
        container: "main",
      });
    });

    it("parses with its own schema", () => {
      expect(() => flowDataSchema.parse(dataOf(branchingWorkflow()))).not.toThrow();
    });
  });

  describe("carries no budget and no retry other than a Loop's cap", () => {
    it.each([
      ["one Agent", oneAgent],
      ["branches, forks and loops", branchingWorkflow],
    ])("for %s", (_name, build) => {
      const data = dataOf(build());

      expect(Object.keys(data).sort()).toEqual([
        "containers",
        "loops",
        "retries",
        "start",
        "steps",
      ]);
      for (const container of data.containers) {
        expect(Object.keys(container).sort()).toEqual(["kind", "next", "slug", "worktree"]);
      }
      for (const step of data.steps) {
        expect(
          Object.keys(step).filter(
            (key) => !["container", "label", "next", "node", "parent", "type"].includes(key),
          ),
        ).toEqual([]);
      }
      for (const loopEntry of data.loops) {
        expect(Object.keys(loopEntry).sort()).toEqual(["cap", "node"]);
      }
      const withoutRetries = Object.fromEntries(
        Object.entries(data).filter(([key]) => key !== "retries"),
      );
      expect(JSON.stringify(withoutRetries)).not.toMatch(/budget|retr/i);
    });
  });
});
