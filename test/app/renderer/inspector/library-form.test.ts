import { describe, expect, it } from "vitest";
import { createCanvasStore } from "../../../../src/app/renderer/canvas/store.js";
import {
  editedLibrary,
  inputRows,
  outputRows,
  overriddenLibrary,
  renamedLibrary,
  sessionValue,
  withInputSource,
  withInputValue,
  withOutputName,
} from "../../../../src/app/renderer/inspector/library-form.js";
import type { LibraryLookup, LibrarySession } from "../../../../src/core/flow/libraries.js";
import type { Flow, Node } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { flow, flowSettings, output, thenWire, trigger } from "../../../fixtures/flow-builders.js";

type LibraryNode = Extract<Node, { type: "library" }>;

const android: LibrarySession = {
  id: "android",
  name: "android",
  repo: "/repos/android",
  branch: "main",
  model: "sonnet",
};

const use = (overrides: LibraryNode["settings"]["overrides"] = {}): LibraryNode => ({
  id: "use",
  type: "library",
  label: "android-app",
  position: { x: 200, y: 0 },
  settings: { libraryId: "f-android", label: "android-app", overrides, outputs: {} },
});

describe("renamedLibrary", () => {
  it("sets the label the build prefixes with and the label the canvas shows", () => {
    expect(renamedLibrary(use(), "tablet app")).toEqual({
      ...use(),
      label: "tablet app",
      settings: { ...use().settings, label: "tablet app" },
    });
  });
});

describe("sessionValue", () => {
  it("shows the library's own setting when the node overrides nothing", () => {
    expect(sessionValue(use(), android, "branch")).toBe("main");
  });

  it("shows the node's override when it has one", () => {
    expect(sessionValue(use({ android: { branch: "mc-branch" } }), android, "branch")).toBe(
      "mc-branch",
    );
  });
});

describe("overriddenLibrary", () => {
  it("writes a changed setting under the session's id on the node only", () => {
    expect(overriddenLibrary(use(), android, "branch", "mc-branch").settings.overrides).toEqual({
      android: { branch: "mc-branch" },
    });
  });

  it("keeps the other overrides of the session", () => {
    expect(
      overriddenLibrary(use({ android: { repo: "/elsewhere" } }), android, "model", "haiku")
        .settings.overrides,
    ).toEqual({ android: { repo: "/elsewhere", model: "haiku" } });
  });

  it.each([
    ["cleared", ""],
    ["set back to the library's own value", "main"],
  ])("removes the override key when the field is %s", (_, value) => {
    expect(
      overriddenLibrary(
        use({ android: { branch: "mc-branch", model: "haiku" } }),
        android,
        "branch",
        value,
      ).settings.overrides,
    ).toEqual({ android: { model: "haiku" } });
  });

  it("removes the session's entry once it overrides nothing", () => {
    expect(
      overriddenLibrary(use({ android: { branch: "mc-branch" } }), android, "branch", "").settings
        .overrides,
    ).toEqual({});
  });
});

describe("editing a library node through the canvas", () => {
  const canvasWith = () => {
    const store = createCanvasStore();
    store
      .getState()
      .load(
        flow(
          [trigger("go"), use(), output("end")],
          [thenWire("go", "use"), thenWire("use", "end")],
          flowSettings,
          { containers: [] },
        ),
      );
    return store;
  };

  const nodeIn = (store: ReturnType<typeof canvasWith>) =>
    store.getState().flow.nodes.find((node) => node.id === "use");

  it("renames in one undoable step", () => {
    const store = canvasWith();
    const before = store.getState().flow;

    store.getState().updateNode(renamedLibrary(use(), "tablet"));

    expect(nodeIn(store)).toMatchObject({ label: "tablet", settings: { label: "tablet" } });
    store.getState().undo();
    expect(store.getState().flow).toEqual(before);
  });

  it("overrides in one undoable step", () => {
    const store = canvasWith();
    const before = store.getState().flow;

    store.getState().updateNode(overriddenLibrary(use(), android, "branch", "mc-branch"));

    expect(nodeIn(store)).toMatchObject({
      settings: { overrides: { android: { branch: "mc-branch" } } },
    });
    store.getState().undo();
    expect(store.getState().flow).toEqual(before);
  });
});

const declaration = (
  name: string,
  type: Variable["type"],
  role: Variable["role"],
  more: Partial<Variable> = {},
): Variable => ({ name, type, options: [], mode: "mandatory", role, ...more });

const strictInput = declaration("strict", "true/false", "input");
const toneInput = declaration("tone", "text", "input", { mode: "optional", default: "short" });
const sizeInput = declaration("size", "enum", "input", { options: ["small", "large"] });
const verdictOutput = declaration("verdict", "enum", "internal", { options: ["pass", "fail"] });
const okOutput = declaration("ok", "true/false", "internal");
const approvedOutput = declaration("approved", "true/false", "internal");

const lookup: LibraryLookup = (flowId) => {
  const library = { kind: "node-library" as const, sessions: [], uses: [] };
  if (flowId === "f-review") {
    return {
      ...library,
      name: "Review",
      inputs: [strictInput, toneInput, sizeInput],
      outputs: [verdictOutput, okOutput],
    };
  }
  if (flowId === "f-other") {
    return { ...library, name: "Other", inputs: [], outputs: [approvedOutput] };
  }
  return undefined;
};

const libraryNode = (
  id: string,
  libraryId: string,
  settings: Partial<LibraryNode["settings"]> = {},
): LibraryNode => ({
  id,
  type: "library",
  label: id,
  position: { x: 0, y: 0 },
  settings: { libraryId, label: id, overrides: {}, outputs: {}, ...settings },
});

const hostDeclares: Variable[] = [
  declaration("strict", "true/false", "internal"),
  declaration("ticket", "text", "internal"),
  declaration("sizing", "enum", "internal", { options: ["small"] }),
  declaration("wide", "enum", "internal", { options: ["small", "large", "huge"] }),
];

const hostWith = (...uses: LibraryNode[]): Flow =>
  flow(
    [trigger("go"), ...uses, libraryNode("other", "f-other", { inputs: {} }), output("end")],
    [],
    { ...flowSettings, variables: hostDeclares },
    { containers: [] },
  );

const useIn = (host: Flow, id = "review"): LibraryNode => {
  const found = host.nodes.find((node) => node.id === id);
  if (found?.type !== "library") throw new Error(`expected library node ${id}`);
  return found;
};

const notSet = { value: "not-set", label: "Not set" };
const fixedValue = { value: "value", label: "Fixed value" };
const variableChoice = (name: string) => ({ value: `variable:${name}`, label: name });

describe("inputRows", () => {
  it("lists every library Input with the sources it can take: none, a fixed value or a compatible variable", () => {
    const host = hostWith(
      libraryNode("review", "f-review", { inputs: { tone: { kind: "value", value: "long" } } }),
    );

    expect(inputRows(host, useIn(host), lookup)).toEqual([
      {
        name: "strict",
        type: "true/false",
        mode: "mandatory",
        sources: [notSet, fixedValue, variableChoice("strict"), variableChoice("approved")],
        source: "not-set",
      },
      {
        name: "tone",
        type: "text",
        mode: "optional",
        sources: [notSet, fixedValue, variableChoice("ticket")],
        source: "value",
        value: expect.objectContaining({ control: "text" }) as unknown,
      },
      {
        name: "size",
        type: "enum",
        mode: "mandatory",
        sources: [notSet, fixedValue, variableChoice("sizing")],
        source: "not-set",
      },
    ]);
  });

  it("shows a variable source as chosen", () => {
    const host = hostWith(
      libraryNode("review", "f-review", {
        inputs: { strict: { kind: "variable", name: "approved" } },
      }),
    );

    expect(inputRows(host, useIn(host), lookup)[0]).toMatchObject({
      source: "variable:approved",
    });
  });

  it("binds a node saved before inputs existed to the same-named host variables", () => {
    const host = hostWith(libraryNode("review", "f-review"));

    expect(inputRows(host, useIn(host), lookup).map(({ source }) => source)).toEqual([
      "variable:strict",
      "not-set",
      "not-set",
    ]);
  });

  it("picks a true/false or enum fixed value from its choices", () => {
    const host = hostWith(
      libraryNode("review", "f-review", {
        inputs: {
          strict: { kind: "value", value: "true" },
          size: { kind: "value", value: "large" },
        },
      }),
    );
    const [strict, , size] = inputRows(host, useIn(host), lookup);

    expect(strict?.value).toMatchObject({ control: "select", options: ["true", "false"] });
    expect(size?.value).toMatchObject({ control: "select", options: ["small", "large"] });
  });
});

describe("editedLibrary", () => {
  const savedBefore = hostWith(libraryNode("review", "f-review"));
  const reviewSession: LibrarySession = { ...android, id: "review" };

  it.each([
    ["a rename", (node: LibraryNode) => renamedLibrary(node, "tablet")],
    [
      "a session override",
      (node: LibraryNode) => overriddenLibrary(node, reviewSession, "branch", "mc"),
    ],
  ])(
    "writes the bound inputs when %s is the first edit of a node saved before inputs existed",
    (_, edit) => {
      expect(
        editedLibrary(savedBefore, useIn(savedBefore), lookup, (_flow, use) => edit(use)).settings
          .inputs,
      ).toEqual({ strict: { kind: "variable", name: "strict" } });
    },
  );

  it("keeps the inputs a node already records", () => {
    const host = hostWith(libraryNode("review", "f-review", { inputs: {} }));

    expect(
      editedLibrary(host, useIn(host), lookup, (_flow, use) => renamedLibrary(use, "tablet"))
        .settings.inputs,
    ).toEqual({});
  });
});

describe("withInputSource and withInputValue", () => {
  it("writes the full inputs record when a node saved before inputs existed is first edited", () => {
    const host = hostWith(libraryNode("review", "f-review"));

    expect(
      withInputSource(host, useIn(host), lookup, "size", "variable:sizing").settings.inputs,
    ).toEqual({
      strict: { kind: "variable", name: "strict" },
      size: { kind: "variable", name: "sizing" },
    });
  });

  it("starts a fixed value from the input's default", () => {
    const host = hostWith(libraryNode("review", "f-review", { inputs: {} }));

    expect(withInputSource(host, useIn(host), lookup, "tone", "value").settings.inputs).toEqual({
      tone: { kind: "value", value: "short" },
    });
  });

  it("removes the assignment when the source becomes Not set", () => {
    const host = hostWith(
      libraryNode("review", "f-review", {
        inputs: {
          strict: { kind: "variable", name: "strict" },
          tone: { kind: "value", value: "long" },
        },
      }),
    );

    expect(withInputSource(host, useIn(host), lookup, "strict", "not-set").settings.inputs).toEqual(
      { tone: { kind: "value", value: "long" } },
    );
  });

  it("changes a fixed value and drops inputs the library no longer declares", () => {
    const host = hostWith(
      libraryNode("review", "f-review", {
        inputs: {
          tone: { kind: "value", value: "long" },
          gone: { kind: "value", value: "x" },
        },
      }),
    );

    expect(withInputValue(host, useIn(host), lookup, "tone", "brief").settings.inputs).toEqual({
      tone: { kind: "value", value: "brief" },
    });
  });

  it("leaves the node's other settings as they were", () => {
    const host = hostWith(
      libraryNode("review", "f-review", {
        inputs: {},
        overrides: { android: { branch: "mc" } },
        outputs: { verdict: "mine" },
      }),
    );
    const before = useIn(host);

    const after = withInputValue(host, before, lookup, "tone", "brief");

    expect({ ...after, settings: { ...after.settings, inputs: {} } }).toEqual(before);
  });
});

describe("outputRows and withOutputName", () => {
  it("names each Output here as its library name, or the next free one", () => {
    const host = hostWith(
      libraryNode("first", "f-review", { inputs: {}, outputs: { verdict: "verdict", ok: "ok" } }),
      libraryNode("review", "f-review", { inputs: {} }),
    );

    expect(outputRows(host, useIn(host), lookup)).toEqual([
      { name: "verdict", here: "verdict-2" },
      { name: "ok", here: "ok-2" },
    ]);
  });

  it("shows a stored name as it is", () => {
    const host = hostWith(libraryNode("review", "f-review", { outputs: { verdict: "final" } }));

    expect(outputRows(host, useIn(host), lookup)[0]).toEqual({ name: "verdict", here: "final" });
  });

  it("writes the full outputs record, dropping outputs the library no longer declares", () => {
    const host = hostWith(
      libraryNode("review", "f-review", { inputs: {}, outputs: { gone: "gone" } }),
    );

    expect(withOutputName(host, useIn(host), lookup, "verdict", "final").settings.outputs).toEqual({
      verdict: "final",
      ok: "ok",
    });
  });
});
