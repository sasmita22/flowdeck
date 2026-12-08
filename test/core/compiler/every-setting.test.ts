import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { emit } from "../../../src/core/compiler/emit.js";
import { lower, type Manifest } from "../../../src/core/compiler/lower.js";
import {
  FlowSettings,
  parseFlow,
  SessionContainer,
  type NodeType,
} from "../../../src/core/flow/schema.js";
import { registry } from "../../../src/core/nodes/registry.js";
import { oneSession } from "../../fixtures/one-session.js";

type Landing =
  | { file: string; shows: string }
  | { manifest: "node"; value: unknown }
  | { manifest: "session"; at: string[]; value: unknown }
  | { manifest: "settings"; value: unknown }
  | { manifest: "outputs"; value: unknown };

const inFile = (file: string, shows: string): Landing => ({ file, shows });
const sessionRoot = "sessions/m-session-name";
const atRunTime = (value: unknown): Landing => ({ manifest: "node", value });

type Lowered = Exclude<NodeType, "library">;

const settings: Record<Lowered, Record<string, [unknown, Landing]>> = {
  agent: {
    instructions: [
      "M-agent-instructions",
      inFile(`${sessionRoot}/plugin/agents/label-agent.md`, "M-agent-instructions"),
    ],
    model: [
      "M-agent-model",
      inFile(`${sessionRoot}/plugin/agents/label-agent.md`, "M-agent-model"),
    ],
    produces: [
      [{ variable: "M-variable", trueIf: "M-agent-true-if", falseIf: "M-agent-false-if" }],
      inFile(
        `${sessionRoot}/plugin/skills/run/SKILL.md`,
        "M-agent-true-if, false if M-agent-false-if",
      ),
    ],
  },
  gate: {
    stopWhen: ["conditional", atRunTime("conditional")],
    condition: ["M-gate-condition", atRunTime("M-gate-condition")],
    instruction: ["M-gate-instruction", atRunTime("M-gate-instruction")],
  },
  loop: {
    condition: ["M-loop-condition", atRunTime("M-loop-condition")],
    cap: [73, atRunTime(73)],
    onCap: ["ask", atRunTime("ask")],
  },
  trigger: {},
  output: {
    name: ["M-output-name", { manifest: "outputs", value: "M-output-name" }],
    type: ["M-output-type", { manifest: "outputs", value: "M-output-type" }],
  },
  fork: {},
  join: {
    wait: ["first", atRunTime("first")],
    onBranchFail: ["skip", atRunTime("skip")],
  },
  branch: {
    variable: ["M-variable", atRunTime("M-variable")],
  },
};

const inSession = (at: string[], value: unknown): Landing => ({ manifest: "session", at, value });

const session: Record<string, [unknown, Landing]> = {
  name: ["M-session-name", inSession(["name"], "M-session-name")],
  repo: ["/M-session-repo", inSession(["repo"], "/M-session-repo")],
  branch: ["M-session-branch", inSession(["base"], "M-session-branch")],
  model: ["M-session-model", inSession(["model"], "M-session-model")],
};

const containerKeys = ["id", "kind", "nodes"];

const blueprintSettings: Record<string, [unknown, Landing]> = {
  buildModel: ["M-build-model", { manifest: "settings", value: "M-build-model" }],
  permissionMode: [
    "M-permission-mode",
    inFile(`${sessionRoot}/settings.json`, "M-permission-mode"),
  ],
  variables: [
    [{ name: "M-variable", type: "true/false", options: [], mode: "mandatory" }],
    {
      manifest: "settings",
      value: [
        {
          name: "M-variable",
          type: "true/false",
          options: [],
          mode: "mandatory",
          role: "internal",
        },
      ],
    },
  ],
  outputs: [
    [{ name: "M-output", source: "M-variable" }],
    { manifest: "settings", value: [{ name: "M-output", source: "M-variable" }] },
  ],
};

const idOf: Record<Lowered, string> = {
  agent: "a",
  gate: "g",
  loop: "l",
  trigger: "t",
  output: "o",
  fork: "f",
  join: "j",
  branch: "b",
};

const valuesOf = (entries: Record<string, [unknown, Landing]>) =>
  Object.fromEntries(Object.entries(entries).map(([field, [value]]) => [field, value]));

const everyNode = () =>
  parseFlow({
    nodes: Object.entries(settings).map(([type, fields]) => ({
      id: idOf[type as Lowered],
      type,
      label: `label-${type}`,
      position: { x: 0, y: 0 },
      settings: valuesOf(fields),
    })),
    wires: [],
    containers: [
      { id: "workspace-1", kind: "workspace", model: "sonnet", nodes: [] },
      {
        id: "session-1",
        kind: "session",
        ...valuesOf(session),
        nodes: Object.values(idOf),
      },
    ],
    settings: valuesOf(blueprintSettings),
  });

const builtFiles = () => {
  const target = {
    repo: "/M-build-repo",
    base: "M-build-base",
    branch: "flowdeck/M-build",
    branchCreated: true,
    runLogScript: "flowdeck-run-log",
    workspaceRunScript: "flowdeck-workspace-run",
    workspace: "/M-build-workspace",
  };
  const files = emit(
    lower(everyNode(), {
      name: "M-build",
      workspace: target.workspace,
    }),
    target,
  );
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const manifest = JSON.parse(byPath.get("manifest.json") ?? "{}") as Manifest;
  return { byPath, manifest };
};

const fieldsOf = (schema: z.ZodType) => Object.keys((schema as z.ZodObject).shape);

const landed = (
  { byPath, manifest }: ReturnType<typeof builtFiles>,
  landing: Landing,
  type: NodeType | "session" | "settings",
  field: string,
) => {
  if ("file" in landing) {
    expect(byPath.get(landing.file) ?? "", `${type}.${field} in ${landing.file}`).toContain(
      landing.shows,
    );
    return;
  }
  switch (landing.manifest) {
    case "node": {
      const node = oneSession(manifest).nodes.find((each) => each.id === idOf[type as Lowered]);
      expect((node?.settings as Record<string, unknown>)[field], `${type}.${field}`).toEqual(
        landing.value,
      );
      return;
    }
    case "session": {
      const value = landing.at.reduce<unknown>(
        (inside, key) => (inside as Record<string, unknown> | undefined)?.[key],
        manifest.containers.find((container) => container.kind === "session"),
      );
      expect(value, `session.${field}`).toEqual(landing.value);
      return;
    }
    case "settings":
      expect(
        (manifest as unknown as { settings?: Record<string, unknown> }).settings?.[field],
        `settings.${field}`,
      ).toEqual(landing.value);
      return;
    case "outputs":
      expect(manifest.outputs, `${type}.${field}`).toEqual([
        { node: "o", name: "M-output-name", type: "M-output-type" },
      ]);
      expect(JSON.stringify(manifest.outputs)).toContain(String(landing.value));
  }
};

describe("every setting lands in the build", () => {
  it("covers every field of every node type, of the session container and of the blueprint's settings", () => {
    const lowered = (Object.keys(registry) as NodeType[]).filter(
      (type): type is Lowered => type !== "library",
    );
    for (const type of lowered) {
      expect(Object.keys(settings[type]).sort(), type).toEqual(
        fieldsOf(registry[type].settings).sort(),
      );
    }
    expect(Object.keys(session).sort()).toEqual(
      fieldsOf(SessionContainer)
        .filter((field) => !containerKeys.includes(field))
        .sort(),
    );
    expect(Object.keys(blueprintSettings).sort()).toEqual(fieldsOf(FlowSettings).sort());
  });

  it.each(
    Object.entries(settings).flatMap(([type, fields]) =>
      Object.entries(fields).map(([field, [, landing]]) => [type, field, landing] as const),
    ),
  )("%s.%s", (type, field, landing) => {
    landed(builtFiles(), landing, type as NodeType, field);
  });

  it.each(Object.entries(session).map(([field, [, landing]]) => [field, landing] as const))(
    "session.%s",
    (field, landing) => {
      landed(builtFiles(), landing, "session", field);
    },
  );

  it.each(
    Object.entries(blueprintSettings).map(([field, [, landing]]) => [field, landing] as const),
  )("settings.%s", (field, landing) => {
    landed(builtFiles(), landing, "settings", field);
  });

  it("puts no agent text only in the manifest", () => {
    const { byPath } = builtFiles();
    const claudeFiles = [...byPath]
      .filter(([path]) => path !== "manifest.json")
      .map(([, content]) => content)
      .join("\n");

    for (const marker of ["M-agent-instructions", "M-agent-true-if", "M-agent-false-if"]) {
      expect(claudeFiles).toContain(marker);
    }
  });
});
