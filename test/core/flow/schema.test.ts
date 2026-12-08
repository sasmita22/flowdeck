import { describe, expect, it } from "vitest";
import {
  Flow,
  FlowParseError,
  FlowSettings,
  NodeType,
  parseFlow,
  Wire,
  WireKind,
} from "../../../src/core/flow/schema.js";
import { Variable } from "../../../src/core/flow/variables.js";
import { agent, fileWire, thenWire } from "../../fixtures/flow-builders.js";

const workspace = { id: "workspace-1", kind: "workspace", model: "sonnet", nodes: [] };

const sessionContainer = (overrides: Record<string, unknown> = {}) => ({
  id: "session-1",
  kind: "session",
  name: "main",
  repo: "/tmp/repo",
  branch: "main",
  model: "sonnet",
  nodes: ["p"],
  ...overrides,
});

const withInferred = (flow: ReturnType<typeof flowWith>, variables: unknown[] = []) => ({
  ...flow,
  settings: { ...(flow.settings as typeof settings), variables },
});

const settings = { buildModel: "opus", permissionMode: "acceptEdits" };

const agentNode = {
  id: "p",
  label: "P",
  position: { x: 0, y: 0 },
  type: "agent",
  settings: { instructions: "Hi", model: "sonnet" },
};

const triggerNode = (settings: Record<string, unknown>) => ({
  id: "start",
  label: "Start",
  position: { x: 0, y: 0 },
  type: "trigger",
  settings,
});

const branchNode = (settings: Record<string, unknown>) => ({
  id: "b",
  label: "E2E?",
  position: { x: 0, y: 0 },
  type: "branch",
  settings,
});

const flowWith = (overrides: Record<string, unknown>) => ({
  nodes: [agentNode],
  wires: [],
  containers: [workspace, sessionContainer()],
  settings,
  ...overrides,
});

function parseError(input: unknown): FlowParseError {
  try {
    parseFlow(input);
  } catch (error) {
    expect(error).toBeInstanceOf(FlowParseError);
    return error as FlowParseError;
  }
  expect.fail("parseFlow accepted an invalid flow");
}

describe("parseFlow", () => {
  it("parses a minimal flow with a workspace and a session container", () => {
    const flow = flowWith({});

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("keeps the blueprint's build model and permission mode", () => {
    expect(parseFlow(flowWith({})).settings).toEqual({
      buildModel: "opus",
      permissionMode: "acceptEdits",
      variables: [],
    });
  });

  it("keeps the blueprint's declared variables", () => {
    const variables = [
      { name: "isSimple", type: "true/false", options: [], mode: "mandatory", role: "internal" },
      {
        name: "size",
        type: "enum",
        options: ["small", "large"],
        mode: "optional",
        default: "small",
        role: "internal",
      },
    ];

    expect(
      parseFlow(flowWith({ settings: { ...settings, variables } })).settings.variables,
    ).toEqual(variables);
  });

  it("parses blueprint settings without variables", () => {
    expect(FlowSettings.safeParse(settings).success).toBe(true);
  });

  it("refuses a flow with no settings at its path", () => {
    expect(
      parseError(flowWith({ settings: undefined })).issues.map((issue) => issue.path),
    ).toContainEqual(["settings"]);
  });

  it("keeps one workspace and two session containers with every field", () => {
    const containers = [
      { ...workspace, model: "opus", nodes: ["workspace-1-start", "workspace-1-stop"] },
      sessionContainer({ nodes: ["p", "q"] }),
      sessionContainer({
        id: "session-2",
        name: "review",
        repo: "/r/shop",
        branch: "dev",
        model: "haiku",
        nodes: ["r"],
      }),
    ];

    expect(parseFlow(flowWith({ containers })).containers).toEqual(containers);
  });

  it("parses a session container with no repo, leaving the empty repo to validation", () => {
    const containers = [sessionContainer({ repo: "" })];

    expect(parseFlow(flowWith({ containers })).containers).toEqual(containers);
  });

  it("refuses a flow with a session and no containers", () => {
    const old = flowWith({
      containers: undefined,
      session: { name: "main", buildConfig: { repo: "/r", base: "main" }, model: "sonnet" },
    });

    expect(parseError(old).issues.map((issue) => issue.path)).toContainEqual(["containers"]);
  });

  it("refuses a container of an unknown kind at its path", () => {
    const containers = [{ ...workspace, kind: "group" }];

    expect(
      parseError(flowWith({ containers })).issues.map((issue) => issue.path.slice(0, 2)),
    ).toContainEqual(["containers", 0]);
  });

  it("parses a Trigger with no inputs or flags", () => {
    const flow = flowWith({ nodes: [triggerNode({}), agentNode] });

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("caps a loop at 3 rounds when it names no cap", () => {
    const loop = {
      id: "l",
      label: "L",
      position: { x: 0, y: 0 },
      type: "loop",
      settings: { condition: "tests pass", onCap: "fail" },
    };
    const parsed = parseFlow(flowWith({ nodes: [agentNode, loop] }));
    expect(parsed.nodes[1]?.settings).toEqual({ condition: "tests pass", cap: 3, onCap: "fail" });
  });

  it("names the field path of a bad loop cap", () => {
    const loop = {
      id: "l",
      label: "L",
      position: { x: 0, y: 0 },
      type: "loop",
      settings: { condition: "tests pass", cap: "three" },
    };
    const error = parseError(flowWith({ nodes: [agentNode, loop] }));
    expect(error.issues.map((issue) => issue.path)).toContainEqual(["nodes", 1, "settings", "cap"]);
    expect(error.message).toContain("settings.cap");
  });

  it("rejects an unknown node type at the node's path", () => {
    const error = parseError(flowWith({ nodes: [{ ...agentNode, type: "banana" }] }));
    expect(error.issues.map((issue) => issue.path.slice(0, 2))).toContainEqual(["nodes", 0]);
  });

  it("has Then and Event wires only", () => {
    expect(WireKind.options).toEqual(["then", "event"]);
  });

  it("refuses a File wire", () => {
    const wire = {
      kind: "file",
      file: "plan.md",
      from: { node: "p", port: "file-out" },
      to: { node: "q", port: "file-in" },
    };
    expect(Wire.safeParse(wire).success).toBe(false);
  });

  it("parses a fork and a join", () => {
    const fork = {
      id: "f",
      label: "F",
      position: { x: 0, y: 0 },
      type: "fork",
      settings: {},
    };
    const join = {
      id: "j",
      label: "J",
      position: { x: 0, y: 0 },
      type: "join",
      settings: { wait: "first", onBranchFail: "skip" },
    };
    const flow = flowWith({ nodes: [agentNode, fork, join] });

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("rejects a foreach node with an error at its type that offers no foreach", () => {
    const error = parseError(
      flowWith({ nodes: [{ ...agentNode, type: "foreach", settings: { file: "items.txt" } }] }),
    );

    expect(error.message).toContain("nodes[0].type");
    expect(error.message).not.toContain("foreach");
  });

  it("parses a branch on a variable", () => {
    const flow = flowWith({ nodes: [agentNode, branchNode({ variable: "e2e" })] });

    expect(parseFlow(flow)).toEqual(
      withInferred(flow, [
        { name: "e2e", type: "true/false", options: [], mode: "mandatory", role: "internal" },
      ]),
    );
  });

  it.each([
    ["prompt", { instructions: "Hi" }],
    ["script", { command: "npm" }],
  ])("rejects a %s node at the node's path", (type, settings) => {
    const error = parseError(flowWith({ nodes: [{ ...agentNode, type, settings }] }));
    expect(error.issues.map((issue) => issue.path.slice(0, 2))).toContainEqual(["nodes", 0]);
  });

  it.each([
    ["an Always Gate", { stopWhen: "always", condition: "", instruction: "Check the plan" }],
    ["a Conditional Gate", { stopWhen: "conditional", condition: "tests fail", instruction: "" }],
    [
      "a Conditional Gate with no condition yet",
      { stopWhen: "conditional", condition: "", instruction: "" },
    ],
  ])("parses %s", (_, gateSettings) => {
    const flow = flowWith({
      nodes: [agentNode, { ...agentNode, id: "g", type: "gate", settings: gateSettings }],
    });

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("rejects a Gate with the old settings", () => {
    const error = parseError(
      flowWith({
        nodes: [{ ...agentNode, type: "gate", settings: { shown: "", skippable: true } }],
      }),
    );

    expect(error.issues.map((issue) => issue.path.slice(0, 2))).toContainEqual(["nodes", 0]);
  });

  it.each([
    ["ask", { question: "Pick a colour", options: ["red"] }],
    ["hardstop", { condition: "tests fail", shown: "", locked: true, enabled: true }],
  ])("rejects a removed %s node", (type, settings) => {
    const error = parseError(flowWith({ nodes: [{ ...agentNode, type, settings }] }));

    expect(error.issues.map((issue) => issue.path.slice(0, 2))).toContainEqual(["nodes", 0]);
  });

  it("lists the nine node types", () => {
    expect(NodeType.options).toEqual([
      "agent",
      "gate",
      "loop",
      "trigger",
      "output",
      "fork",
      "join",
      "branch",
      "library",
    ]);
  });
});

describe("parseFlow on a blueprint in the current shape", () => {
  it("parses it unchanged", () => {
    const current = {
      nodes: [
        triggerNode({}),
        branchNode({ variable: "e2e" }),
        agent("plan", {
          settings: {
            instructions: "Fix {{ticket}}",
            produces: [{ variable: "approved", trueIf: "it reads well", falseIf: "it does not" }],
          },
        }),
        agent("build"),
      ],
      wires: [thenWire("plan", "build")],
      containers: [workspace, sessionContainer({ nodes: ["start", "b", "plan", "build"] })],
      settings: {
        ...settings,
        variables: [
          { name: "e2e", type: "true/false", options: [], mode: "mandatory", role: "internal" },
          {
            name: "ticket",
            type: "text",
            options: [],
            mode: "optional",
            default: "FD-1",
            role: "internal",
          },
          {
            name: "approved",
            type: "true/false",
            options: [],
            mode: "mandatory",
            role: "internal",
          },
        ],
      },
    };

    expect(parseFlow(structuredClone(current))).toEqual(current);
  });
});

describe("parseFlow on a blueprint saved before variables were declared", () => {
  const mandatory = (name: string, type: string) => ({
    name,
    type,
    options: [],
    mode: "mandatory",
    role: "internal",
  });
  const usingVariables = (variables?: unknown[]) =>
    flowWith({
      nodes: [
        branchNode({ variable: "e2e" }),
        agent("plan", {
          settings: {
            instructions: "Fix {{ticket}}",
            produces: [{ variable: "approved", trueIf: "it reads well", falseIf: "it does not" }],
          },
        }),
      ],
      containers: [workspace, sessionContainer({ nodes: ["b", "plan"] })],
      settings: variables === undefined ? settings : { ...settings, variables },
    });

  it("infers the declarations when the variables key is absent", () => {
    const variables = parseFlow(usingVariables()).settings.variables ?? [];

    expect([...variables].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      mandatory("approved", "true/false"),
      mandatory("e2e", "true/false"),
      mandatory("ticket", "text"),
    ]);
  });

  it("infers nothing when the blueprint declares no variables", () => {
    expect(parseFlow(usingVariables([])).settings.variables).toEqual([]);
  });

  it("keeps the declared variables as they are, adding none for undeclared uses", () => {
    const declared = [{ name: "e2e", type: "enum", options: ["web", "app"], mode: "mandatory" }];

    expect(parseFlow(usingVariables(declared)).settings.variables).toEqual([
      { ...declared[0], role: "internal" },
    ]);
  });
});

describe("parseFlow on a library saved before inputs were declared", () => {
  const declared = (name: string, role?: string) => ({
    name,
    type: "true/false",
    options: [],
    mode: "mandatory",
    ...(role === undefined ? {} : { role }),
  });
  const library = (variables?: unknown[], containers: unknown[] = []) =>
    flowWith({
      nodes: [
        branchNode({ variable: "strict" }),
        { ...branchNode({ variable: "approved" }), id: "b2" },
        agent("plan", {
          settings: {
            instructions: "Fix {{ticket}}",
            produces: [{ variable: "approved", trueIf: "it reads well", falseIf: "it does not" }],
          },
        }),
      ],
      wires: [thenWire("plan", "b2")],
      containers: [...containers, sessionContainer({ nodes: ["b", "b2", "plan"] })],
      settings: variables === undefined ? settings : { ...settings, variables },
    });
  const unroled = [declared("strict"), declared("approved"), declared("ticket")];
  const roles = (flow: Flow) =>
    Object.fromEntries((flow.settings.variables ?? []).map(({ name, role }) => [name, role]));

  it("makes each declaration a Branch reads and no Agent produces an input, the rest internal", () => {
    expect(roles(parseFlow(library(unroled)))).toEqual({
      strict: "input",
      approved: "internal",
      ticket: "internal",
    });
  });

  it("changes nothing when the upgraded flow is parsed again", () => {
    const upgraded = parseFlow(library(unroled));

    expect(parseFlow(JSON.parse(JSON.stringify(upgraded)))).toEqual(upgraded);
  });

  it("keeps a variable the author set back to internal", () => {
    const upgraded = parseFlow(library(unroled));
    const reverted = {
      ...upgraded,
      settings: {
        ...upgraded.settings,
        variables: (upgraded.settings.variables ?? []).map((variable) => ({
          ...variable,
          role: "internal",
        })),
      },
    };

    expect(roles(parseFlow(JSON.parse(JSON.stringify(reverted))))).toEqual({
      strict: "internal",
      approved: "internal",
      ticket: "internal",
    });
  });

  it("gives a workflow no inputs", () => {
    expect(roles(parseFlow(library(unroled, [workspace])))).toEqual({
      strict: "internal",
      approved: "internal",
      ticket: "internal",
    });
  });

  it("leaves a library alone once any declaration has a role", () => {
    const flow = library([
      declared("strict"),
      declared("approved", "internal"),
      declared("ticket"),
    ]);

    expect(roles(parseFlow(flow))).toEqual({
      strict: "internal",
      approved: "internal",
      ticket: "internal",
    });
  });

  it("infers the declarations first when the variables key is absent, then marks the inputs", () => {
    const parsed = parseFlow(library());

    expect(parsed.settings.variables?.map(({ name }) => name).sort()).toEqual([
      "approved",
      "strict",
      "ticket",
    ]);
    expect(roles(parsed)).toEqual({ strict: "input", approved: "internal", ticket: "internal" });
  });
});

describe("parseFlow on a library saved with role output variables", () => {
  const verdict = {
    name: "verdict",
    type: "enum",
    options: ["pass", "fail"],
    mode: "optional",
    default: "pass",
  };
  const library = (variables: unknown[], outputs?: unknown[]) =>
    flowWith({
      settings: {
        ...settings,
        variables,
        ...(outputs === undefined ? {} : { outputs }),
      },
    });

  it("makes the variable internal and sources an Output of its name from it", () => {
    const parsed = parseFlow(library([{ ...verdict, role: "output" }]));

    expect(parsed.settings.variables).toEqual([{ ...verdict, role: "internal" }]);
    expect(parsed.settings.outputs).toEqual([{ name: "verdict", source: "verdict" }]);
  });

  it("changes nothing when the upgraded flow is parsed again", () => {
    const upgraded = parseFlow(library([{ ...verdict, role: "output" }]));

    expect(parseFlow(JSON.parse(JSON.stringify(upgraded)))).toEqual(upgraded);
  });

  it("appends to the Outputs already there without repeating one", () => {
    const parsed = parseFlow(
      library(
        [
          { ...verdict, role: "output" },
          { name: "note", type: "text", options: [], mode: "mandatory", role: "output" },
        ],
        [
          { name: "verdict", source: "verdict" },
          { name: "summary", source: "note" },
        ],
      ),
    );

    expect(parsed.settings.outputs).toEqual([
      { name: "verdict", source: "verdict" },
      { name: "summary", source: "note" },
      { name: "note", source: "note" },
    ]);
  });

  it("adds no outputs key when no variable has role output", () => {
    const parsed = parseFlow(library([{ ...verdict, role: "internal" }]));

    expect(parsed.settings).not.toHaveProperty("outputs");
  });

  it("keeps the Outputs a flow already has", () => {
    const parsed = parseFlow(
      library([{ ...verdict, role: "internal" }], [{ name: "final", source: "verdict" }]),
    );

    expect(parsed.settings.outputs).toEqual([{ name: "final", source: "verdict" }]);
  });

  it("refuses a variable with role output outside the upgrade", () => {
    expect(Variable.safeParse({ ...verdict, role: "output" }).success).toBe(false);
  });
});

describe("parseFlow on a blueprint in an old shape", () => {
  const refusedAt = (input: unknown) =>
    parseError(input).issues.map((issue) => issue.path.slice(0, 2));

  it("refuses a File wire instead of turning it into Agent files", () => {
    const old = flowWith({
      nodes: [agent("plan"), agent("build")],
      wires: [thenWire("plan", "build"), fileWire("plan", "build", "plan.md")],
    });

    expect(refusedAt(old)).toContainEqual(["wires", 1]);
  });
});

describe("notes", () => {
  const note = {
    id: "n1",
    text: "Explains the flow",
    position: { x: 10, y: 20 },
    size: { width: 200, height: 120 },
  };

  it("keeps a flow's notes exactly", () => {
    const flow = flowWith({ notes: [note] });

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("adds no notes key to a flow without notes", () => {
    expect(parseFlow(flowWith({}))).not.toHaveProperty("notes");
  });

  it("keeps an empty note text", () => {
    expect(parseFlow(flowWith({ notes: [{ ...note, text: "" }] })).notes?.[0]?.text).toBe("");
  });

  it.each([
    ["an empty id", { ...note, id: "" }, ["notes", 0, "id"]],
    ["a zero width", { ...note, size: { width: 0, height: 120 } }, ["notes", 0, "size", "width"]],
    ["no position", { id: "n1", text: "", size: note.size }, ["notes", 0, "position"]],
  ])("rejects a note with %s at its path", (_name, bad, path) => {
    expect(parseError(flowWith({ notes: [bad] })).issues[0]?.path).toEqual(path);
  });
});

describe("connections", () => {
  const connection = { id: "c1", between: ["s-android", "s-ios"] };

  it("keeps a flow's connections exactly", () => {
    const flow = flowWith({ connections: [connection] });

    expect(parseFlow(flow)).toEqual(withInferred(flow));
  });

  it("adds no connections key to a flow without connections", () => {
    expect(parseFlow(flowWith({}))).not.toHaveProperty("connections");
  });

  it.each([
    ["no id", { between: connection.between }, ["connections", 0, "id"]],
    ["one end", { id: "c1", between: ["s-android"] }, ["connections", 0, "between"]],
    ["three ends", { id: "c1", between: ["a", "b", "c"] }, ["connections", 0, "between"]],
    ["a number end", { id: "c1", between: ["s-android", 2] }, ["connections", 0, "between", 1]],
  ])("rejects a connection with %s at its path", (_name, bad, path) => {
    expect(parseError(flowWith({ connections: [bad] })).issues[0]?.path).toEqual(path);
  });
});
