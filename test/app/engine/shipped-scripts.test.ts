import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import forgeConfig from "../../../forge.config.js";
import engineConfig from "../../../vite.engine.config.js";

type BuildEntry = { entry: string; config: string; target: string };

const forgeBuilds = (): BuildEntry[] =>
  forgeConfig.plugins.flatMap((plugin) => {
    const build = (plugin as { config?: { build?: BuildEntry[] } }).config?.build;
    return build ?? [];
  });

const engineEntries = (): string[] => {
  const entry = engineConfig.build?.lib === false ? undefined : engineConfig.build?.lib?.entry;
  return typeof entry === "object" && !Array.isArray(entry) ? Object.keys(entry) : [];
};

const builtNames = (): string[] => [
  ...forgeBuilds()
    .filter((build) => build.target === "main")
    .map((build) => basename(build.entry, ".ts")),
  ...engineEntries(),
];

const scriptsTheEngineReads = (): string[] => {
  const source = readFileSync(
    new URL("../../../src/app/engine/engine.ts", import.meta.url),
    "utf8",
  );
  return [...source.matchAll(/join\(__dirname, "([\w-]+)\.cjs"\)/g)].map((match) => match[1] ?? "");
};

describe("scripts shipped beside the engine", () => {
  it("builds the workspace-run script as a main-process entry, as the run-log script is", () => {
    expect(forgeBuilds()).toContainEqual({
      entry: "bin/flowdeck-workspace-run.ts",
      config: "vite.node.config.ts",
      target: "main",
    });
  });

  it("builds every .cjs script the engine reads from its own folder", () => {
    const read = scriptsTheEngineReads();

    expect(read).toEqual(expect.arrayContaining(["flowdeck-run-log", "flowdeck-workspace-run"]));
    expect(read.filter((name) => !builtNames().includes(name))).toEqual([]);
  });
});
