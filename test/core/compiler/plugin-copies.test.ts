import { describe, expect, it } from "vitest";
import { layDown } from "../../../src/core/compiler/build.js";
import type { BuildFile, Manifest } from "../../../src/core/compiler/lower.js";
import { containerRoot, pieceOf } from "../../../src/core/compiler/pieces.js";
import { pluginCopies, pluginCopiesFolder } from "../../../src/core/compiler/plugin-copies.js";
import { agentType } from "../../../src/core/nodes/agent/execute.js";
import { sessionsWorkflow } from "../../fixtures/flow-builders.js";

const flow = () =>
  sessionsWorkflow(
    [
      { name: "main", repo: "/work/repo", branch: "main", members: ["Plan"] },
      { name: "web", repo: "/work/web", branch: "main", members: ["Review"] },
    ],
    { workspace: ["Scout"] },
  );

const laidDown = async () => {
  const result = await layDown(flow(), {
    home: "/fd-home",
    workspace: {
      id: "b-1",
      name: "fix-login",
      repo: "/work/repo",
      base: "main",
      branch: "flowdeck/fix-login",
      branchCreated: true,
      runLogScript: "flowdeck-run-log",
      workspaceRunScript: "flowdeck-workspace-run",
      values: {},
    },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.errors));
  const manifest = JSON.parse(
    result.files.find((file) => file.path === "manifest.json")?.content ?? "",
  ) as Manifest;
  return { files: result.files, containers: manifest.containers };
};

const pluginOf = (container: Manifest["containers"][number]) =>
  `${containerRoot(container)}/plugin/`;

const byPath = (a: BuildFile, b: BuildFile) => (a.path < b.path ? -1 : 1);

describe("pluginCopies", () => {
  it("copies every container plugin file outside hooks byte for byte to .claude/skills/<prefix>/, and nothing else", async () => {
    const { files, containers } = await laidDown();
    expect(containers.map((container) => container.kind)).toEqual([
      "workspace",
      "session",
      "session",
    ]);

    const copies = pluginCopies(files, containers);

    const expected = containers.flatMap((container) =>
      files
        .filter(
          (file) =>
            file.path.startsWith(pluginOf(container)) &&
            !file.path.startsWith(`${pluginOf(container)}hooks/`),
        )
        .map((file) => ({
          path: `${pluginCopiesFolder}/${container.prefix}/${file.path.slice(pluginOf(container).length)}`,
          content: file.content,
        })),
    );
    expect(expected.length).toBeGreaterThan(containers.length);
    expect([...copies].sort(byPath)).toStrictEqual([...expected].sort(byPath));
    for (const copy of copies) {
      const container = containers.find((each) =>
        copy.path.startsWith(`${pluginCopiesFolder}/${each.prefix}/`),
      );
      const source = files.find(
        (file) =>
          container !== undefined &&
          file.path ===
            `${pluginOf(container)}${copy.path.slice(`${pluginCopiesFolder}/${container.prefix}/`.length)}`,
      );
      expect(copy.content === source?.content, copy.path).toBe(true);
    }
  });

  it("uses .claude/skills as its folder", () => {
    expect(pluginCopiesFolder).toBe(".claude/skills");
  });

  it("copies nothing from a plugin's hooks folder", async () => {
    const { files, containers } = await laidDown();
    expect(files.some((file) => file.path.endsWith("/plugin/hooks/hooks.json"))).toBe(true);

    const paths = pluginCopies(files, containers).map((copy) => copy.path);

    expect(paths.filter((path) => path.includes("/hooks/"))).toEqual([]);
    for (const name of [
      "hooks.json",
      "flowdeck-run-log.cjs",
      "no-force-push.sh",
      "rules-after-compact.sh",
    ]) {
      expect(paths.filter((path) => path.endsWith(`/${name}`))).toEqual([]);
    }
  });

  it("keeps each copy named by its prefix, with the agents agentType names", async () => {
    const { files, containers } = await laidDown();

    const copies = pluginCopies(files, containers);

    for (const container of containers) {
      const folder = `${pluginCopiesFolder}/${container.prefix}`;
      const plugin = copies.find((copy) => copy.path === `${folder}/.claude-plugin/plugin.json`);
      expect(JSON.parse(plugin?.content ?? "{}").name).toBe(container.prefix);
      const agents = container.nodes.filter((node) => node.type === "agent").map(pieceOf);
      expect(agents.length).toBe(1);
      for (const piece of agents) {
        expect(agentType(container.prefix, piece)).toBe(`${container.prefix}:${piece}`);
        expect(copies.map((copy) => copy.path)).toContain(`${folder}/agents/${piece}.md`);
      }
    }
  });

  it("ignores input files already under .claude/skills/<prefix>/, so it never copies a copy", async () => {
    const { files, containers } = await laidDown();
    const fresh = pluginCopies(files, containers);
    const [first] = containers;
    if (first === undefined) throw new Error("no container");
    const stale = [
      ...fresh.map((copy) => ({ path: copy.path, content: `old ${copy.content}` })),
      { path: `${pluginCopiesFolder}/${first.prefix}/agents/gone.md`, content: "gone" },
    ];

    const again = pluginCopies([...files, ...stale], containers);

    expect([...again].sort(byPath)).toStrictEqual([...fresh].sort(byPath));
  });
});
