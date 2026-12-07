import { describe, expect, it } from "vitest";
import { flowData, flowDataSchema } from "../../../src/core/compiler/flow-data.js";
import { lower } from "../../../src/core/compiler/lower.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import {
  agent,
  branch,
  branchingWorkflow,
  flow,
  flowSettings,
  output,
  sessionsWorkflow,
  thenWire,
  trigger,
  twoSessionWorkflow,
  wire,
} from "../../fixtures/flow-builders.js";

const dataOf = (input: Flow) => flowData(input, lower(input, { name: "fix-login" }).manifest);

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

  describe("each container's plugin prefix and model", () => {
    it("carries the manifest container's prefix and model for every container", () => {
      const input = twoSessionWorkflow();
      const { manifest } = lower(input, { name: "fix-login" });

      const data = flowData(input, manifest);

      expect(data.containers.map(({ slug, prefix, model }) => ({ slug, prefix, model }))).toEqual(
        manifest.containers.map(({ slug, prefix, model }) => ({ slug, prefix, model })),
      );
    });

    it("parses a flow.json written before containers carried them", () => {
      const data = dataOf(oneAgent());
      const older = {
        ...data,
        containers: data.containers.map(({ slug, kind, worktree, next }) => ({
          slug,
          kind,
          worktree,
          next,
        })),
      };

      expect(flowDataSchema.parse(older).containers).toEqual(older.containers);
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

    it("records a Branch's variable, the Agents that produce it and each port's targets", () => {
      const input = branchingWorkflow();
      const produced = parseFlow({
        ...input,
        nodes: input.nodes.map((node) =>
          node.id === "p"
            ? {
                ...node,
                settings: {
                  ...node.settings,
                  produces: [{ variable: "proceed", trueIf: "it builds", falseIf: "it does not" }],
                },
              }
            : node,
        ),
      });

      expect(stepOf(dataOf(produced), "b").branch).toEqual({
        variable: "proceed",
        producers: ["p"],
        paths: { true: ["f"], false: ["h"] },
      });
    });

    const enumBranch = () =>
      flow(
        [trigger("t"), branch("b", "kind"), agent("x"), agent("y"), agent("z"), output("o")],
        [
          thenWire("t", "b"),
          wire("b", "bug", "x", "in"),
          wire("b", "feature", "y", "in"),
          wire("b", "else", "z", "in"),
          thenWire("x", "o"),
          thenWire("y", "o"),
          thenWire("z", "o"),
        ],
        {
          ...flowSettings,
          variables: [
            { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
          ],
        },
      );

    it("records an enum Branch's path per option and its else path", () => {
      expect(stepOf(dataOf(enumBranch()), "b").branch).toEqual({
        variable: "kind",
        producers: [],
        paths: { bug: ["x"], feature: ["y"] },
        else: ["z"],
      });
    });

    it("keeps an enum Branch's paths and else path through its own schema", () => {
      const data = dataOf(enumBranch());

      expect(flowDataSchema.parse(data).steps).toEqual(data.steps);
    });

    it("records no producer for a Branch whose variable no Agent produces", () => {
      expect(stepOf(dataOf(branchingWorkflow()), "b").branch?.producers).toEqual([]);
    });

    it("records nothing extra for a step that is not a Branch", () => {
      expect(stepOf(dataOf(branchingWorkflow()), "f")).not.toHaveProperty("branch");
    });

    it("parses a flow.json written before Branches carried their ports", () => {
      const data = dataOf(branchingWorkflow());
      const older = {
        ...data,
        steps: data.steps.map(({ node, type, label, container, parent, next }) => ({
          node,
          type,
          label,
          container,
          parent,
          next,
        })),
      };

      expect(flowDataSchema.parse(older).steps).toEqual(older.steps);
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

  describe("the blueprint's variable declarations", () => {
    const declared = () =>
      flow([trigger("t"), agent("a"), output("o")], [thenWire("t", "a"), thenWire("a", "o")], {
        ...flowSettings,
        variables: [
          { name: "ticket", type: "text", options: [], mode: "mandatory" },
          { name: "note", type: "text", options: [], mode: "optional", default: "none" },
          { name: "go", type: "true/false", options: [], mode: "optional", default: "false" },
          { name: "fix", type: "true/false", options: [], mode: "optional", default: "true" },
          { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
          {
            name: "size",
            type: "enum",
            options: ["s", "l"],
            mode: "optional",
            default: "l",
          },
          { name: "scope", type: "text", options: [], mode: "optional" },
        ],
      });

    const written = [
      { name: "ticket", type: "text", options: [], mode: "mandatory" },
      { name: "note", type: "text", options: [], mode: "optional", default: "none" },
      { name: "go", type: "true/false", options: [], mode: "optional", default: false },
      { name: "fix", type: "true/false", options: [], mode: "optional", default: true },
      { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
      { name: "size", type: "enum", options: ["s", "l"], mode: "optional", default: "l" },
      { name: "scope", type: "text", options: [], mode: "optional" },
    ];

    it("writes each with its name, type, options, mode and typed default", () => {
      expect(dataOf(declared()).variables).toEqual(
        written.map((variable) => ({ ...variable, role: "internal" })),
      );
    });

    it("writes none for a blueprint that declares none", () => {
      expect(dataOf(oneAgent()).variables).toEqual([]);
    });

    it("keeps them through its own schema", () => {
      expect(flowDataSchema.parse(dataOf(declared())).variables).toEqual(written);
    });

    it("parses a flow.json written before it carried variables", () => {
      const older: Record<string, unknown> = { ...dataOf(declared()) };
      delete older["variables"];

      expect(flowDataSchema.parse(older).variables ?? []).toEqual([]);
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
        "variables",
      ]);
      for (const container of data.containers) {
        expect(Object.keys(container).sort()).toEqual([
          "kind",
          "model",
          "next",
          "prefix",
          "slug",
          "worktree",
        ]);
      }
      for (const step of data.steps) {
        expect(
          Object.keys(step).filter(
            (key) =>
              !["branch", "container", "label", "next", "node", "parent", "type"].includes(key),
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
