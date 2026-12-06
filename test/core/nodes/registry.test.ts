import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FlowSettings, NodeType, Port, type Node } from "../../../src/core/flow/schema.js";
import { settings as agent } from "../../../src/core/nodes/agent/settings.js";
import { settings as branch } from "../../../src/core/nodes/branch/settings.js";
import { settings as fork } from "../../../src/core/nodes/fork/settings.js";
import { settings as gate } from "../../../src/core/nodes/gate/settings.js";
import { settings as join } from "../../../src/core/nodes/join/settings.js";
import { settings as library } from "../../../src/core/nodes/library/settings.js";
import { settings as loop } from "../../../src/core/nodes/loop/settings.js";
import { settings as output } from "../../../src/core/nodes/output/settings.js";
import { portsOf, registry } from "../../../src/core/nodes/registry.js";
import { settings as trigger } from "../../../src/core/nodes/trigger/settings.js";
import { flowSettings } from "../../fixtures/flow-builders.js";

const nodesDir = fileURLToPath(new URL("../../../src/core/nodes/", import.meta.url));
const folderSettings = {
  agent,
  gate,
  loop,
  trigger,
  output,
  fork,
  join,
  branch,
  library,
};
const entries: Partial<Record<string, { settings: unknown; ports: unknown }>> = registry;

describe("node registry", () => {
  it("matches the type enum and the node folders", () => {
    const folders = readdirSync(nodesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const types = [...NodeType.options].sort();
    expect(Object.keys(registry).sort()).toEqual(types);
    expect(folders.sort()).toEqual(types);
  });

  it.each(["prompt", "script", "foreach", "ask", "hardstop"])("has no %s entry", (type) => {
    expect(Object.keys(registry)).not.toContain(type);
  });

  it("gives the Gate a stop choice, a condition and an instruction, and nothing it produces", () => {
    expect(Object.keys(registry.gate.settings.shape)).toEqual([
      "stopWhen",
      "condition",
      "instruction",
    ]);
  });

  it.each(NodeType.options)("lists %s with its folder's settings and valid ports", (type) => {
    const entry = entries[type];
    expect(z.array(Port).safeParse(entry?.ports).success).toBe(true);
    expect(entry?.settings).toBe(folderSettings[type]);
  });

  it.each(NodeType.options)("gives %s Then ports only, none named file-in or file-out", (type) => {
    const ports = entries[type]?.ports as Port[];
    expect(ports.filter((port) => port.kind !== "then")).toEqual([]);
    expect(ports.map((port) => port.name)).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^file-(in|out)$/)]),
    );
  });

  it.each(NodeType.options.filter((type) => type !== "branch"))(
    "looks up %s's registry ports whatever variables are declared",
    (type) => {
      const node = { id: "n", label: "n", position: { x: 0, y: 0 }, type, settings: {} } as Node;
      const declared = FlowSettings.parse({
        ...flowSettings,
        variables: [{ name: "kind", type: "enum", options: ["bug"], mode: "mandatory" }],
      });
      expect(portsOf(node, declared)).toEqual(registry[type].ports);
    },
  );

  it.each(NodeType.options)("names every %s port once", (type) => {
    const ports = entries[type]?.ports as Port[];
    expect(new Set(ports.map((port) => port.name)).size).toBe(ports.length);
  });
});
