import { describe, expect, it } from "vitest";
import {
  blueprintKind,
  expandLibraries,
  freeLabel,
  kindResolver,
  labelPrefix,
  LibraryError,
  libraryLabelFor,
  LibraryLoopError,
  libraryLookup,
  libraryLoop,
  libraryUses,
  loopReason,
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

const nodeLibrary = (members: unknown[], path: string[], settings = flowSettings): Flow =>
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
      sends: [],
      sentVariables: [],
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

  it("gives the Branch variables a library sends up: the ones it does not define", () => {
    const lookup = libraryLookup(
      resolverOf({
        asks: decidingLibrary([branch("decide", "approved")]),
        defines: decidingLibrary([producing("review", "approved"), branch("decide", "approved")]),
      }),
    );

    expect(lookup("asks")?.sends).toEqual(["approved"]);
    expect(lookup("defines")?.sends).toEqual([]);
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
      sends: [],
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

  it("prefixes text variables by every library label on the way down, top first, and leaves a Branch variable nobody defines unqualified", () => {
    const store = new FakeFlowStore();
    const tests = store.save(
      nodeLibrary(
        [
          branch("full", "isFullScan"),
          agent("scan", { settings: { instructions: "Scan {{scope}}" } }),
        ],
        ["full", "scan"],
      ),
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

    const expanded = nodeById(flow, "android-app-e2e-tests-full");
    expect(expanded?.type === "branch" && expanded.settings.variable).toBe("isFullScan");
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

  it("leaves a Branch variable nobody in the library defines unqualified, to be sent up", () => {
    const store = new FakeFlowStore();
    const { flowId } = store.save(decidingLibrary([branch("decide", "approved")]), {
      name: "Review",
    });
    const host = onMainFlow([libraryNode("use", flowId, "review")], []);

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

  it("keeps a variable nobody defines unqualified through every level", () => {
    const store = new FakeFlowStore();
    const inner = store.save(decidingLibrary([branch("decide", "approved")]), { name: "Inner" });
    const outer = store.save(
      nodeLibrary(
        [agent("plan"), libraryNode("use-inner", inner.flowId, "inner")],
        ["plan", "use-inner"],
      ),
      { name: "Outer" },
    );
    const host = onMainFlow(
      [agent("plan"), libraryNode("use-outer", outer.flowId, "outer")],
      [thenWire("plan", "use-outer")],
    );

    const { flow } = expandLibraries(host, storeResolver(store));

    expect(branchVariableOf(flow, "outer-inner-decide")).toBe("approved");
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

  const asking = (variables: Variable[]): Flow =>
    library(
      [branch("decide", "approved")],
      [
        thenWire("canvas-start", "decide"),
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

  it("declares a variable the library sends up under its bare name", () => {
    const resolve = resolverOf({ asks: asking([mandatory("approved", "true/false")]) });
    const host = onMainFlow([libraryNode("use", "asks", "review")], []);

    const { flow } = expandLibraries(host, resolve);

    expect(branchVariableOf(flow, "review-decide")).toBe("approved");
    expect(declaredIn(flow)).toEqual([mandatory("approved", "true/false")]);
  });

  it("keeps the host's declaration of a bare name the library sends up", () => {
    const own: Variable = {
      name: "approved",
      type: "true/false",
      options: [],
      mode: "optional",
      default: "true",
    };
    const resolve = resolverOf({ asks: asking([mandatory("approved", "true/false")]) });
    const host = declaring(onMainFlow([libraryNode("use", "asks", "review")], []), [own]);

    const { flow } = expandLibraries(host, resolve);

    expect(declaredIn(flow)).toEqual([own]);
  });

  it("declares a sent-up name once when two copies of the library send it up", () => {
    const resolve = resolverOf({ asks: asking([mandatory("approved", "true/false")]) });
    const host = onMainFlow(
      [libraryNode("one", "asks", "one"), libraryNode("two", "asks", "two")],
      [thenWire("one", "two")],
    );

    const { flow } = expandLibraries(host, resolve);

    expect(declaredIn(flow)).toEqual([mandatory("approved", "true/false")]);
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
