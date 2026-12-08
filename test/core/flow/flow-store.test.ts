import { describe, expect, it } from "vitest";
import {
  blueprintFacts,
  flowSummarySchema,
  noBlueprintFacts,
  saveFlowResultSchema,
} from "../../../src/core/flow/flow-store.js";
import { parseFlow } from "../../../src/core/flow/schema.js";
import {
  agent,
  branch,
  flowSettings,
  onMainFlow,
  output,
  thenWire,
  trigger,
  wire,
} from "../../fixtures/flow-builders.js";

const libraryNode = (id: string, libraryId: string) => ({
  id,
  label: "Library",
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId, label: id, overrides: {} },
});

describe("blueprintFacts", () => {
  it("lists the libraries the blueprint uses, on its path and off it", () => {
    const flow = parseFlow({
      nodes: [
        trigger("canvas-start"),
        libraryNode("use", "on-path"),
        output("canvas-stop"),
        libraryNode("stray", "off-path"),
      ],
      wires: [thenWire("canvas-start", "use"), thenWire("use", "canvas-stop")],
      containers: [],
      settings: flowSettings,
    });

    expect(blueprintFacts(flow, () => undefined).uses).toEqual(["on-path", "off-path"]);
  });

  it("lists the blueprint's declared variables, the ones an Agent produces too", () => {
    const flow = onMainFlow(
      [
        agent("review", {
          settings: { produces: [{ variable: "approved", trueIf: "ok", falseIf: "not ok" }] },
        }),
        branch("decide", "approved"),
        branch("docs", "docs"),
      ],
      [thenWire("review", "decide"), wire("decide", "true", "docs", "in")],
    );

    expect(blueprintFacts(flow, () => undefined).variables).toEqual([
      { name: "approved", type: "true/false", options: [], mode: "mandatory", role: "internal" },
      { name: "docs", type: "true/false", options: [], mode: "mandatory", role: "internal" },
    ]);
  });

  it("lists the expanded flow's declarations: the host's own, then what its library carries in", () => {
    const library = parseFlow({
      nodes: [trigger("canvas-start"), branch("scan", "isFullScan"), output("canvas-stop")],
      wires: [thenWire("canvas-start", "scan"), thenWire("scan", "canvas-stop")],
      containers: [],
      settings: {
        ...flowSettings,
        variables: [
          {
            name: "isFullScan",
            type: "true/false",
            options: [],
            mode: "optional",
            default: "false",
          },
        ],
      },
    });
    const host = onMainFlow(
      [agent("say", { settings: { instructions: "Ship {{ticket}}" } }), libraryNode("use", "e2e")],
      [thenWire("say", "use")],
    );

    expect(
      blueprintFacts(host, (id) => (id === "e2e" ? { name: "E2E", flow: library } : undefined))
        .variables,
    ).toEqual([
      { name: "ticket", type: "text", options: [], mode: "mandatory", role: "internal" },
      {
        name: "use.isFullScan",
        type: "true/false",
        options: [],
        mode: "optional",
        default: "false",
        role: "internal",
      },
    ]);
  });

  it("lists a library's inputs and outputs, and nothing sent up", () => {
    const strict = { name: "strict", type: "true/false", options: [], mode: "mandatory" };
    const verdict = { name: "verdict", type: "enum", options: ["pass", "fail"], mode: "optional" };
    const library = parseFlow({
      nodes: [
        trigger("canvas-start"),
        branch("check", "strict"),
        branch("stray", "unsent"),
        output("canvas-stop"),
        agent("judge", {
          settings: { produces: [{ variable: "verdict", ifs: { pass: "ok", fail: "not ok" } }] },
        }),
      ],
      wires: [thenWire("canvas-start", "check"), thenWire("check", "canvas-stop")],
      containers: [],
      settings: {
        ...flowSettings,
        variables: [
          { ...strict, role: "input" },
          { ...verdict, role: "internal" },
          { name: "notes", type: "text", options: [], mode: "mandatory", role: "internal" },
          { name: "unsent", type: "true/false", options: [], mode: "mandatory", role: "internal" },
        ],
        outputs: [{ name: "verdict", source: "verdict" }],
      },
    });

    const facts = blueprintFacts(library, () => undefined);

    expect(facts.inputs).toEqual([{ ...strict, role: "input" }]);
    expect(facts.outputs).toEqual([{ ...verdict, role: "internal" }]);
    expect(facts).not.toHaveProperty("sends");
  });

  it("lists none of a used library's inputs or outputs as the blueprint's own", () => {
    const inner = parseFlow({
      nodes: [
        trigger("canvas-start"),
        branch("check", "strict"),
        output("canvas-stop"),
        agent("write", { settings: { produces: [{ variable: "verdict", write: "a verdict" }] } }),
      ],
      wires: [thenWire("canvas-start", "check"), thenWire("check", "canvas-stop")],
      containers: [],
      settings: {
        ...flowSettings,
        variables: [
          { name: "strict", type: "true/false", options: [], mode: "optional", role: "input" },
          { name: "verdict", type: "text", options: [], mode: "optional", role: "internal" },
        ],
        outputs: [{ name: "verdict", source: "verdict" }],
      },
    });
    const outer = parseFlow({
      nodes: [trigger("canvas-start"), libraryNode("use", "inner"), output("canvas-stop")],
      wires: [thenWire("canvas-start", "use"), thenWire("use", "canvas-stop")],
      containers: [],
      settings: { ...flowSettings, variables: [] },
    });

    const facts = blueprintFacts(outer, (id) =>
      id === "inner" ? { name: "Inner", flow: inner } : undefined,
    );

    expect(facts.variables.map((v) => v.name)).toEqual(["use.strict", "verdict"]);
    expect(facts.inputs).toEqual([]);
    expect(facts.outputs).toEqual([]);
  });

  describe("a library's Outputs", () => {
    const decision = {
      name: "verdict",
      type: "enum",
      options: ["pass", "fail"],
      mode: "mandatory",
      role: "internal",
    } as const;
    const review = parseFlow({
      nodes: [
        trigger("canvas-start"),
        agent("judge", {
          settings: { produces: [{ variable: "verdict", ifs: { pass: "ok", fail: "not ok" } }] },
        }),
        output("canvas-stop"),
      ],
      wires: [thenWire("canvas-start", "judge"), thenWire("judge", "canvas-stop")],
      containers: [],
      settings: {
        ...flowSettings,
        variables: [decision],
        outputs: [{ name: "verdict", source: "verdict" }],
      },
    });
    const ship = (outputs?: unknown[]) =>
      parseFlow({
        nodes: [
          trigger("canvas-start"),
          {
            ...libraryNode("use", "review"),
            settings: {
              ...libraryNode("use", "review").settings,
              outputs: { verdict: "verdict-2" },
            },
          },
          output("canvas-stop"),
        ],
        wires: [thenWire("canvas-start", "use"), thenWire("use", "canvas-stop")],
        containers: [],
        settings: {
          ...flowSettings,
          variables: [
            { name: "topic", type: "text", options: [], mode: "optional", role: "input" },
          ],
          ...(outputs === undefined ? {} : { outputs }),
        },
      });
    const resolve = (id: string) =>
      id === "review" ? { name: "Review", flow: review } : undefined;

    it("types an Output from the inner library its source is mapped from", () => {
      expect(
        blueprintFacts(ship([{ name: "verdict", source: "verdict-2" }]), resolve).outputs,
      ).toEqual([{ ...decision, name: "verdict" }]);
    });

    it("leaves out an Output whose source the library does not own", () => {
      expect(
        blueprintFacts(
          ship([
            { name: "about", source: "topic" },
            { name: "blank", source: "" },
          ]),
          resolve,
        ).outputs,
      ).toEqual([]);
    });

    it("lists no Outputs for a library with none", () => {
      expect(blueprintFacts(ship(), resolve).outputs).toEqual([]);
    });
  });

  it("uses no libraries when there is no saved blueprint", () => {
    expect(noBlueprintFacts.uses).toEqual([]);
  });

  it("has no inputs, outputs or sends when there is no saved blueprint", () => {
    expect(noBlueprintFacts.inputs).toEqual([]);
    expect(noBlueprintFacts.outputs).toEqual([]);
    expect(noBlueprintFacts).not.toHaveProperty("sends");
  });
});

describe("saveFlowResultSchema", () => {
  it.each([
    { kind: "saved", flowId: "f1", version: 3 },
    { kind: "error", message: "disk full" },
  ])("accepts a $kind result", (result) => {
    expect(saveFlowResultSchema.parse(result)).toEqual(result);
  });

  it.each([
    ["no kind", { flowId: "f1", version: 1 }],
    ["an unknown kind", { kind: "loaded", flowId: "f1", version: 1 }],
    ["a non-number version", { kind: "saved", flowId: "f1", version: "1" }],
    ["a missing flow id", { kind: "saved", version: 1 }],
    ["an error without a message", { kind: "error" }],
    ["null", null],
    ["a string", "saved"],
  ])("rejects %s", (_, input) => {
    expect(saveFlowResultSchema.safeParse(input).success).toBe(false);
  });
});

describe("flowSummarySchema", () => {
  const summary = {
    flowId: "f1",
    name: "Bugfix",
    createdAt: "2026-01-01T00:00:00.000Z",
    versions: 2,
    lastSavedAt: "2026-01-02T00:00:00.000Z",
    pinned: false,
    variables: [],
    kind: "workflow",
    sessions: [],
    uses: ["lib-a"],
    inputs: [],
    outputs: [],
  };

  it("keeps the latest version's Build configuration and its declared variables", () => {
    const buildConfig = { repo: "/r/shop", base: "dev" };
    const variables = [
      { name: "ticket", type: "text", options: [], mode: "mandatory", role: "internal" },
      {
        name: "kind",
        type: "enum",
        options: ["bug", "feature"],
        mode: "optional",
        default: "bug",
        role: "internal",
      },
    ];

    expect(flowSummarySchema.parse({ ...summary, buildConfig, variables })).toEqual({
      ...summary,
      buildConfig,
      variables,
    });
  });

  it("accepts a blueprint with no saved version and so no Build configuration", () => {
    const empty = { ...summary, versions: 0, lastSavedAt: null, buildConfig: null };

    expect(flowSummarySchema.parse(empty)).toEqual(empty);
  });

  it("keeps a pinned blueprint pinned", () => {
    const pinned = { ...summary, pinned: true, buildConfig: null };

    expect(flowSummarySchema.parse(pinned)).toEqual(pinned);
  });

  it("carries no working folder", () => {
    const parsed = flowSummarySchema.parse({
      ...summary,
      buildConfig: { base: "main" },
      workingFolder: { kind: "worktree", branch: "main" },
    });

    expect(parsed).not.toHaveProperty("workingFolder");
  });

  it.each(["workflow", "node-library", "session-library", "incomplete"])(
    "keeps the kind %s",
    (kind) => {
      const kept = { ...summary, kind, buildConfig: null };

      expect(flowSummarySchema.parse(kept)).toEqual(kept);
    },
  );

  it("keeps a library's sessions and its declared variables", () => {
    const library = {
      ...summary,
      kind: "session-library",
      buildConfig: null,
      sessions: [{ id: "s1", name: "android", repo: "/r/a", branch: "main", model: "haiku" }],
      variables: [
        {
          name: "android-app.isFullScan",
          type: "true/false",
          options: [],
          mode: "mandatory",
          role: "internal",
        },
      ],
    };

    expect(flowSummarySchema.parse(library)).toEqual(library);
  });

  it("keeps a library's inputs and outputs", () => {
    const library = {
      ...summary,
      kind: "node-library",
      buildConfig: null,
      inputs: [
        { name: "strict", type: "true/false", options: [], mode: "mandatory", role: "input" },
      ],
      outputs: [{ name: "verdict", type: "text", options: [], mode: "optional", role: "internal" }],
    };

    expect(flowSummarySchema.parse(library)).toEqual(library);
  });

  it("drops the old list of variables sent up", () => {
    expect(
      flowSummarySchema.parse({ ...summary, buildConfig: null, sends: ["strict"] }),
    ).not.toHaveProperty("sends");
  });

  it("rejects a variable listed the old way, found from use", () => {
    expect(
      flowSummarySchema.safeParse({
        ...summary,
        buildConfig: null,
        variables: [{ name: "ticket", kind: "text", nodeIds: ["a1"] }],
      }).success,
    ).toBe(false);
  });

  it("rejects a summary with no uses", () => {
    expect(
      flowSummarySchema.safeParse({ ...summary, buildConfig: null, uses: undefined }).success,
    ).toBe(false);
  });

  it("rejects a summary with no sessions", () => {
    expect(
      flowSummarySchema.safeParse({ ...summary, buildConfig: null, sessions: undefined }).success,
    ).toBe(false);
  });

  it.each([
    ["no kind", undefined],
    ["an unknown kind", "group"],
    ["the old library kind", "library"],
  ])("rejects a summary with %s", (_, kind) => {
    expect(flowSummarySchema.safeParse({ ...summary, buildConfig: null, kind }).success).toBe(
      false,
    );
  });
});
