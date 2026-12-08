import { z } from "zod";
import { settings as agent } from "../nodes/agent/settings.js";
import { settings as branch } from "../nodes/branch/settings.js";
import { settings as fork } from "../nodes/fork/settings.js";
import { settings as gate } from "../nodes/gate/settings.js";
import { settings as join } from "../nodes/join/settings.js";
import { settings as library } from "../nodes/library/settings.js";
import { settings as loop } from "../nodes/loop/settings.js";
import { settings as output } from "../nodes/output/settings.js";
import { settings as trigger } from "../nodes/trigger/settings.js";
import { isWorkflow } from "./structure.js";
import {
  BlueprintOutput,
  inferredVariables,
  unproducedBranchReads,
  Variable,
} from "./variables.js";

export const NodeType = z.enum([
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

export const WireKind = z.enum(["then", "event"]);

export const Port = z.object({
  name: z.string(),
  direction: z.enum(["in", "out"]),
  kind: WireKind,
});

const Endpoint = z.object({ node: z.string(), port: z.string() });
const wireEnds = { from: Endpoint, to: Endpoint };

export const Wire = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("then"), ...wireEnds }),
  z.object({ kind: z.literal("event"), ...wireEnds }),
]);

export const BuildConfig = z.object({
  repo: z.string().optional(),
  base: z.string().optional(),
});

export const WorkspaceContainer = z.object({
  id: z.string().min(1),
  kind: z.literal("workspace"),
  model: z.string(),
  nodes: z.array(z.string()),
});

export const SessionContainer = z.object({
  id: z.string().min(1),
  kind: z.literal("session"),
  name: z.string(),
  repo: z.string(),
  branch: z.string(),
  model: z.string(),
  nodes: z.array(z.string()),
});

export const FlowContainer = z.discriminatedUnion("kind", [WorkspaceContainer, SessionContainer]);

export const FlowSettings = z.object({
  buildModel: z.string(),
  permissionMode: z.string(),
  variables: z.array(Variable).optional(),
  outputs: z.array(BlueprintOutput).optional(),
});

const NodeBase = z.object({
  id: z.string().min(1),
  label: z.string(),
  position: z.object({ x: z.number(), y: z.number() }),
  parent: z.string().optional(),
});

export const Node = z.discriminatedUnion("type", [
  NodeBase.extend({ type: z.literal("agent"), settings: agent }),
  NodeBase.extend({ type: z.literal("gate"), settings: gate }),
  NodeBase.extend({ type: z.literal("loop"), settings: loop }),
  NodeBase.extend({ type: z.literal("trigger"), settings: trigger }),
  NodeBase.extend({ type: z.literal("output"), settings: output }),
  NodeBase.extend({ type: z.literal("fork"), settings: fork }),
  NodeBase.extend({ type: z.literal("join"), settings: join }),
  NodeBase.extend({ type: z.literal("branch"), settings: branch }),
  NodeBase.extend({ type: z.literal("library"), settings: library }),
]);

export const CanvasNote = z.object({
  id: z.string().min(1),
  text: z.string(),
  position: z.object({ x: z.number(), y: z.number() }),
  size: z.object({ width: z.number().positive(), height: z.number().positive() }),
});

export const Connection = z.object({
  id: z.string(),
  between: z.tuple([z.string(), z.string()]),
});

export const Flow = z.object({
  nodes: z.array(Node),
  wires: z.array(Wire),
  containers: z.array(FlowContainer),
  settings: FlowSettings,
  notes: z.array(CanvasNote).optional(),
  connections: z.array(Connection).optional(),
});

export type NodeType = z.infer<typeof NodeType>;
export type WireKind = z.infer<typeof WireKind>;
export type Port = z.infer<typeof Port>;
export type Wire = z.infer<typeof Wire>;
export type BuildConfig = z.infer<typeof BuildConfig>;
export type WorkspaceContainer = z.infer<typeof WorkspaceContainer>;
export type SessionContainer = z.infer<typeof SessionContainer>;
export type FlowContainer = z.infer<typeof FlowContainer>;
export type FlowSettings = z.infer<typeof FlowSettings>;
export type Node = z.infer<typeof Node>;
export type CanvasNote = z.infer<typeof CanvasNote>;
export type Connection = z.infer<typeof Connection>;
export type Flow = z.infer<typeof Flow>;

export class FlowParseError extends Error {
  readonly issues: z.core.$ZodIssue[];

  constructor(error: z.ZodError) {
    super(z.prettifyError(error));
    this.name = "FlowParseError";
    this.issues = error.issues;
  }
}

export function parseFlow(raw: unknown): Flow {
  const input = withSourcedOutputs(raw);
  const result = Flow.safeParse(input);
  if (!result.success) throw new FlowParseError(result.error);
  const parsed = result.data;
  const flow =
    parsed.settings.variables === undefined
      ? { ...parsed, settings: { ...parsed.settings, variables: inferredVariables(parsed) } }
      : parsed;
  return hasRoles(input) || isWorkflow(flow) ? flow : withLibraryInputs(flow);
}

const RawSettings = z.looseObject({
  settings: z.looseObject({
    variables: z.array(z.looseObject({ name: z.string(), role: z.unknown() })),
    outputs: z.array(z.looseObject({ name: z.string() })).optional(),
  }),
});

function withSourcedOutputs(input: unknown): unknown {
  const raw = RawSettings.safeParse(input).data;
  if (raw === undefined) return input;
  const { variables, outputs } = raw.settings;
  const old = variables.filter(({ role }) => role === "output");
  if (old.length === 0) return input;
  const named = new Set((outputs ?? []).map(({ name }) => name));
  const added = old
    .filter(({ name }) => !named.has(name))
    .map(({ name }) => ({ name, source: name }));
  return {
    ...raw,
    settings: {
      ...raw.settings,
      variables: variables.map((variable) =>
        variable.role === "output" ? { ...variable, role: "internal" } : variable,
      ),
      outputs: [...(outputs ?? []), ...added],
    },
  };
}

const hasRoles = (input: unknown): boolean =>
  z
    .object({ settings: z.object({ variables: z.array(z.looseObject({})) }) })
    .safeParse(input)
    .data?.settings.variables.some((variable) => "role" in variable) ?? false;

function withLibraryInputs(flow: Flow): Flow {
  const inputs = new Set(unproducedBranchReads(flow));
  const variables = flow.settings.variables?.map((variable) =>
    inputs.has(variable.name) ? { ...variable, role: "input" as const } : variable,
  );
  return { ...flow, settings: { ...flow.settings, variables } };
}
