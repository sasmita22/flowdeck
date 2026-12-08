import { describe, expect, it } from "vitest";
import {
  blueprintKind,
  effectiveInputs,
  expandLibraries,
  freeLabel,
  hostVariables,
  kindResolver,
  labelPrefix,
  LibraryError,
  libraryLabelFor,
  LibraryLoopError,
  libraryLookup,
  libraryLoop,
  libraryOutputs,
  libraryUses,
  loopReason,
  outputNames,
  producedVariables,
  usedBy,
  type BlueprintKind,
  type LibraryResolver,
} from "../../../src/core/flow/libraries.js";
import { blueprintFacts, type FlowSummary } from "../../../src/core/flow/flow-store.js";
import { rule as sessionConnections } from "../../../src/core/compiler/rules/session-connections.js";
import { rule as variableDeclared } from "../../../src/core/compiler/rules/variable-declared.js";
import { portsOf } from "../../../src/core/nodes/registry.js";
import { parseFlow, type Flow, type Node } from "../../../src/core/flow/schema.js";
import { fillVariables, type Variable } from "../../../src/core/flow/variables.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { flowSummary as summary } from "../../fixtures/flow-summary.js";
import {
  agent,
  branch,
  flowSettings,
  onMainFlow,
  output,
  sessionContainer,
  thenWire,
  trigger,
  wire,
  workspaceContainer,
} from "../../fixtures/flow-builders.js";

const libraryNode = (
  id: string,
  libraryId: string,
  label: string,
  overrides: Record<string, Record<string, string>> = {},
) => ({
  id,
  label: "Library",
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId, label, overrides },
});

const plain = (
  nodes: unknown[],
  wires: unknown[],
  containers: unknown[] = [],
  settings: Record<string, unknown> = flowSettings,
): Flow => parseFlow({ nodes, wires, containers, settings });

const chain = (ids: string[]) =>
  ids.slice(1).map((id, index) => thenWire(ids[index] as string, id));

const nodeLibrary = (
  members: unknown[],
  path: string[],
  settings: Record<string, unknown> = flowSettings,
): Flow =>
  plain(
    [trigger("canvas-start"), ...members, output("canvas-stop")],
    chain(["canvas-start", ...path, "canvas-stop"]),
    [],
    settings,
  );

const sessionLibrary = (): Flow =>
  plain(
    [trigger("canvas-start"), trigger("s-start"), output("s-stop"), output("canvas-stop")],
    [
      wire("canvas-start", "out", "session-1", "flow-in"),
      thenWire("s-start", "s-stop"),
      wire("session-1", "flow-out", "canvas-stop", "in"),
    ],
    [
      sessionContainer(["s-start", "s-stop"], {
        name: "android",
        repo: "/repos/android",
        branch: "main",
      }),
    ],
  );

const connectedSessionLibrary = (): Flow =>
  parseFlow({
    nodes: [
      trigger("canvas-start"),
      trigger("a-start"),
      output("a-stop"),
      trigger("i-start"),
      output("i-stop"),
      output("canvas-stop"),
    ],
    wires: [
      wire("canvas-start", "out", "android", "flow-in"),
      thenWire("a-start", "a-stop"),
      wire("android", "flow-out", "ios", "flow-in"),
      thenWire("i-start", "i-stop"),
      wire("ios", "flow-out", "canvas-stop", "in"),
    ],
    containers: [
      sessionContainer(["a-start", "a-stop"], { id: "android", name: "android" }),
      sessionContainer(["i-start", "i-stop"], { id: "ios", name: "ios" }),
    ],
    settings: flowSettings,
    connections: [{ id: "link", between: ["android", "ios"] }],
  });

const resolverOf =
  (libraries: Record<string, Flow>): LibraryResolver =>
  (flowId) => {
    const flow = libraries[flowId];
    return flow === undefined ? undefined : { name: `${flowId} lib`, flow };
  };

const storeResolver =
  (store: FakeFlowStore): LibraryResolver =>
  (flowId) => {
    const loaded = store.loadLatest(flowId);
    return loaded === null ? undefined : { name: loaded.name, flow: loaded.flow };
  };

const loosePath = (member: unknown): Flow =>
  plain(
    [trigger("canvas-start"), trigger("w-start"), output("w-stop"), member, output("canvas-stop")],
    [
      wire("canvas-start", "out", "workspace-1", "flow-in"),
      thenWire("w-start", "w-stop"),
      wire("workspace-1", "flow-out", "use", "in"),
      wire("use", "out", "canvas-stop", "in"),
    ],
    [workspaceContainer(["w-start", "w-stop"])],
  );

const producing = (id: string, variable: string) =>
  agent(id, { settings: { produces: [{ variable, trueIf: "it holds", falseIf: "it does not" }] } });

const decidingLibrary = (members: { id: string }[], after: unknown[] = []): Flow => {
  const ids = members.map(({ id }) => id);
  const decide = ids.indexOf("decide");
  const before = ids.slice(0, decide + 1);
  const rest = ids.slice(decide + 1);
  const next = rest[0] ?? "canvas-stop";
  return plain(
    [trigger("canvas-start"), ...members, ...after, output("canvas-stop")],
    [
      ...chain(["canvas-start", ...before]),
      wire("decide", "yes", next, "in"),
      wire("decide", "no", next, "in"),
      ...chain([...rest, "canvas-stop"]).filter(() => rest.length > 0),
    ],
  );
};

const nodeById = (flow: Flow, id: string): Node | undefined =>
  flow.nodes.find((node) => node.id === id);

const branchVariableOf = (flow: Flow, id: string): string | undefined => {
  const node = nodeById(flow, id);
  return node?.type === "branch" ? node.settings.variable : undefined;
};

const producedOf = (flow: Flow, id: string): string[] | undefined => {
  const node = nodeById(flow, id);
  return node?.type === "agent"
    ? node.settings.produces?.map(({ variable }) => variable)
    : undefined;
};

const instructionsOf = (flow: Flow, id: string): string | undefined => {
  const node = nodeById(flow, id);
  return node?.type === "agent" ? node.settings.instructions : undefined;
};

describe("labelPrefix", () => {
  it("lowercases the label and turns spaces into dashes", () => {
    expect(labelPrefix("Android App")).toBe("android-app");
  });
});

describe("freeLabel", () => {
  it.each([
    ["the base when it is free", [], "android-app-plan"],
    ["the base with -2 when the base is taken", ["android-app-plan"], "android-app-plan-2"],
    [
      "the first free count after the taken ones",
      ["android-app-plan", "android-app-plan-2"],
      "android-app-plan-3",
    ],
    ["the base even when only a counted name is taken", ["android-app-plan-2"], "android-app-plan"],
  ])("gives %s", (_, taken, expected) => {
    expect(freeLabel("android-app-plan", new Set(taken))).toBe(expected);
  });
});

describe("libraryLabelFor", () => {
  const onCanvas = (...nodes: unknown[]): Flow => plain(nodes, []);

  it("gives the library's prefix when no library node is on the canvas", () => {
    expect(libraryLabelFor(onCanvas(), "Android App")).toBe(labelPrefix("Android App"));
  });

  it("counts a second node of the same library as -2, then -3", () => {
    const one = libraryNode("one", "app", "android-app");
    const two = libraryNode("two", "app", "android-app-2");

    expect(libraryLabelFor(onCanvas(one), "Android App")).toBe("android-app-2");
    expect(libraryLabelFor(onCanvas(one, two), "Android App")).toBe("android-app-3");
  });

  it("compares the prefixes of the taken labels", () => {
    expect(libraryLabelFor(onCanvas(libraryNode("one", "app", "Android App")), "Android App")).toBe(
      "android-app-2",
    );
  });

  it("does not count a node that is not a library node", () => {
    expect(libraryLabelFor(onCanvas(agent("android-app")), "Android App")).toBe("android-app");
  });

  it("does not count the node it is labelling", () => {
    const one = libraryNode("one", "app", "android-app");
    const two = libraryNode("two", "app", "android-app-2");

    expect(libraryLabelFor(onCanvas(one), "Android App", "one")).toBe("android-app");
    expect(libraryLabelFor(onCanvas(one, two), "Android App", "two")).toBe("android-app-2");
  });
});

describe("blueprintKind", () => {
  it("is a node library for a plain path, whatever sits off it", () => {
    const library = plain(
      [
        trigger("canvas-start"),
        agent("a"),
        agent("b"),
        output("canvas-stop"),
        trigger("s-start"),
        output("s-stop"),
      ],
      [...chain(["canvas-start", "a", "b", "canvas-stop"]), thenWire("s-start", "s-stop")],
      [sessionContainer(["s-start", "s-stop"])],
    );

    expect(blueprintKind(library)).toBe("node-library");
  });

  it("is a session library for a path through a session container", () => {
    expect(blueprintKind(sessionLibrary())).toBe("session-library");
  });

  it.each([
    [
      "a canvas Start wired to nothing",
      plain([trigger("canvas-start"), output("canvas-stop")], []),
    ],
    ["no canvas Start", plain([agent("a"), output("canvas-stop")], [thenWire("a", "canvas-stop")])],
    [
      "a canvas Start that never reaches a canvas Stop",
      plain([trigger("canvas-start"), agent("a")], [thenWire("canvas-start", "a")]),
    ],
  ])("is incomplete with %s", (_, library) => {
    expect(blueprintKind(library)).toBe("incomplete");
  });

  it.each([
    ["wired", onMainFlow([agent("a")], [])],
    [
      "unwired",
      plain(
        [trigger("w-start"), output("w-stop")],
        [thenWire("w-start", "w-stop")],
        [workspaceContainer(["w-start", "w-stop"])],
      ),
    ],
  ])("is a workflow with a %s workspace", (_, flow) => {
    expect(blueprintKind(flow)).toBe("workflow");
  });

  it.each<[BlueprintKind, BlueprintKind]>([
    ["session-library", "session-library"],
    ["node-library", "node-library"],
  ])("reads a path through a %s node as a %s", (used, expected) => {
    const library = nodeLibrary([libraryNode("use", "other", "other")], ["use"]);

    expect(blueprintKind(library, () => used)).toBe(expected);
  });
});

describe("kindResolver", () => {
  it("reads a library through the libraries it uses", () => {
    const kindOf = kindResolver(
      resolverOf({
        outer: nodeLibrary([libraryNode("use", "sessions", "sessions")], ["use"]),
        sessions: sessionLibrary(),
      }),
    );

    expect(kindOf("outer")).toBe("session-library");
    expect(kindOf("missing")).toBeUndefined();
  });

  it("gives each library in a loop its own kind instead of recursing forever", () => {
    const kindOf = kindResolver(
      resolverOf({
        a: nodeLibrary([libraryNode("use-b", "b", "b")], ["use-b"]),
        b: nodeLibrary([libraryNode("use-a", "a", "a")], ["use-a"]),
      }),
    );

    expect(kindOf("a")).toBe("node-library");
    expect(kindOf("b")).toBe("node-library");
  });

  it("gives a library in a loop the kind it reaches through the rest of the loop", () => {
    const kindOf = kindResolver(
      resolverOf({
        a: nodeLibrary(
          [libraryNode("use-b", "b", "b"), libraryNode("use-s", "s", "s")],
          ["use-b", "use-s"],
        ),
        b: nodeLibrary([libraryNode("use-a", "a", "a")], ["use-a"]),
        s: sessionLibrary(),
      }),
    );

    expect(kindOf("a")).toBe("session-library");
    expect(kindOf("b")).toBe("session-library");
  });
});

describe("libraryUses", () => {
  it("lists every library a flow's library nodes name, on or off the path, once each", () => {
    const flow = plain(
      [
        trigger("canvas-start"),
        libraryNode("use-b", "b", "b"),
        output("canvas-stop"),
        libraryNode("stray", "c", "c"),
        libraryNode("blank", "", "library"),
        trigger("s-start"),
        libraryNode("inner", "d", "d"),
        output("s-stop"),
        libraryNode("again", "b", "again"),
      ],
      [
        ...chain(["canvas-start", "use-b", "canvas-stop"]),
        ...chain(["s-start", "inner", "s-stop"]),
      ],
      [sessionContainer(["s-start", "inner", "s-stop"])],
    );

    expect(libraryUses(flow)).toEqual(["b", "c", "d"]);
  });
});

describe("libraryLoop", () => {
  const usesOf =
    (graph: Record<string, string[]>) =>
    (id: string): readonly string[] | undefined =>
      graph[id];

  const names: Record<string, string> = { a: "A", b: "B", c: "C" };
  const nameOf = (id: string): string | undefined => names[id];

  it("finds the loop of adding a library to a blueprint it uses", () => {
    const path = libraryLoop(usesOf({ a: ["b"], b: [] }), "b", "a");

    expect(path).toEqual(["b", "a", "b"]);
    expect(loopReason(path ?? [], nameOf)).toBe("makes a loop: B → A → B");
  });

  it("finds a loop through a library the added one uses in turn", () => {
    expect(libraryLoop(usesOf({ a: ["b"], b: ["c"], c: [] }), "c", "a")).toEqual([
      "c",
      "a",
      "b",
      "c",
    ]);
  });

  it("finds the loop of adding a library to itself", () => {
    expect(libraryLoop(usesOf({ a: [] }), "a", "a")).toEqual(["a", "a"]);
  });

  it.each([
    ["to A", "a"],
    ["to B", "b"],
  ])("finds no loop adding a library two others share %s", (_, host) => {
    expect(libraryLoop(usesOf({ a: ["c"], b: ["c"], c: [] }), host, "c")).toBeUndefined();
  });

  it("finds no loop in a diamond added to an unrelated blueprint", () => {
    expect(
      libraryLoop(usesOf({ a: ["b", "c"], b: ["c"], c: [], y: [] }), "y", "a"),
    ).toBeUndefined();
  });

  it("finds the loop a library already sits in, added to an unrelated blueprint", () => {
    expect(libraryLoop(usesOf({ p: ["q"], q: ["p"], y: [] }), "y", "p")).toEqual(["p", "q", "p"]);
  });

  it("follows no uses of a library it does not know", () => {
    expect(libraryLoop(usesOf({ a: ["gone"] }), "b", "a")).toBeUndefined();
  });

  it("reports only loops inside what the library uses when there is no host", () => {
    expect(libraryLoop(usesOf({ a: ["b"], b: [] }), undefined, "a")).toBeUndefined();
    expect(libraryLoop(usesOf({ a: ["b"], b: ["a"] }), undefined, "a")).toEqual(["a", "b", "a"]);
  });

  it("names a library it has no name for by its id", () => {
    expect(loopReason(["a", "gone", "a"], nameOf)).toBe("makes a loop: A → gone → A");
  });
});

describe("usedBy", () => {
  const ids = (summaries: readonly FlowSummary[]): string[] =>
    summaries.map((found) => found.flowId);

  const chained = [
    summary("w1", "workflow", ["a"]),
    summary("a", "node-library", ["b"]),
    summary("b", "node-library", []),
  ];

  it("lists the blueprints that use a library directly and through another library", () => {
    expect(ids(usedBy(chained, "b"))).toEqual(["w1", "a"]);
    expect(ids(usedBy(chained, "a"))).toEqual(["w1"]);
  });

  it("lists a blueprint whose only use of the library is off the main flow", () => {
    const host = onMainFlow([], []);
    const offPath = parseFlow({
      ...host,
      nodes: [...host.nodes, libraryNode("stray", "b", "b")],
    });
    const facts = blueprintFacts(
      offPath,
      resolverOf({ b: nodeLibrary([agent("plan")], ["plan"]) }),
    );

    expect(facts.uses).toEqual(["b"]);
    expect(
      ids(
        usedBy(
          [{ ...summary("w", facts.kind, []), ...facts }, summary("b", "node-library", [])],
          "b",
        ),
      ),
    ).toEqual(["w"]);
  });

  it("ends on a loop without listing the library itself", () => {
    const looped = [
      summary("a", "node-library", ["b"]),
      summary("b", "node-library", ["a"]),
      summary("w", "workflow", ["a"]),
    ];

    expect(ids(usedBy(looped, "b"))).toEqual(["a", "w"]);
  });

  it.each([
    ["a library nothing uses", "b", [summary("b", "node-library", [])]],
    ["a workflow", "w1", chained],
  ])("lists nothing for %s", (_, libraryId, summaries) => {
    expect(usedBy(summaries, libraryId)).toEqual([]);
  });
});

describe("libraryLookup", () => {
  it("gives a library's name, kind and session containers", () => {
    const lookup = libraryLookup(resolverOf({ sessions: sessionLibrary() }));

    expect(lookup("sessions")).toEqual({
      name: "sessions lib",
      kind: "session-library",
      sessions: [
        {
          id: "session-1",
          name: "android",
          repo: "/repos/android",
          branch: "main",
          model: "sonnet",
        },
      ],
      uses: [],
      inputs: [],
      outputs: [],
    });
    expect(lookup("missing")).toBeUndefined();
  });

  it("gives the libraries a library uses", () => {
    const lookup = libraryLookup(
      resolverOf({
        outer: plain(
          [
            trigger("canvas-start"),
            libraryNode("use", "sessions", "sessions"),
            output("canvas-stop"),
            libraryNode("stray", "spare", "spare"),
          ],
          chain(["canvas-start", "use", "canvas-stop"]),
        ),
        sessions: sessionLibrary(),
      }),
    );

    expect(lookup("outer")?.uses).toEqual(["sessions", "spare"]);
    expect(lookup("sessions")?.uses).toEqual([]);
  });

  it("lists the sessions of the expanded library, under the ids its overrides use", () => {
    const lookup = libraryLookup(
      resolverOf({
        middle: nodeLibrary([libraryNode("use-inner", "sessions", "inner")], ["use-inner"]),
        sessions: sessionLibrary(),
      }),
    );

    expect(lookup("middle")?.sessions).toEqual([
      {
        id: "inner-session-1",
        name: "inner-android",
        repo: "/repos/android",
        branch: "main",
        model: "sonnet",
      },
    ]);
  });
});

describe("blueprintFacts", () => {
  it("reads a host whose library is missing as if it used none", () => {
    const facts = blueprintFacts(loosePath(libraryNode("use", "missing", "use")), () => undefined);

    expect(facts).toEqual({
      kind: "workflow",
      variables: [],
      sessions: [],
      uses: ["missing"],
      inputs: [],
      outputs: [],
    });
  });

  it("lets an error that is not a library error through", () => {
    const failing: LibraryResolver = () => {
      throw new Error("the store is closed");
    };

    expect(() => blueprintFacts(loosePath(libraryNode("use", "lib", "use")), failing)).toThrow(
      "the store is closed",
    );
  });
});

describe("expandLibraries", () => {
  it("splices a node library between the library node's wires inside its session", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(nodeLibrary([agent("plan")], ["plan"]), { name: "Android" });
    const host = onMainFlow(
      [agent("own"), agent("android-app-plan"), libraryNode("use", flowId, "android-app")],
      [thenWire("own", "android-app-plan"), thenWire("android-app-plan", "use")],
    );
    const saved = structuredClone(host);

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(flow.nodes.map((node) => node.id)).not.toContain("use");
    expect(nodeById(flow, "android-app-plan-2")?.type).toBe("agent");
    expect(flow.nodes.map((node) => node.id)).not.toContain("android-app-canvas-start");
    expect(flow.nodes.map((node) => node.id)).not.toContain("android-app-canvas-stop");
    expect(flow.wires).toContainEqual(thenWire("android-app-plan", "android-app-plan-2"));
    expect(flow.wires).toContainEqual(thenWire("android-app-plan-2", "stop"));
    expect(flow.wires.filter((each) => each.from.node === "use" || each.to.node === "use")).toEqual(
      [],
    );
    expect(flow.containers.find((container) => container.id === "session-1")?.nodes).toContain(
      "android-app-plan-2",
    );
    expect(host).toEqual(saved);
  });

  it("expands from the library's latest saved version", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(nodeLibrary([agent("plan")], ["plan"]), { name: "Android" });
    store.save(nodeLibrary([{ ...agent("plan"), label: "Write the plan" }], ["plan"]), flowId);
    const host = onMainFlow([libraryNode("use", flowId, "android-app")], []);

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(nodeById(flow, "android-app-plan")?.label).toBe("Write the plan");
  });

  it("prefixes text variables by every library label on the way down, top first", () => {
    const store = new FakeFlowStore();
    const tests = store.save(
      nodeLibrary([agent("scan", { settings: { instructions: "Scan {{scope}}" } })], ["scan"]),
      { name: "E2E tests" },
    );
    const android = store.save(
      nodeLibrary([libraryNode("use-tests", tests.flowId, "e2e-tests")], ["use-tests"]),
      { name: "Android" },
    );
    const host = onMainFlow(
      [
        agent("own", { settings: { instructions: "Fix {{ticket}}" } }),
        libraryNode("use", android.flowId, "android-app"),
      ],
      [thenWire("own", "use")],
    );

    const { flow, uses } = expandLibraries(host, storeResolver(store));

    expect(instructionsOf(flow, "android-app-e2e-tests-scan")).toBe(
      "Scan {{android-app.e2e-tests.scope}}",
    );
    expect(instructionsOf(flow, "own")).toBe("Fix {{ticket}}");
    expect(uses).toEqual([
      { path: "android-app", name: "Android", kind: "node-library" },
      { path: "android-app.e2e-tests", name: "E2E tests", kind: "node-library" },
    ]);
  });

  it("qualifies a Branch variable the library defines, and the produce row that defines it, with its label", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(
      decidingLibrary([producing("review", "approved"), branch("decide", "approved")]),
      { name: "Review" },
    );
    const host = onMainFlow([libraryNode("use", flowId, "Review Step")], []);

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(branchVariableOf(flow, "review-step-decide")).toBe("review-step.approved");
    expect(producedOf(flow, "review-step-review")).toEqual(["review-step.approved"]);
  });

  it("binds a Branch variable an older library reads but never produces to the host's variable of the same name", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(decidingLibrary([branch("decide", "approved")]), {
      name: "Review",
    });
    const used = onMainFlow([libraryNode("use", flowId, "review")], []);
    const host = parseFlow({
      ...used,
      settings: {
        ...used.settings,
        variables: [
          {
            name: "approved",
            type: "true/false",
            options: [],
            mode: "mandatory",
            role: "internal",
          },
        ],
      },
    });

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(branchVariableOf(flow, "review-decide")).toBe("approved");
  });

  it("gives each copy of a library that defines its variable its own qualified name", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(
      decidingLibrary([producing("review", "approved"), branch("decide", "approved")]),
      { name: "Review" },
    );
    const host = onMainFlow(
      [libraryNode("one", flowId, "review"), libraryNode("two", flowId, "review-2")],
      [thenWire("one", "two")],
    );

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(branchVariableOf(flow, "review-decide")).toBe("review.approved");
    expect(branchVariableOf(flow, "review-2-decide")).toBe("review-2.approved");
    expect(producedOf(flow, "review-2-review")).toEqual(["review-2.approved"]);
  });

  it("composes the qualified name per level when every level defines the same variable", () => {
    const store = new FakeFlowStore();
    const inner = store.save(
      decidingLibrary([producing("review", "approved"), branch("decide", "approved")]),
      { name: "Inner" },
    );
    const outer = store.save(
      decidingLibrary([
        producing("review", "approved"),
        branch("decide", "approved"),
        libraryNode("use-inner", inner.flowId, "inner"),
      ]),
      { name: "Outer" },
    );
    const host = onMainFlow(
      [
        producing("review", "approved"),
        branch("decide", "approved"),
        libraryNode("use-outer", outer.flowId, "outer"),
      ],
      [
        thenWire("review", "decide"),
        wire("decide", "yes", "use-outer", "in"),
        wire("decide", "no", "use-outer", "in"),
      ],
    );

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(
      ["decide", "outer-decide", "outer-inner-decide"].map((id) => branchVariableOf(flow, id)),
    ).toEqual(["approved", "outer.approved", "outer.inner.approved"]);
    expect(
      ["review", "outer-review", "outer-inner-review"].map((id) => producedOf(flow, id)),
    ).toEqual([["approved"], ["outer.approved"], ["outer.inner.approved"]]);
  });

  it("gives each copy of one library its own variables", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(
      nodeLibrary([agent("ship", { settings: { instructions: "Ship {{ticket}}" } })], ["ship"]),
      { name: "Android" },
    );
    const host = onMainFlow(
      [libraryNode("one", flowId, "android-app"), libraryNode("two", flowId, "android-app-2")],
      [thenWire("one", "two")],
    );

    const { flow } = expandLibraries(host, storeResolver(store));
    const values = { "android-app.ticket": "A-1", "android-app-2.ticket": "A-2" };

    expect(instructionsOf(flow, "android-app-ship")).toBe("Ship {{android-app.ticket}}");
    expect(fillVariables(instructionsOf(flow, "android-app-ship") ?? "", values)).toBe("Ship A-1");
    expect(fillVariables(instructionsOf(flow, "android-app-2-ship") ?? "", values)).toBe(
      "Ship A-2",
    );
  });

  it("puts a session library's sessions on the override, leaving the library untouched", () => {
    const resolved = { name: "Android sessions", flow: sessionLibrary() };
    const before = structuredClone(resolved);
    const resolve: LibraryResolver = () => resolved;

    const overridden = expandLibraries(
      loosePath(
        libraryNode("use", "sessions", "sessions", { "session-1": { branch: "feature/x" } }),
      ),
      resolve,
    ).flow;
    const plainUse = expandLibraries(
      loosePath(libraryNode("use", "sessions", "sessions")),
      resolve,
    ).flow;

    expect(overridden.containers).toContainEqual({
      id: "sessions-session-1",
      kind: "session",
      name: "sessions-android",
      repo: "/repos/android",
      branch: "feature/x",
      model: "sonnet",
      nodes: ["sessions-s-start", "sessions-s-stop"],
    });
    expect(overridden.wires).toContainEqual(
      wire("workspace-1", "flow-out", "sessions-session-1", "flow-in"),
    );
    expect(overridden.wires).toContainEqual(
      wire("sessions-session-1", "flow-out", "canvas-stop", "in"),
    );
    expect(resolved).toEqual(before);
    expect(
      plainUse.containers.find((container) => container.id === "sessions-session-1"),
    ).toMatchObject({ branch: "main" });
  });

  it("carries a session library's connections onto its renamed sessions, once per use", () => {
    const resolve = resolverOf({ apps: connectedSessionLibrary() });
    const once = expandLibraries(loosePath(libraryNode("use", "apps", "apps")), resolve).flow;
    const twice = expandLibraries(
      parseFlow({
        nodes: [
          trigger("canvas-start"),
          trigger("w-start"),
          output("w-stop"),
          libraryNode("one", "apps", "one"),
          libraryNode("two", "apps", "two"),
          output("canvas-stop"),
        ],
        wires: [
          wire("canvas-start", "out", "workspace-1", "flow-in"),
          thenWire("w-start", "w-stop"),
          wire("workspace-1", "flow-out", "one", "in"),
          wire("one", "out", "two", "in"),
          wire("two", "out", "canvas-stop", "in"),
        ],
        containers: [workspaceContainer(["w-start", "w-stop"])],
        settings: flowSettings,
        connections: [{ id: "one-link", between: ["one-android", "two-ios"] }],
      }),
      resolve,
    ).flow;

    expect(once.connections).toEqual([{ id: "apps-link", between: ["apps-android", "apps-ios"] }]);
    expect(twice.connections).toEqual([
      { id: "one-link", between: ["one-android", "two-ios"] },
      { id: "one-link-2", between: ["one-android", "one-ios"] },
      { id: "two-link", between: ["two-android", "two-ios"] },
    ]);
    expect(sessionConnections.check(once)).toEqual([]);
    expect(sessionConnections.check(twice)).toEqual([]);
  });

  it("keeps the host's settings, not the library's", () => {
    const resolve = resolverOf({
      lib: nodeLibrary([agent("plan")], ["plan"], { buildModel: "opus", permissionMode: "plan" }),
    });
    const host = onMainFlow([libraryNode("use", "lib", "lib")], []);

    expect(expandLibraries(host, resolve).flow.settings).toEqual({
      ...flowSettings,
      variables: [],
    });
  });

  it("leaves a library node off the main flow as it is", () => {
    const resolve = resolverOf({ lib: nodeLibrary([agent("plan")], ["plan"]) });
    const host = onMainFlow([libraryNode("use", "lib", "lib")], []);
    const stray = parseFlow({
      ...host,
      nodes: [...host.nodes, libraryNode("stray", "nowhere", "stray")],
      containers: host.containers.map((container) =>
        container.id === "session-1"
          ? { ...container, nodes: [...container.nodes, "stray"] }
          : container,
      ),
    });

    const { flow } = expandLibraries(stray, resolve);

    expect(nodeById(flow, "stray")).toEqual(nodeById(stray, "stray"));
    expect(nodeById(flow, "lib-plan")?.type).toBe("agent");
  });

  it("builds a session library left unwired in a workflow, as the workspace starts its sessions", () => {
    const resolve = resolverOf({ sessions: sessionLibrary() });
    const host = plain(
      [
        trigger("canvas-start"),
        trigger("w-start"),
        output("w-stop"),
        libraryNode("use", "sessions", "sessions"),
        output("canvas-stop"),
      ],
      [
        wire("canvas-start", "out", "workspace-1", "flow-in"),
        thenWire("w-start", "w-stop"),
        wire("workspace-1", "flow-out", "canvas-stop", "in"),
      ],
      [workspaceContainer(["w-start", "w-stop"])],
    );

    const { flow, uses } = expandLibraries(host, resolve);

    expect(flow.containers.map((container) => container.id)).toContain("sessions-session-1");
    expect(uses).toEqual([{ path: "sessions", name: "sessions lib", kind: "session-library" }]);
  });

  it("leaves a session library unwired on a library's canvas as it is", () => {
    const resolve = resolverOf({ sessions: sessionLibrary() });
    const host = plain(
      [
        trigger("canvas-start"),
        agent("plan"),
        libraryNode("use", "sessions", "sessions"),
        output("canvas-stop"),
      ],
      chain(["canvas-start", "plan", "canvas-stop"]),
    );

    const { flow } = expandLibraries(host, resolve);

    expect(nodeById(flow, "use")).toEqual(nodeById(host, "use"));
    expect(flow.containers).toEqual([]);
  });

  it("gives a nested session library the overrides of the library node that names it", () => {
    const resolve = resolverOf({
      middle: nodeLibrary(
        [libraryNode("use-inner", "sessions", "inner", { "session-1": { branch: "middle" } })],
        ["use-inner"],
      ),
      sessions: sessionLibrary(),
    });
    const host = loosePath(
      libraryNode("use", "middle", "outer", { "session-1": { branch: "host" } }),
    );

    const { flow, uses } = expandLibraries(host, resolve);

    expect(
      flow.containers.find((container) => container.id === "outer-inner-session-1"),
    ).toMatchObject({ name: "outer-inner-android", branch: "middle" });
    expect(uses).toEqual([
      { path: "outer", name: "middle lib", kind: "session-library" },
      { path: "outer.inner", name: "sessions lib", kind: "session-library" },
    ]);
  });

  it("stops a library that uses itself again", () => {
    const resolve = resolverOf({
      a: nodeLibrary([libraryNode("use-b", "b", "b")], ["use-b"]),
      b: nodeLibrary([libraryNode("use-a", "a", "a")], ["use-a"]),
    });
    const host = onMainFlow([libraryNode("use", "a", "a")], []);

    expect(() => expandLibraries(host, resolve)).toThrow(LibraryLoopError);
    expect(() => expandLibraries(host, resolve)).toThrow(
      "a lib makes a loop: a lib → b lib → a lib",
    );
  });

  it.each([
    ["missing", {}],
    ["incomplete", { lib: plain([agent("a")], []) }],
  ])("refuses a %s library", (_, libraries) => {
    const host = onMainFlow([libraryNode("use", "lib", "lib")], []);

    expect(() => expandLibraries(host, resolverOf(libraries))).toThrow(LibraryError);
  });
});

describe("expandLibraries with declared variables", () => {
  const mandatory = (name: string, type: Variable["type"], options: string[] = []): Variable => ({
    name,
    type,
    options,
    mode: "mandatory",
    role: "internal",
  });

  const declaring = (flow: Flow, variables: Variable[]): Flow =>
    parseFlow({ ...flow, settings: { ...flow.settings, variables } });

  const library = (members: unknown[], wires: unknown[], variables: Variable[]): Flow =>
    plain([trigger("canvas-start"), ...members, output("canvas-stop")], wires, [], {
      ...flowSettings,
      variables,
    });

  const reviewing = (variables: Variable[]): Flow =>
    library(
      [producing("review", "approved"), branch("decide", "approved")],
      [
        thenWire("canvas-start", "review"),
        thenWire("review", "decide"),
        wire("decide", "true", "canvas-stop", "in"),
        wire("decide", "false", "canvas-stop", "in"),
      ],
      variables,
    );

  const declaredIn = (flow: Flow): Variable[] =>
    [...(flow.settings.variables ?? [])].sort((a, b) => (a.name < b.name ? -1 : 1));

  it("declares a variable the library defines under the label-qualified name its nodes use", () => {
    const resolve = resolverOf({ review: reviewing([mandatory("approved", "true/false")]) });
    const host = onMainFlow([libraryNode("use", "review", "Review Step")], []);

    const { flow } = expandLibraries(host, resolve);

    expect(branchVariableOf(flow, "review-step-decide")).toBe("review-step.approved");
    expect(declaredIn(flow)).toEqual([mandatory("review-step.approved", "true/false")]);
  });

  it("declares a text variable under the qualified name its instructions end up with, keeping its mode and default", () => {
    const ticket: Variable = {
      name: "ticket",
      type: "text",
      options: [],
      mode: "optional",
      default: "A-1",
      role: "internal",
    };
    const resolve = resolverOf({
      ship: library(
        [agent("ship", { settings: { instructions: "Ship {{ticket}}" } })],
        chain(["canvas-start", "ship", "canvas-stop"]),
        [ticket],
      ),
    });
    const host = onMainFlow([libraryNode("use", "ship", "android-app")], []);

    const { flow } = expandLibraries(host, resolve);

    expect(instructionsOf(flow, "android-app-ship")).toBe("Ship {{android-app.ticket}}");
    expect(declaredIn(flow)).toEqual([{ ...ticket, name: "android-app.ticket" }]);
  });

  it("qualifies a nested library's declarations by every label on the way down, top first", () => {
    const resolve = resolverOf({
      tests: library(
        [agent("scan", { settings: { instructions: "Scan {{scope}}" } })],
        chain(["canvas-start", "scan", "canvas-stop"]),
        [mandatory("scope", "text")],
      ),
      android: library(
        [libraryNode("use-tests", "tests", "e2e-tests")],
        chain(["canvas-start", "use-tests", "canvas-stop"]),
        [],
      ),
    });
    const host = onMainFlow([libraryNode("use", "android", "android-app")], []);

    const { flow } = expandLibraries(host, resolve);

    expect(declaredIn(flow)).toEqual([mandatory("android-app.e2e-tests.scope", "text")]);
  });

  it("gives each copy of a library that defines its variable its own declaration", () => {
    const resolve = resolverOf({ review: reviewing([mandatory("approved", "true/false")]) });
    const host = onMainFlow(
      [libraryNode("one", "review", "review"), libraryNode("two", "review", "review-2")],
      [thenWire("one", "two")],
    );

    const { flow } = expandLibraries(host, resolve);

    expect(declaredIn(flow)).toEqual([
      mandatory("review-2.approved", "true/false"),
      mandatory("review.approved", "true/false"),
    ]);
  });

  it("keeps the host's own bare name beside the qualified name of one the library defines", () => {
    const own = mandatory("approved", "text");
    const resolve = resolverOf({ review: reviewing([mandatory("approved", "true/false")]) });
    const host = declaring(onMainFlow([libraryNode("use", "review", "review")], []), [own]);

    const { flow } = expandLibraries(host, resolve);

    expect(declaredIn(flow)).toEqual([own, mandatory("review.approved", "true/false")]);
  });

  it("gives a library Branch on an enum variable the ports of the carried declaration", () => {
    const resolve = resolverOf({
      triage: library(
        [
          agent("triage", {
            settings: { produces: [{ variable: "kind", ifs: { bug: "broken", feature: "new" } }] },
          }),
          branch("route", "kind"),
        ],
        [
          thenWire("canvas-start", "triage"),
          thenWire("triage", "route"),
          wire("route", "bug", "canvas-stop", "in"),
          wire("route", "feature", "canvas-stop", "in"),
          wire("route", "else", "canvas-stop", "in"),
        ],
        [mandatory("kind", "enum", ["bug", "feature"])],
      ),
    });
    const host = onMainFlow([libraryNode("use", "triage", "Triage Step")], []);

    const { flow } = expandLibraries(host, resolve);
    const route = nodeById(flow, "triage-step-route");

    expect(route && portsOf(route, flow.settings).map(({ name }) => name)).toEqual([
      "in",
      "bug",
      "feature",
      "else",
    ]);
    expect(route && variableDeclared.check(flow)).toEqual([]);
  });

  it("qualifies a text variable a library Agent produces the same way in its produce row, its declaration and the text that reads it", () => {
    const resolve = resolverOf({
      notes: library(
        [
          agent("write", {
            settings: { produces: [{ variable: "summary", write: "a one-line summary" }] },
          }),
          agent("use", { settings: { instructions: "Use {{summary}} in the release note." } }),
        ],
        chain(["canvas-start", "write", "use", "canvas-stop"]),
        [mandatory("summary", "text")],
      ),
    });
    const host = onMainFlow([libraryNode("lib", "notes", "Notes")], []);

    const { flow } = expandLibraries(host, resolve);

    expect(producedOf(flow, "notes-write")).toEqual(["notes.summary"]);
    expect(declaredIn(flow).map(({ name }) => name)).toEqual(["notes.summary"]);
    expect(instructionsOf(flow, "notes-use")).toBe("Use {{notes.summary}} in the release note.");
    expect(variableDeclared.check(flow)).toEqual([]);
  });
});

describe("library inputs and outputs", () => {
  type LibraryNode = Extract<Node, { type: "library" }>;

  const strict: Variable = {
    name: "strict",
    type: "true/false",
    options: [],
    mode: "mandatory",
    role: "input",
  };
  const tone: Variable = {
    name: "tone",
    type: "enum",
    options: ["short", "long"],
    mode: "optional",
    default: "short",
    role: "input",
  };
  const verdict: Variable = {
    name: "verdict",
    type: "true/false",
    options: [],
    mode: "mandatory",
    role: "internal",
  };
  const notes: Variable = {
    name: "notes",
    type: "text",
    options: [],
    mode: "mandatory",
    role: "internal",
  };

  const reviewLibrary = (): Flow =>
    plain(
      [
        trigger("canvas-start"),
        producing("review", "verdict"),
        agent("note", {
          settings: { instructions: "Note {{notes}} in {{tone}}, strict {{strict}}, {{verdict}}" },
        }),
        branch("decide", "strict"),
        branch("check", "verdict"),
        output("canvas-stop"),
      ],
      [
        thenWire("canvas-start", "review"),
        thenWire("review", "note"),
        thenWire("note", "decide"),
        wire("decide", "true", "check", "in"),
        wire("decide", "false", "check", "in"),
        wire("check", "true", "canvas-stop", "in"),
        wire("check", "false", "canvas-stop", "in"),
      ],
      [],
      {
        ...flowSettings,
        variables: [strict, tone, verdict, notes],
        outputs: [{ name: "verdict", source: "verdict" }],
      },
    );

  const lookup = libraryLookup(resolverOf({ review: reviewLibrary() }));

  const using = (id: string, label: string, settings: Record<string, unknown> = {}) => ({
    ...libraryNode(id, "review", label),
    settings: { ...libraryNode(id, "review", label).settings, ...settings },
  });

  const hostOf = (nodes: unknown[], variables: Variable[] = []): Flow => {
    const flow = onMainFlow(
      nodes,
      nodes
        .slice(1)
        .map((node, index) =>
          thenWire((nodes[index] as { id: string }).id, (node as { id: string }).id),
        ),
    );
    return parseFlow({ ...flow, settings: { ...flow.settings, variables } });
  };

  const useNode = (flow: Flow, id: string): LibraryNode => {
    const found = nodeById(flow, id);
    if (found?.type !== "library") throw new Error(`no Library node ${id}`);
    return found;
  };

  const own = (name: string, type: Variable["type"], options: string[] = []): Variable => ({
    name,
    type,
    options,
    mode: "mandatory",
    role: "internal",
  });

  describe("libraryLookup", () => {
    it("gives the library's declared Inputs and Outputs and nothing it sends up", () => {
      const found = lookup("review");

      expect(found?.inputs).toEqual([strict, tone]);
      expect(found?.outputs).toEqual([verdict]);
      expect(found).not.toHaveProperty("sends");
      expect(found).not.toHaveProperty("sentVariables");
    });
  });

  describe("outputNames", () => {
    it("keeps a stored Name here", () => {
      const host = hostOf([using("use", "review", { outputs: { verdict: "review-verdict" } })]);

      expect(outputNames(host, lookup)).toEqual({ use: { verdict: "review-verdict" } });
    });

    it("names a missing one after the library's output, then -2 and -3 for later Library nodes", () => {
      const host = hostOf([using("one", "one"), using("two", "two"), using("three", "three")]);

      expect(outputNames(host, lookup)).toEqual({
        one: { verdict: "verdict" },
        two: { verdict: "verdict-2" },
        three: { verdict: "verdict-3" },
      });
    });

    it("steps past a name the host declares", () => {
      const host = hostOf([using("use", "review")], [own("verdict", "text")]);

      expect(outputNames(host, lookup)).toEqual({ use: { verdict: "verdict-2" } });
    });

    it("steps past a name an earlier Library node stored", () => {
      const host = hostOf([
        using("one", "one", { outputs: { verdict: "verdict-2" } }),
        using("two", "two"),
        using("three", "three"),
      ]);

      expect(outputNames(host, lookup)).toEqual({
        one: { verdict: "verdict-2" },
        two: { verdict: "verdict" },
        three: { verdict: "verdict-3" },
      });
    });
  });

  describe("effectiveInputs", () => {
    it("returns the stored assignments as they are", () => {
      const inputs = { strict: { kind: "value", value: "true" } };
      const host = hostOf([using("use", "review", { inputs })], [own("strict", "true/false")]);

      expect(effectiveInputs(host, useNode(host, "use"), lookup)).toEqual(inputs);
    });

    it("leaves every input unassigned on a node saved with no assignments", () => {
      const host = hostOf([using("use", "review", { inputs: {} })], [own("strict", "true/false")]);

      expect(effectiveInputs(host, useNode(host, "use"), lookup)).toEqual({});
    });

    it("binds each input of an older node to the host variable of the same name and leaves the rest unassigned", () => {
      const host = hostOf([using("use", "review")], [own("strict", "true/false")]);

      expect(effectiveInputs(host, useNode(host, "use"), lookup)).toEqual({
        strict: { kind: "variable", name: "strict" },
      });
    });

    it("binds an input of an older node to another Library node's output of the same name", () => {
      const host = hostOf([
        using("one", "one", { outputs: { verdict: "strict" } }),
        using("two", "two"),
      ]);

      expect(effectiveInputs(host, useNode(host, "two"), lookup)).toEqual({
        strict: { kind: "variable", name: "strict" },
      });
    });
  });

  describe("hostVariables", () => {
    it("lists the host's declarations, then each Library node's outputs under their Name here with the library's type and options", () => {
      const mine = own("ticket", "text");
      const host = hostOf(
        [using("one", "one", { outputs: { verdict: "review-verdict" } }), using("two", "two")],
        [mine],
      );

      const found = hostVariables(host, lookup);

      expect(found.map(({ name }) => name)).toEqual(["ticket", "review-verdict", "verdict"]);
      expect(found[0]).toEqual(mine);
      expect(found.slice(1)).toEqual([
        expect.objectContaining({ name: "review-verdict", type: "true/false", options: [] }),
        expect.objectContaining({ name: "verdict", type: "true/false", options: [] }),
      ]);
    });

    it("gives an output the options of an enum the library declares", () => {
      const picking = libraryLookup(
        resolverOf({
          pick: plain(
            [
              trigger("canvas-start"),
              agent("pick", {
                settings: {
                  produces: [{ variable: "kind", ifs: { bug: "broken", feature: "new" } }],
                },
              }),
              output("canvas-stop"),
            ],
            chain(["canvas-start", "pick", "canvas-stop"]),
            [],
            {
              ...flowSettings,
              variables: [
                {
                  name: "kind",
                  type: "enum",
                  options: ["bug", "feature"],
                  mode: "mandatory",
                  role: "internal",
                },
              ],
              outputs: [{ name: "kind", source: "kind" }],
            },
          ),
        }),
      );
      const host = hostOf([libraryNode("use", "pick", "pick")]);

      expect(hostVariables(host, picking)).toEqual([
        expect.objectContaining({ name: "kind", type: "enum", options: ["bug", "feature"] }),
      ]);
    });

    it("adds nothing for a library the lookup does not know", () => {
      const mine = own("ticket", "text");
      const host = hostOf([libraryNode("use", "missing", "missing")], [mine]);

      expect(hostVariables(host, lookup)).toEqual([mine]);
    });

    it("has no output variables in a host without that Library node", () => {
      const mine = own("ticket", "text");

      expect(hostVariables(hostOf([agent("plan")], [mine]), lookup)).toEqual([mine]);
    });
  });

  describe("expandLibraries", () => {
    const resolve = resolverOf({ review: reviewLibrary() });

    const bound = (name: string) => ({ kind: "variable", name });
    const fixed = (value: string) => ({ kind: "value", value });

    const names = (flow: Flow): string[] => (flow.settings.variables ?? []).map(({ name }) => name);

    const declared = (flow: Flow, name: string): Variable | undefined =>
      flow.settings.variables?.find((variable) => variable.name === name);

    const errorOf = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error;
      }
      return undefined;
    };

    it("reads an input assigned a host variable as that variable, bare, and carries no declaration for it", () => {
      const host = hostOf(
        [using("use", "Review Step", { inputs: { strict: bound("careful") } })],
        [own("careful", "true/false")],
      );

      const { flow } = expandLibraries(host, resolve);

      expect(branchVariableOf(flow, "review-step-decide")).toBe("careful");
      expect(instructionsOf(flow, "review-step-note")).toContain("strict {{careful}}");
      expect(names(flow).filter((name) => name.endsWith("strict") || name === "careful")).toEqual([
        "careful",
      ]);
    });

    it("reads an input given a fixed value under the node's prefix, carried as optional with that value as its default", () => {
      const host = hostOf([using("use", "Review Step", { inputs: { strict: fixed("true") } })]);

      const { flow } = expandLibraries(host, resolve);

      expect(branchVariableOf(flow, "review-step-decide")).toBe("review-step.strict");
      expect(instructionsOf(flow, "review-step-note")).toContain("strict {{review-step.strict}}");
      expect(declared(flow, "review-step.strict")).toEqual(
        expect.objectContaining({ type: "true/false", mode: "optional", default: "true" }),
      );
    });

    it("carries an unassigned optional input under the node's prefix with its declared default", () => {
      const host = hostOf([using("use", "Review Step", { inputs: { strict: fixed("true") } })]);

      const { flow } = expandLibraries(host, resolve);

      expect(instructionsOf(flow, "review-step-note")).toContain("in {{review-step.tone}}");
      expect(declared(flow, "review-step.tone")).toEqual(
        expect.objectContaining({
          type: "enum",
          options: ["short", "long"],
          mode: "optional",
          default: "short",
        }),
      );
    });

    it("stops on an unassigned mandatory input, naming the node and the input", () => {
      const host = hostOf([using("use", "Review Step", { inputs: {} })]);

      const error = errorOf(() => expandLibraries(host, resolve));

      expect(error).toBeInstanceOf(LibraryError);
      expect((error as Error).message).toContain("Review Step");
      expect((error as Error).message).toContain("strict");
    });

    it("gives an output its Name here in the produce row, the Branch and the text that read it, and carries it under that name", () => {
      const host = hostOf([
        using("use", "Review Step", {
          inputs: { strict: fixed("true") },
          outputs: { verdict: "review-verdict" },
        }),
      ]);

      const { flow } = expandLibraries(host, resolve);

      expect(producedOf(flow, "review-step-review")).toEqual(["review-verdict"]);
      expect(branchVariableOf(flow, "review-step-check")).toBe("review-verdict");
      expect(instructionsOf(flow, "review-step-note")).toContain(", {{review-verdict}}");
      expect(declared(flow, "review-verdict")).toEqual(
        expect.objectContaining({ type: "true/false", options: [] }),
      );
      expect(names(flow)).not.toContain("review-step.verdict");
    });

    it("reads a Branch variable the library neither takes as an input nor produces under the node's prefix, and keeps an internal variable prefixed", () => {
      const asks = resolverOf({
        asks: plain(
          [
            trigger("canvas-start"),
            agent("note", { settings: { instructions: "Note {{notes}}" } }),
            branch("decide", "approved"),
            output("canvas-stop"),
          ],
          [
            thenWire("canvas-start", "note"),
            thenWire("note", "decide"),
            wire("decide", "true", "canvas-stop", "in"),
            wire("decide", "false", "canvas-stop", "in"),
          ],
          [],
          { ...flowSettings, variables: [notes] },
        ),
      });
      const host = hostOf([libraryNode("use", "asks", "Review Step")]);

      const { flow } = expandLibraries(host, asks);

      expect(branchVariableOf(flow, "review-step-decide")).toBe("review-step.approved");
      expect(instructionsOf(flow, "review-step-note")).toBe("Note {{review-step.notes}}");
      expect(names(flow)).toContain("review-step.notes");
      expect(names(flow)).not.toContain("notes");
      expect(names(flow)).not.toContain("approved");
    });

    it("passes a host variable down through a library's own input to a nested library's input", () => {
      const nested = resolverOf({
        review: reviewLibrary(),
        middle: plain(
          [
            trigger("canvas-start"),
            {
              ...libraryNode("use-inner", "review", "inner"),
              settings: {
                ...libraryNode("use-inner", "review", "inner").settings,
                inputs: { strict: bound("strict") },
              },
            },
            output("canvas-stop"),
          ],
          chain(["canvas-start", "use-inner", "canvas-stop"]),
          [],
          { ...flowSettings, variables: [strict] },
        ),
      });
      const host = hostOf(
        [
          {
            ...libraryNode("use", "middle", "middle"),
            settings: {
              ...libraryNode("use", "middle", "middle").settings,
              inputs: { strict: bound("careful") },
            },
          },
        ],
        [own("careful", "true/false")],
      );

      const { flow } = expandLibraries(host, nested);

      expect(branchVariableOf(flow, "middle-inner-decide")).toBe("careful");
      expect(instructionsOf(flow, "middle-inner-note")).toContain("strict {{careful}}");
    });

    it("binds each input of an older node to the host variable of the same name", () => {
      const host = hostOf(
        [libraryNode("use", "review", "Review Step")],
        [own("strict", "true/false")],
      );

      const { flow } = expandLibraries(host, resolve);

      expect(branchVariableOf(flow, "review-step-decide")).toBe("strict");
      expect(names(flow).filter((name) => name.endsWith("strict"))).toEqual(["strict"]);
    });

    it("ignores assignments and names for inputs and outputs the library no longer declares", () => {
      const host = hostOf(
        [
          using("use", "Review Step", {
            inputs: { strict: bound("strict"), gone: fixed("x") },
            outputs: { verdict: "review-verdict", dropped: "old-name" },
          }),
        ],
        [own("strict", "true/false")],
      );

      const { flow } = expandLibraries(host, resolve);

      expect(branchVariableOf(flow, "review-step-decide")).toBe("strict");
      expect(names(flow)).not.toContain("review-step.gone");
      expect(names(flow)).not.toContain("old-name");
    });
  });

  describe("Outputs sourced from the variables a library owns", () => {
    const decision: Variable = {
      name: "verdict",
      type: "enum",
      options: ["pass", "fail"],
      mode: "mandatory",
      role: "internal",
    };
    const topic: Variable = {
      name: "topic",
      type: "text",
      options: [],
      mode: "optional",
      default: "docs",
      role: "input",
    };
    const spare = own("spare", "text");
    const note = own("note", "text");
    const side = own("side", "text");

    const review = (): Flow =>
      nodeLibrary(
        [
          agent("judge", {
            settings: { produces: [{ variable: "verdict", ifs: { pass: "ok", fail: "not ok" } }] },
          }),
        ],
        ["judge"],
        {
          ...flowSettings,
          variables: [decision],
          outputs: [{ name: "verdict", source: "verdict" }],
        },
      );

    const usingIn = (id: string, libraryId: string, outputs: Record<string, string>) => ({
      ...libraryNode(id, libraryId, id),
      settings: { ...libraryNode(id, libraryId, id).settings, outputs },
    });

    const ship = (outputs: unknown[] = [{ name: "verdict", source: "verdict-2" }]): Flow =>
      nodeLibrary(
        [
          usingIn("review", "review", { verdict: "verdict-2" }),
          agent("write", { settings: { produces: [{ variable: "note", write: "a note" }] } }),
          agent("aside", { settings: { produces: [{ variable: "side", write: "aside" }] } }),
        ],
        ["review", "write"],
        { ...flowSettings, variables: [topic, spare, note, side], outputs },
      );

    const outer = (): Flow =>
      nodeLibrary([usingIn("ship", "ship", { verdict: "shipped" })], ["ship"], {
        ...flowSettings,
        variables: [],
        outputs: [{ name: "final", source: "shipped" }],
      });

    const resolve = resolverOf({ review: review(), ship: ship(), outer: outer() });
    const nested = libraryLookup(resolve);

    const producersOf = (flow: Flow, name: string): string[] =>
      flow.nodes
        .filter(
          (node) =>
            node.type === "agent" &&
            (node.settings.produces ?? []).some(({ variable }) => variable === name),
        )
        .map((node) => node.id);

    const declaredIn = (flow: Flow, name: string): Variable | undefined =>
      flow.settings.variables?.find((variable) => variable.name === name);

    it("owns what an Agent produces and what a Library node maps, each once, and not an unproduced Input or variable", () => {
      const owned = producedVariables(ship(), nested);

      expect(owned.map(({ name }) => name)).toEqual(["note", "side", "verdict-2"]);
      expect(owned[2]).toEqual(
        expect.objectContaining({ type: "enum", options: ["pass", "fail"] }),
      );
    });

    it("types an Output from its source and leaves out one whose source is not owned", () => {
      const outputs = libraryOutputs(
        ship([
          { name: "verdict", source: "verdict-2" },
          { name: "about", source: "topic" },
          { name: "gone", source: "nope" },
          { name: "aside", source: "side" },
        ]),
        nested,
      );

      expect(outputs).toEqual([
        { ...decision, name: "verdict" },
        { ...side, name: "aside" },
      ]);
    });

    it("gives a library's Outputs the type of the inner library two levels down", () => {
      expect(nested("outer")?.outputs).toEqual([
        expect.objectContaining({ name: "final", type: "enum", options: ["pass", "fail"] }),
      ]);
    });

    it("lists a Name here equal to a declared variable once, the declaration winning", () => {
      const host = hostOf(
        [usingIn("use", "review", { verdict: "verdict" })],
        [own("verdict", "text")],
      );

      expect(hostVariables(host, nested)).toEqual([own("verdict", "text")]);
    });

    it("lists a Name here two Library nodes share once, from the first", () => {
      const host = hostOf([
        usingIn("one", "review", { verdict: "same" }),
        usingIn("two", "review", { verdict: "same" }),
      ]);

      expect(hostVariables(host, nested).map(({ name }) => name)).toEqual(["same"]);
    });

    it("hands the value a nested library maps to its Output to the user under its own Name here", () => {
      const host = hostOf([usingIn("use", "ship", { verdict: "shipped" })]);

      const { flow } = expandLibraries(host, resolve);

      expect(producersOf(flow, "shipped")).toHaveLength(1);
      expect(declaredIn(flow, "shipped")).toEqual(
        expect.objectContaining({ type: "enum", options: ["pass", "fail"] }),
      );
    });

    it("passes the value up through two levels of nesting", () => {
      const host = hostOf([usingIn("use", "outer", { final: "result" })]);

      const { flow } = expandLibraries(host, resolve);

      expect(producersOf(flow, "result")).toHaveLength(1);
      expect(declaredIn(flow, "result")).toEqual(
        expect.objectContaining({ type: "enum", options: ["pass", "fail"] }),
      );
      expect(flow.settings.variables?.map(({ name }) => name)).not.toContain("shipped");
      expect(flow.settings.variables?.map(({ name }) => name)).not.toContain("verdict-2");
    });

    it("expands a library saved with a role output variable as before", () => {
      const old = reviewLibrary();
      const saved = plain(old.nodes, old.wires, [], {
        ...flowSettings,
        variables: [strict, tone, { ...verdict, role: "output" }, notes],
      });
      const host = hostOf([
        using("use", "Review Step", {
          inputs: { strict: { kind: "value", value: "true" } },
          outputs: { verdict: "review-verdict" },
        }),
      ]);

      const { flow } = expandLibraries(host, resolverOf({ review: saved }));

      expect(producedOf(flow, "review-step-review")).toEqual(["review-verdict"]);
      expect(branchVariableOf(flow, "review-step-check")).toBe("review-verdict");
      expect(declaredIn(flow, "review-verdict")).toEqual(
        expect.objectContaining({ type: "true/false", options: [] }),
      );
    });
  });
});
