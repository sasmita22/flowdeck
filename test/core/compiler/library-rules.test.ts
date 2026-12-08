import { describe, expect, it } from "vitest";
import { flowProblems } from "../../../src/core/compiler/flow-problems.js";
import { validate } from "../../../src/core/compiler/validate.js";
import { newProblems } from "../../../src/core/flow/blueprint-edits.js";
import { libraryRefusal } from "../../../src/core/flow/library-checks.js";
import { type BlueprintKind, type LibraryLookup } from "../../../src/core/flow/libraries.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import type { Variable } from "../../../src/core/flow/variables.js";
import {
  flowSettings,
  output,
  sessionContainer,
  thenWire,
  trigger,
  wire,
  workspaceContainer,
} from "../../fixtures/flow-builders.js";

type Bindings = {
  inputs?: Record<string, { kind: "value"; value: string } | { kind: "variable"; name: string }>;
  outputs?: Record<string, string>;
};

const libraryNode = (id: string, libraryId: string, label = id, bindings: Bindings = {}) => ({
  id,
  label: "Library",
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId, label, overrides: {}, ...bindings },
});

const kinds: Record<string, BlueprintKind> = {
  nodes: "node-library",
  sessions: "session-library",
  draft: "incomplete",
  flow: "workflow",
};

const lookup: LibraryLookup = (flowId) => {
  const kind = kinds[flowId];
  return kind === undefined
    ? undefined
    : { name: `${flowId} blueprint`, kind, sessions: [], uses: [], inputs: [], outputs: [] };
};

const chain = (ids: string[]) =>
  ids.slice(1).map((id, index) => thenWire(ids[index] as string, id));

const loose = (...uses: ReturnType<typeof libraryNode>[]): Flow =>
  parseFlow({
    nodes: [trigger("canvas-start"), ...uses, output("canvas-stop")],
    wires: chain(["canvas-start", ...uses.map((use) => use.id), "canvas-stop"]),
    containers: [],
    settings: flowSettings,
  });

const inSession = (use: ReturnType<typeof libraryNode>): Flow =>
  parseFlow({
    nodes: [
      trigger("canvas-start"),
      trigger("s-start"),
      use,
      output("s-stop"),
      output("canvas-stop"),
    ],
    wires: [
      wire("canvas-start", "out", "session-1", "flow-in"),
      ...chain(["s-start", use.id, "s-stop"]),
      wire("session-1", "flow-out", "canvas-stop", "in"),
    ],
    containers: [sessionContainer(["s-start", use.id, "s-stop"])],
    settings: flowSettings,
  });

const workflow = (use: ReturnType<typeof libraryNode>, where: "workspace" | "loose"): Flow => {
  const inWorkspace = where === "workspace";
  return parseFlow({
    nodes: [
      trigger("canvas-start"),
      trigger("w-start"),
      use,
      output("w-stop"),
      output("canvas-stop"),
    ],
    wires: inWorkspace
      ? [
          wire("canvas-start", "out", "workspace-1", "flow-in"),
          ...chain(["w-start", use.id, "w-stop"]),
          wire("workspace-1", "flow-out", "canvas-stop", "in"),
        ]
      : [
          wire("canvas-start", "out", "workspace-1", "flow-in"),
          thenWire("w-start", "w-stop"),
          wire("workspace-1", "flow-out", use.id, "in"),
          thenWire(use.id, "canvas-stop"),
        ],
    containers: [
      workspaceContainer(inWorkspace ? ["w-start", use.id, "w-stop"] : ["w-start", "w-stop"]),
    ],
    settings: flowSettings,
  });
};

const ruleProblems = (flow: Flow, rule: string, libraries: LibraryLookup = lookup) =>
  validate(flow, libraries)
    .filter((problem) => problem.rule === rule)
    .map(({ node, field }) => ({ node, field }));

describe("library-use", () => {
  it.each([
    ["an incomplete blueprint", "draft"],
    ["a workflow", "flow"],
    ["a blueprint that no longer exists", "gone"],
  ])("refuses a library node naming %s", (_, libraryId) => {
    expect(ruleProblems(loose(libraryNode("use", libraryId)), "library-use")).toEqual([
      { node: "use", field: undefined },
    ]);
  });

  it("says a missing library no longer exists", () => {
    const [problem] = validate(loose(libraryNode("use", "gone", "Android App")), lookup);

    expect(problem?.message).toContain("names a blueprint that no longer exists");
  });

  it.each([
    ["a session container", inSession(libraryNode("use", "sessions"))],
    ["the workspace", workflow(libraryNode("use", "sessions"), "workspace")],
  ])("refuses a session library inside %s", (_, flow) => {
    expect(ruleProblems(flow, "library-use")).toEqual([{ node: "use", field: undefined }]);
  });

  it.each([
    ["a session container", inSession(libraryNode("use", "nodes"))],
    ["the workspace", workflow(libraryNode("use", "nodes"), "workspace")],
    ["a blueprint with no workspace", loose(libraryNode("use", "nodes"))],
  ])("accepts a node library inside %s", (_, flow) => {
    expect(ruleProblems(flow, "library-use")).toEqual([]);
  });

  it.each([
    ["a workflow", workflow(libraryNode("use", "sessions"), "loose")],
    ["a blueprint with no workspace", loose(libraryNode("use", "sessions"))],
  ])("accepts a session library loose in %s", (_, flow) => {
    expect(ruleProblems(flow, "library-use")).toEqual([]);
  });

  it("allows a node library loose in a workflow", () => {
    expect(ruleProblems(workflow(libraryNode("use", "nodes"), "loose"), "library-use")).toEqual([]);
  });

  it("treats every library as unknown without a lookup", () => {
    expect(
      validate(loose(libraryNode("use", "nodes"))).map(({ rule, node }) => ({ rule, node })),
    ).toEqual([{ rule: "library-use", node: "use" }]);
  });
});

describe("library-labels", () => {
  it("refuses two labels that are the same once normalised, on both nodes", () => {
    const flow = loose(
      libraryNode("a", "nodes", "Android App"),
      libraryNode("b", "nodes", "android-app"),
    );

    expect(ruleProblems(flow, "library-labels")).toEqual([
      { node: "a", field: "label" },
      { node: "b", field: "label" },
    ]);
  });

  it("accepts different labels for the same library", () => {
    const flow = loose(
      libraryNode("a", "nodes", "Android App"),
      libraryNode("b", "nodes", "iOS App"),
    );

    expect(ruleProblems(flow, "library-labels")).toEqual([]);
  });

  it.each([
    ["contains a dot", "android.app"],
    ["is empty", ""],
    ["is only spaces", "  "],
  ])("refuses a label that %s", (_, label) => {
    expect(ruleProblems(loose(libraryNode("use", "nodes", label)), "library-labels")).toEqual([
      { node: "use", field: "label" },
    ]);
  });
});

describe("library-loops", () => {
  const usesOf: Record<string, { name: string; uses: string[] }> = {
    a: { name: "Loop A", uses: ["b"] },
    b: { name: "Loop B", uses: ["a"] },
    left: { name: "Left", uses: ["shared"] },
    right: { name: "Right", uses: ["shared"] },
    shared: { name: "Shared", uses: [] },
  };

  const looping: LibraryLookup = (flowId) => {
    const library = usesOf[flowId];
    return library === undefined
      ? undefined
      : {
          name: library.name,
          kind: "node-library",
          sessions: [],
          uses: library.uses,
          inputs: [],
          outputs: [],
        };
  };

  const offPath = (use: ReturnType<typeof libraryNode>): Flow =>
    parseFlow({
      nodes: [trigger("canvas-start"), use, output("canvas-stop")],
      wires: chain(["canvas-start", "canvas-stop"]),
      containers: [],
      settings: flowSettings,
    });

  it("refuses a library that reaches back to itself, naming the path", () => {
    const problems = validate(loose(libraryNode("use", "a")), looping).filter(
      ({ rule }) => rule === "library-loops",
    );

    expect(problems).toEqual([
      {
        rule: "library-loops",
        node: "use",
        message: "Loop A makes a loop: Loop A → Loop B → Loop A",
      },
    ]);
  });

  it("refuses a loop through a library node off the main flow", () => {
    expect(ruleProblems(offPath(libraryNode("use", "a")), "library-loops", looping)).toEqual([
      { node: "use", field: undefined },
    ]);
  });

  it("accepts one library shared by two library nodes", () => {
    const flow = loose(libraryNode("l", "left"), libraryNode("r", "right"));

    expect(ruleProblems(flow, "library-loops", looping)).toEqual([]);
  });

  it.each([
    ["no library", ""],
    ["an unknown library", "gone"],
  ])("says nothing about a library node naming %s", (_, libraryId) => {
    expect(ruleProblems(loose(libraryNode("use", libraryId)), "library-loops", looping)).toEqual(
      [],
    );
  });
});

describe("the lookup through flow checks", () => {
  it("reaches the library rules from flowProblems", () => {
    const flow = loose(libraryNode("use", "nodes"));

    expect(flowProblems(flow, lookup)).toEqual([]);
    expect(flowProblems(flow).map(({ rule }) => rule)).toEqual(["library-use"]);
  });

  it("reaches the library rules from newProblems", () => {
    const before = loose();
    const after = loose(libraryNode("use", "draft"));

    expect(newProblems(before, after, lookup).map(({ rule, node }) => ({ rule, node }))).toEqual([
      { rule: "library-use", node: "use" },
    ]);
    expect(newProblems(before, loose(libraryNode("use", "nodes")), lookup)).toEqual([]);
  });
});

describe("library-inputs", () => {
  const declared = (
    name: string,
    type: Variable["type"],
    more: Partial<Variable> = {},
  ): Variable => ({ name, type, options: [], mode: "mandatory", role: "internal", ...more });

  const libraries: Record<string, { inputs?: Variable[]; outputs?: Variable[] }> = {
    "needs-text": { inputs: [declared("ticket", "text", { role: "input" })] },
    "needs-kind": {
      inputs: [declared("kind", "enum", { role: "input", options: ["bug", "feature"] })],
    },
    "needs-flag": { inputs: [declared("urgent", "true/false", { role: "input" })] },
    maybe: { inputs: [declared("note", "text", { role: "input", mode: "optional", default: "" })] },
    gives: { outputs: [declared("verdict", "text")] },
    "gives-enum": { outputs: [declared("verdict", "enum", { options: ["pass", "fail"] })] },
    "gives-wide": { outputs: [declared("verdict", "enum", { options: ["pass", "fail", "skip"] })] },
  };

  const io: LibraryLookup = (flowId) => {
    const library = libraries[flowId];
    return library === undefined
      ? undefined
      : {
          name: `${flowId} blueprint`,
          kind: "node-library",
          sessions: [],
          uses: [],
          inputs: library.inputs ?? [],
          outputs: library.outputs ?? [],
        };
  };

  const host = (variables: Variable[], ...uses: ReturnType<typeof libraryNode>[]): Flow => {
    const flow = loose(...uses);
    return parseFlow({ ...flow, settings: { ...flow.settings, variables } });
  };

  const inputProblems = (flow: Flow) => ruleProblems(flow, "library-inputs", io);

  describe("an unassigned input", () => {
    it("reports a Mandatory input with no value on the Library node and its input", () => {
      const flow = host([], libraryNode("use", "needs-text", "use", { inputs: {} }));

      expect(inputProblems(flow)).toEqual([{ node: "use", field: "inputs.ticket" }]);
    });

    it("accepts an Optional input with no value", () => {
      expect(inputProblems(host([], libraryNode("use", "maybe", "use", { inputs: {} })))).toEqual(
        [],
      );
    });

    it("accepts a node saved before inputs whose blueprint has a variable of the input's name", () => {
      const flow = host([declared("ticket", "text")], libraryNode("use", "needs-text"));

      expect(inputProblems(flow)).toEqual([]);
    });

    it("reports a node saved before inputs whose blueprint has no variable of the input's name", () => {
      expect(inputProblems(host([], libraryNode("use", "needs-text")))).toEqual([
        { node: "use", field: "inputs.ticket" },
      ]);
    });
  });

  describe("an input given a variable of this blueprint", () => {
    const given = (variables: Variable[], libraryId: string, input: string, name: string) =>
      host(
        variables,
        libraryNode("use", libraryId, "use", { inputs: { [input]: { kind: "variable", name } } }),
      );

    it("accepts a variable this blueprint declares with the input's type", () => {
      expect(
        inputProblems(given([declared("issue", "text")], "needs-text", "ticket", "issue")),
      ).toEqual([]);
    });

    it("accepts another Library node's output under its name here", () => {
      const flow = host(
        [],
        libraryNode("first", "gives", "first", { outputs: { verdict: "review-verdict" } }),
        libraryNode("use", "needs-text", "use", {
          inputs: { ticket: { kind: "variable", name: "review-verdict" } },
        }),
      );

      expect(inputProblems(flow)).toEqual([]);
    });

    it("reports a variable this blueprint does not have", () => {
      expect(inputProblems(given([], "needs-text", "ticket", "missing"))).toEqual([
        { node: "use", field: "inputs.ticket" },
      ]);
    });

    it("reports a variable of another type", () => {
      expect(
        inputProblems(given([declared("issue", "true/false")], "needs-text", "ticket", "issue")),
      ).toEqual([{ node: "use", field: "inputs.ticket" }]);
    });

    it("reports an enum variable with an option the input does not accept", () => {
      const sort = declared("sort", "enum", { options: ["bug", "chore"] });

      expect(inputProblems(given([sort], "needs-kind", "kind", "sort"))).toEqual([
        { node: "use", field: "inputs.kind" },
      ]);
    });

    it("accepts an enum variable whose options are all the input's", () => {
      const sort = declared("sort", "enum", { options: ["bug"] });

      expect(inputProblems(given([sort], "needs-kind", "kind", "sort"))).toEqual([]);
    });
  });

  describe("an input given a fixed value", () => {
    const fixed = (value: string) =>
      host(
        [],
        libraryNode("use", "needs-kind", "use", { inputs: { kind: { kind: "value", value } } }),
      );

    it("reports an enum value that is not one of the input's options", () => {
      expect(inputProblems(fixed("chore"))).toEqual([{ node: "use", field: "inputs.kind" }]);
    });

    it("accepts an enum value that is one of the input's options", () => {
      expect(inputProblems(fixed("bug"))).toEqual([]);
    });

    const fixedOn = (libraryId: string, input: string, value: string) =>
      host(
        [],
        libraryNode("use", libraryId, "use", { inputs: { [input]: { kind: "value", value } } }),
      );

    it("reports an empty value", () => {
      expect(inputProblems(fixedOn("needs-text", "ticket", ""))).toEqual([
        { node: "use", field: "inputs.ticket" },
      ]);
    });

    it("reports a true/false value that is neither true nor false", () => {
      expect(inputProblems(fixedOn("needs-flag", "urgent", "yes"))).toEqual([
        { node: "use", field: "inputs.urgent" },
      ]);
    });

    it.each(["true", "false"])("accepts the true/false value %s", (value) => {
      expect(inputProblems(fixedOn("needs-flag", "urgent", value))).toEqual([]);
    });
  });

  describe("an output's name here", () => {
    const named = (variables: Variable[], nameHere: string) =>
      host(variables, libraryNode("use", "gives", "use", { outputs: { verdict: nameHere } }));

    it.each([
      ["is empty", ""],
      ["is not a valid variable name", "two words"],
      ["has an empty part", "a..b"],
    ])("reports a name here that %s", (_, nameHere) => {
      expect(inputProblems(named([], nameHere))).toEqual([
        { node: "use", field: "outputs.verdict" },
      ]);
    });

    it("accepts a name here this blueprint declares with the same type", () => {
      expect(inputProblems(named([declared("verdict", "text")], "verdict"))).toEqual([]);
    });

    it("reports a name here this blueprint declares with another type", () => {
      expect(inputProblems(named([declared("verdict", "true/false")], "verdict"))).toEqual([
        { node: "use", field: "outputs.verdict" },
      ]);
    });

    const onEnum = (libraryId: string, options: string[]) =>
      host(
        [declared("isCorrect", "enum", { options })],
        libraryNode("use", libraryId, "use", { outputs: { verdict: "isCorrect" } }),
      );

    it("accepts a name here declared as an enum with the same options in any order", () => {
      expect(inputProblems(onEnum("gives-enum", ["fail", "pass"]))).toEqual([]);
    });

    it.each([
      ["the declaration has an option the output lacks", "gives-enum", ["pass", "fail", "skip"]],
      ["the output has an option the declaration lacks", "gives-wide", ["pass", "fail"]],
    ])("reports an enum name here when %s", (_, libraryId, options) => {
      expect(inputProblems(onEnum(libraryId, options))).toEqual([
        { node: "use", field: "outputs.verdict" },
      ]);
    });

    it("names the variable and its type in the message", () => {
      const [problem] = validate(named([declared("verdict", "true/false")], "verdict"), io).filter(
        ({ rule }) => rule === "library-inputs",
      );

      expect(problem?.message).toContain('"verdict"');
      expect(problem?.message).toContain("true/false");
    });

    it.each([
      ["text", declared("verdict", "text"), "gives-enum", "a text variable"],
      ["true/false", declared("verdict", "true/false"), "gives", "a true/false variable"],
      ["enum", declared("verdict", "enum", { options: ["x"] }), "gives", "an enum variable"],
    ])("puts the right article before the %s type", (_, variable, libraryId, phrase) => {
      const flow = host(
        [variable],
        libraryNode("use", libraryId, "use", { outputs: { verdict: "verdict" } }),
      );
      const [problem] = validate(flow, io).filter(({ rule }) => rule === "library-inputs");

      expect(problem?.message).toContain(`, ${phrase};`);
    });

    it("accepts a name here another Library node also gives with the same type", () => {
      const flow = host(
        [],
        libraryNode("one", "gives", "one", { outputs: { verdict: "outcome" } }),
        libraryNode("two", "gives", "two", { outputs: { verdict: "outcome" } }),
      );

      expect(inputProblems(flow)).toEqual([]);
    });

    it("reports a name here another Library node gives with another type, on both nodes", () => {
      const flow = host(
        [],
        libraryNode("one", "gives", "one", { outputs: { verdict: "outcome" } }),
        libraryNode("two", "gives-enum", "two", { outputs: { verdict: "outcome" } }),
      );

      expect(inputProblems(flow)).toEqual([
        { node: "one", field: "outputs.verdict" },
        { node: "two", field: "outputs.verdict" },
      ]);
    });

    it("accepts a name here no one else uses", () => {
      expect(inputProblems(named([declared("verdict", "text")], "review-verdict"))).toEqual([]);
    });

    it("accepts an output with no name here stored, beside a declaration of its own name", () => {
      const flow = host([declared("verdict", "text")], libraryNode("use", "gives"));

      expect(inputProblems(flow)).toEqual([]);
    });
  });

  it("still lets a Library node be placed when its only problem is an unassigned input", () => {
    const after = host([], libraryNode("use", "needs-text", "use", { inputs: {} }));

    expect(inputProblems(after)).toEqual([{ node: "use", field: "inputs.ticket" }]);
    expect(
      libraryRefusal({
        before: host([]),
        after,
        nodeId: "use",
        libraryId: "needs-text",
        libraries: io,
        openFlowId: null,
      }),
    ).toBeUndefined();
  });
});
