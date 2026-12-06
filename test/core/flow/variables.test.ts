import { describe, expect, it } from "vitest";
import {
  libraryLookup,
  unknownLibraries,
  type LibraryLookup,
} from "../../../src/core/flow/libraries.js";
import {
  blueprintVariables,
  fillVariables,
  inferredVariables,
  isVariableName,
  referencedVariables,
  typedValue,
  Variable,
} from "../../../src/core/flow/variables.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  fork,
  join,
  onMainFlow,
  output,
  thenWire,
  trigger,
  sessionContainer,
  wire,
  workspaceContainer,
} from "../../fixtures/flow-builders.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";

const instructed = (id: string, instructions: string) => agent(id, { settings: { instructions } });

describe("referencedVariables", () => {
  it("returns each distinct name once, in the order first used", () => {
    expect(referencedVariables("Fix {{ticket}} and {{ticket}} {{ x }}")).toEqual(["ticket", "x"]);
  });

  it("returns a dotted library name whole", () => {
    expect(referencedVariables("Fix {{android-app.ticket}} and {{ a.b.c }}")).toEqual([
      "android-app.ticket",
      "a.b.c",
    ]);
  });

  it("returns nothing for text without a variable", () => {
    expect(referencedVariables("Implement the plan.")).toEqual([]);
  });
});

describe("fillVariables", () => {
  it("puts a text value in place of its name", () => {
    expect(fillVariables("Fix {{ticket}}", { ticket: "FD-99" })).toBe("Fix FD-99");
  });

  it("fills a name written with spaces inside the braces", () => {
    expect(fillVariables("Fix {{ ticket }}", { ticket: "FD-99" })).toBe("Fix FD-99");
  });

  it("fills a dotted library name with its own value, not the host's", () => {
    expect(
      fillVariables("{{ticket}} / {{android-app.ticket}}", {
        ticket: "FD-1",
        "android-app.ticket": "FD-2",
      }),
    ).toBe("FD-1 / FD-2");
  });

  it.each([
    [true, "Run e2e: true"],
    [false, "Run e2e: false"],
  ])("fills the yes/no value %j as %j", (value, filled) => {
    expect(fillVariables("Run e2e: {{e2e}}", { e2e: value })).toBe(filled);
  });
});

describe("isVariableName", () => {
  it.each(["proceed-e2e", "ticket", "step_2", "A1", "a.b", "android-app.e2e-tests.isFullScan"])(
    "accepts %j",
    (name) => {
      expect(isVariableName(name)).toBe(true);
    },
  );

  it.each(["-x", "a b", "", "_x", "{{x}}", ".a", "a.", "a..b", "a.-b", "a. b"])(
    "rejects %j",
    (name) => {
      expect(isVariableName(name)).toBe(false);
    },
  );
});

const producing = (id: string, ...names: string[]) =>
  agent(id, {
    settings: {
      produces: names.map((variable) => ({ variable, trueIf: "it holds", falseIf: "it does not" })),
    },
  });

const analysed = (flow: Flow) => blueprintVariables(flow, unknownLibraries);

const ownedOf = (flow: Flow) => analysed(flow).owned;

describe("blueprintVariables", () => {
  it("lists each Branch variable once, even when two Branches share it", () => {
    const flow = onMainFlow(
      [branch("first", "approved"), branch("second", "approved"), branch("third", "docs")],
      [wire("first", "yes", "second", "in"), wire("second", "yes", "third", "in")],
    );

    expect(ownedOf(flow).map(({ name }) => name)).toEqual(["approved", "docs"]);
  });

  it("calls a variable defined by the Agent wired before its Branch, naming that Agent", () => {
    const reviewer = { ...producing("review", "approved"), label: "Reviewer" };
    const flow = onMainFlow(
      [reviewer, branch("decide", "approved")],
      [thenWire("review", "decide")],
    );

    expect(ownedOf(flow)).toEqual([{ name: "approved", definedBy: ["Reviewer"] }]);
  });

  it("names only the producers that run before the Branch", () => {
    const flow = onMainFlow(
      [
        producing("review", "approved"),
        branch("decide", "approved"),
        producing("recheck", "approved"),
      ],
      [thenWire("review", "decide"), wire("decide", "yes", "recheck", "in")],
    );

    expect(ownedOf(flow)).toEqual([{ name: "approved", definedBy: ["review"] }]);
  });

  it("calls a variable not defined when its only producer runs after the Branch", () => {
    const flow = onMainFlow(
      [branch("decide", "approved"), producing("review", "approved")],
      [wire("decide", "yes", "review", "in")],
    );

    expect(ownedOf(flow)).toEqual([{ name: "approved" }]);
  });

  it.each<[string, () => Flow]>([
    [
      "an earlier Branch",
      () =>
        onMainFlow(
          [branch("first", "ready"), producing("review", "approved"), branch("decide", "approved")],
          [
            wire("first", "yes", "review", "in"),
            thenWire("review", "decide"),
            wire("first", "no", "decide", "in"),
          ],
        ),
    ],
    [
      "a Fork",
      () =>
        onMainFlow(
          [
            fork("split"),
            producing("review", "approved"),
            agent("lint"),
            join("meet"),
            branch("decide", "approved"),
          ],
          [
            thenWire("split", "review"),
            thenWire("split", "lint"),
            thenWire("review", "meet"),
            thenWire("lint", "meet"),
            thenWire("meet", "decide"),
          ],
        ),
    ],
  ])("calls a variable not defined when its producer is on only one side of %s", (_, built) => {
    expect(ownedOf(built()).find(({ name }) => name === "approved")).toEqual({ name: "approved" });
  });

  it("calls the variable not defined once its produce row is removed", () => {
    const flow = onMainFlow(
      [agent("review"), branch("decide", "approved")],
      [thenWire("review", "decide")],
    );

    expect(ownedOf(flow)).toEqual([{ name: "approved" }]);
  });

  it("calls the variable not defined once the wire from its producer to the Branch is removed", () => {
    const flow = onMainFlow([producing("review", "approved"), branch("decide", "approved")], []);

    expect(ownedOf(flow)).toEqual([{ name: "approved" }]);
  });

  it("calls a shared variable not defined when its producer runs before only one of its Branches", () => {
    const flow = onMainFlow(
      [branch("first", "approved"), producing("review", "approved"), branch("second", "approved")],
      [wire("first", "yes", "review", "in"), thenWire("review", "second")],
    );

    expect(ownedOf(flow)).toEqual([{ name: "approved" }]);
  });

  it("counts the Start inside the Branch's container as where its paths begin", () => {
    const inside = flow(
      [
        trigger("canvas-start"),
        trigger("ws-start"),
        producing("review", "approved"),
        branch("decide", "approved"),
        output("ws-stop"),
        output("canvas-stop"),
      ],
      [
        wire("canvas-start", "out", "workspace-1", "flow-in"),
        thenWire("ws-start", "review"),
        thenWire("review", "decide"),
        wire("decide", "yes", "ws-stop", "in"),
        wire("decide", "no", "ws-stop", "in"),
        wire("workspace-1", "flow-out", "canvas-stop", "in"),
      ],
      flowSettings,
      { containers: [workspaceContainer(["ws-start", "review", "decide", "ws-stop"])] },
    );

    expect(ownedOf(inside)).toEqual([{ name: "approved", definedBy: ["review"] }]);
  });

  it("does not count a producer in an earlier container as running before the Branch", () => {
    const apart = flow(
      [
        trigger("canvas-start"),
        trigger("ws-start"),
        producing("review", "approved"),
        output("ws-stop"),
        trigger("s1-start"),
        branch("decide", "approved"),
        output("s1-stop"),
        output("canvas-stop"),
      ],
      [
        wire("canvas-start", "out", "workspace-1", "flow-in"),
        thenWire("ws-start", "review"),
        thenWire("review", "ws-stop"),
        wire("workspace-1", "flow-out", "session-1", "flow-in"),
        thenWire("s1-start", "decide"),
        wire("decide", "yes", "s1-stop", "in"),
        wire("decide", "no", "s1-stop", "in"),
        wire("session-1", "flow-out", "canvas-stop", "in"),
      ],
      flowSettings,
      {
        containers: [
          workspaceContainer(["ws-start", "review", "ws-stop"]),
          sessionContainer(["s1-start", "decide", "s1-stop"]),
        ],
      },
    );

    expect(ownedOf(apart)).toEqual([{ name: "approved" }]);
  });

  it("sends up exactly the variables it does not define", () => {
    const flow = onMainFlow(
      [producing("review", "approved"), branch("decide", "approved"), branch("docs", "docs")],
      [thenWire("review", "decide"), wire("decide", "yes", "docs", "in")],
    );

    expect(analysed(flow).sends).toEqual(["docs"]);
  });
});

const usesLibrary = (id: string, libraryId: string) => ({
  id,
  label: id,
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId, label: id, overrides: {} },
});

const sending =
  (sends: Record<string, string[]>): LibraryLookup =>
  (flowId) =>
    sends[flowId] === undefined
      ? undefined
      : { name: flowId, kind: "node-library", sessions: [], uses: [], sends: sends[flowId] };

const plainLibrary = (members: { id: string }[], wires: unknown[]): Flow =>
  parseFlow({
    nodes: [trigger("canvas-start"), ...members, output("canvas-stop")],
    wires,
    containers: [],
    settings: flowSettings,
  });

describe("blueprintVariables with libraries", () => {
  const lookup = sending({ asks: ["up"], keeps: [] });

  it("owns its own Branch variables and what its libraries send up, never a library's own", () => {
    const host = onMainFlow(
      [branch("decide", "own"), usesLibrary("ask", "asks"), usesLibrary("keep", "keeps")],
      [wire("decide", "yes", "ask", "in"), thenWire("ask", "keep")],
    );

    const { owned, sends } = blueprintVariables(host, lookup);

    expect(owned.map(({ name }) => name)).toEqual(["own", "up"]);
    expect(sends).toEqual(["own", "up"]);
  });

  it("calls a sent-up variable defined by an Agent before the Library node", () => {
    const host = onMainFlow(
      [producing("review", "up"), usesLibrary("ask", "asks")],
      [thenWire("review", "ask")],
    );

    const { owned, sends } = blueprintVariables(host, lookup);

    expect(owned).toEqual([{ name: "up", definedBy: ["review"] }]);
    expect(sends).toEqual([]);
  });

  it("sends a library's variable up again when nothing before the Library node defines it", () => {
    const host = onMainFlow([agent("plan"), usesLibrary("ask", "asks")], [thenWire("plan", "ask")]);

    const { owned, sends } = blueprintVariables(host, lookup);

    expect(owned).toEqual([{ name: "up" }]);
    expect(sends).toEqual(["up"]);
  });

  it("sends a variable up through every level nobody defines it on, and keeps one a level defines", () => {
    const libraries: Record<string, Flow> = {
      leaf: plainLibrary(
        [branch("decide", "approved"), producing("check", "inner"), branch("judge", "inner")],
        [
          thenWire("canvas-start", "decide"),
          wire("decide", "yes", "check", "in"),
          wire("decide", "no", "check", "in"),
          thenWire("check", "judge"),
          wire("judge", "yes", "canvas-stop", "in"),
          wire("judge", "no", "canvas-stop", "in"),
        ],
      ),
      middle: plainLibrary(
        [agent("plan"), usesLibrary("use-leaf", "leaf")],
        [
          thenWire("canvas-start", "plan"),
          thenWire("plan", "use-leaf"),
          thenWire("use-leaf", "canvas-stop"),
        ],
      ),
    };
    const resolve = (flowId: string) => {
      const flow = libraries[flowId];
      return flow === undefined ? undefined : { name: flowId, flow };
    };
    const host = onMainFlow([usesLibrary("use-middle", "middle")], []);

    const { owned, sends } = blueprintVariables(host, libraryLookup(resolve));

    expect(owned).toEqual([{ name: "approved" }]);
    expect(sends).toEqual(["approved"]);
  });
});

describe("Variable", () => {
  const declared = (overrides: Record<string, unknown> = {}) => ({
    name: "isSimple",
    type: "text",
    options: [],
    mode: "optional",
    default: "x",
    ...overrides,
  });

  it.each(["text", "true/false", "enum"])("accepts a %s variable", (type) => {
    expect(Variable.safeParse(declared({ type })).success).toBe(true);
  });

  it.each(["yes-no", "number", ""])("rejects a variable of type %j", (type) => {
    expect(Variable.safeParse(declared({ type })).success).toBe(false);
  });

  it("rejects a mode other than mandatory or optional", () => {
    expect(Variable.safeParse(declared({ mode: "required" })).success).toBe(false);
  });

  it("drops the default of a mandatory variable", () => {
    const parsed = Variable.parse(declared({ mode: "mandatory", default: "x" }));

    expect(parsed).not.toHaveProperty("default");
    expect(parsed.mode).toBe("mandatory");
  });

  it("keeps the default of an optional variable", () => {
    expect(Variable.parse(declared({ default: "x" })).default).toBe("x");
  });
});

describe("typedValue", () => {
  const variable = (type: string, options: string[] = []) =>
    Variable.parse({ name: "v", type, options, mode: "mandatory" });

  it.each([
    ["true", true],
    ["false", false],
  ])("gives a true/false variable the boolean for %j", (raw, value) => {
    expect(typedValue(variable("true/false"), raw)).toBe(value);
  });

  it("gives a text variable the text, even when it reads true", () => {
    expect(typedValue(variable("text"), "true")).toBe("true");
  });

  it("gives an enum variable the option as text", () => {
    expect(typedValue(variable("enum", ["small", "large"]), "large")).toBe("large");
  });
});

describe("inferredVariables", () => {
  const declaring = (nodes: unknown[]) => flow(nodes, [], { ...flowSettings, variables: [] });
  const producing = (id: string, variable: string, instructions = "Review") =>
    agent(id, {
      settings: {
        instructions,
        produces: [{ variable, trueIf: "it holds", falseIf: "it does not" }],
      },
    });
  const mandatory = (name: string, type: string) => ({
    name,
    type,
    options: [],
    mode: "mandatory",
  });
  const byName = (variables: readonly { name: string }[]) =>
    [...variables].sort((a, b) => a.name.localeCompare(b.name));

  it("infers a Mandatory true/false variable from a Branch's variable", () => {
    expect(inferredVariables(declaring([branch("decide", "ship")]))).toEqual([
      mandatory("ship", "true/false"),
    ]);
  });

  it("infers a Mandatory true/false variable from a produced name", () => {
    expect(inferredVariables(declaring([producing("review", "approved")]))).toEqual([
      mandatory("approved", "true/false"),
    ]);
  });

  it("infers a Mandatory text variable from a reference in an Agent's instructions", () => {
    expect(inferredVariables(declaring([instructed("plan", "Plan {{ticket}}.")]))).toEqual([
      mandatory("ticket", "text"),
    ]);
  });

  it("infers true/false for a name used both as a Branch variable and in instructions", () => {
    const inferred = inferredVariables(
      declaring([
        branch("decide", "ship"),
        instructed("plan", "Ship is {{ship}}, fix {{ticket}}."),
      ]),
    );

    expect(byName(inferred)).toEqual([
      mandatory("ship", "true/false"),
      mandatory("ticket", "text"),
    ]);
  });

  it("infers true/false for a produced name an Agent also references", () => {
    const inferred = inferredVariables(
      declaring([producing("review", "approved"), instructed("report", "Approved: {{approved}}")]),
    );

    expect(inferred).toEqual([mandatory("approved", "true/false")]);
  });

  it("declares a name once however many nodes use it", () => {
    const inferred = inferredVariables(
      declaring([
        branch("first", "ship"),
        branch("second", "ship"),
        producing("review", "ship"),
        instructed("plan", "{{ticket}}"),
        instructed("build", "{{ ticket }}"),
      ]),
    );

    expect(byName(inferred)).toEqual([
      mandatory("ship", "true/false"),
      mandatory("ticket", "text"),
    ]);
  });

  it("infers nothing from a Branch with no variable picked", () => {
    expect(inferredVariables(declaring([branch("decide", "")]))).toEqual([]);
  });

  it("infers nothing from a blueprint that uses no variables", () => {
    expect(inferredVariables(declaring([agent("build")]))).toEqual([]);
  });
});
