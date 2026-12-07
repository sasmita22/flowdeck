import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import {
  layDown,
  lockBuild,
  lockedFiles,
  relockBuild,
  workspaceDir,
  type BuildDeps,
  type BuildFileSystem,
  type BuildResult,
} from "../../../src/core/compiler/build.js";
import { guardHookFiles } from "../../../src/core/compiler/guard-hooks.js";
import { hashBuild } from "../../../src/core/compiler/hash.js";
import { runLogCommand, workspaceRunCommand } from "../../../src/core/compiler/hook-settings.js";
import type { Manifest } from "../../../src/core/compiler/lower.js";
import { withPluginCopies } from "../../../src/core/compiler/plugin-copies.js";
import { verify } from "../../fixtures/verify-build.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { build } from "../../fixtures/build.js";
import {
  agent,
  agentInstructions,
  onMainFlow,
  thenWire,
  twoSessionWorkflow,
  withSession,
} from "../../fixtures/flow-builders.js";

const home = "/fd-home";
const expectedFiles = [
  ".claude/settings.json",
  ".claude/skills/flowdeck/.claude-plugin/plugin.json",
  ".claude/skills/flowdeck/hooks/flowdeck-run-log.cjs",
  ".claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs",
  ".claude/skills/flowdeck/hooks/hooks.json",
  ".claude/skills/flowdeck/skills/edit/SKILL.md",
  ".claude/skills/flowdeck/skills/help/SKILL.md",
  ".claude/skills/flowdeck/skills/run/SKILL.md",
  ".claude/skills/flowdeck/skills/status/SKILL.md",
  ".claude/skills/flowdeck/skills/stop/SKILL.md",
  "build-report.json",
  "flow.json",
  "manifest.json",
  "sessions/main/CLAUDE.md",
  "sessions/main/plugin/.claude-plugin/plugin.json",
  "sessions/main/plugin/agents/a.md",
  "sessions/main/plugin/agents/p.md",
  "sessions/main/plugin/hooks/flowdeck-run-log.cjs",
  "sessions/main/plugin/hooks/hooks.json",
  "sessions/main/plugin/hooks/no-force-push.sh",
  "sessions/main/plugin/hooks/rules-after-compact.sh",
  "sessions/main/plugin/skills/run/SKILL.md",
  "sessions/main/settings.json",
  "workspace/CLAUDE.md",
  "workspace/plugin/.claude-plugin/plugin.json",
  "workspace/plugin/hooks/flowdeck-run-log.cjs",
  "workspace/plugin/hooks/hooks.json",
  "workspace/plugin/hooks/no-force-push.sh",
  "workspace/plugin/hooks/rules-after-compact.sh",
  "workspace/plugin/skills/run/SKILL.md",
  "workspace/settings.json",
];

const reportPath = "build-report.json";

type Workspace = BuildDeps["workspace"];

const handedABlueprint = { blueprint: { name: "Bugfix", version: 3 } };

const workspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: "b1111111-0000-4000-8000-000000000001",
  name: "fix-login",
  repo: "/work/carousell-web",
  base: "main",
  branch: "flowdeck/fix-login",
  branchCreated: true,
  runLogScript: "flowdeck-run-log",
  workspaceRunScript: "flowdeck-workspace-run",
  ...handedABlueprint,
  ...overrides,
});

const sample = (instructions = `Do the work. ${agentInstructions}`): Flow =>
  onMainFlow([agent("p", { settings: { instructions } }), agent("a")], [thenWire("p", "a")]);

const run = (fs: FakeFileSystem, input: Flow = sample(), named: Workspace = workspace()) =>
  build(input, { fs, home, workspace: named });

const succeeded = (result: BuildResult) => {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("build failed");
  return result;
};

const readBack = async (fs: FakeFileSystem, dir: string) =>
  Promise.all(
    (await fs.list(dir)).map(async (path) => ({
      path,
      content: await fs.readFile(`${dir}/${path}`),
    })),
  );

const hashed = async (fs: FakeFileSystem, dir: string) =>
  (await readBack(fs, dir)).filter(({ path }) => path !== reportPath);

const writes = (fs: FakeFileSystem) =>
  fs.calls.filter((call) => call.method === "writeFile").map((call) => call.path);

describe("build", () => {
  it("takes the real file system adapter", () => {
    expect(new NodeFileSystem() satisfies BuildFileSystem).toBeInstanceOf(NodeFileSystem);
  });

  it("writes exactly the workspace files into workspaces/<build id>, listing no allowed tools and turning on the project's MCP servers", async () => {
    const fs = new FakeFileSystem();

    const result = succeeded(await run(fs));

    expect(result.dir).toBe(`/fd-home/workspaces/${workspace().id}`);
    expect(await fs.list(result.dir)).toEqual(expectedFiles);
    const settings = JSON.parse(await fs.readFile(`${result.dir}/sessions/main/settings.json`));
    expect(settings.permissions).not.toHaveProperty("allow");
    expect(settings.enableAllProjectMcpServers).toBe(true);
  });

  it("writes the manifest last, recording a hash the written files but the report reproduce", async () => {
    const fs = new FakeFileSystem();

    const result = succeeded(await run(fs));

    expect(writes(fs).at(-1)).toBe(`${result.dir}/manifest.json`);
    const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`));
    expect(manifest.hash).toBe(result.hash);
    expect(hashBuild(await hashed(fs, result.dir))).toBe(result.hash);
  });

  it("records a sha256 of every other written file but the report in the manifest", async () => {
    const fs = new FakeFileSystem();

    const { dir } = succeeded(await run(fs));

    const manifest = JSON.parse(await fs.readFile(`${dir}/manifest.json`));
    const expected = Object.fromEntries(
      (await hashed(fs, dir))
        .filter(({ path }) => path !== "manifest.json")
        .map(({ path, content }) => [path, createHash("sha256").update(content).digest("hex")]),
    );
    expect(manifest.files).toStrictEqual(expected);
  });

  it("builds one version under two names into two folders with two hashes", async () => {
    const fs = new FakeFileSystem();
    const source = { flowId: "f1", version: 1 };

    const login = succeeded(
      await build(sample(), {
        fs,
        home,
        source,
        workspace: workspace({ id: "b-1", name: "fix-login" }),
      }),
    );
    const signup = succeeded(
      await build(sample(), {
        fs,
        home,
        source,
        workspace: workspace({ id: "b-2", name: "fix-signup" }),
      }),
    );

    expect(signup.hash).not.toBe(login.hash);
    expect(signup.dir).not.toBe(login.dir);
    expect(await fs.list(login.dir)).toEqual(expectedFiles);
    expect(await fs.list(signup.dir)).toEqual(expectedFiles);
    const pluginName = async (dir: string) =>
      JSON.parse(await fs.readFile(`${dir}/sessions/main/plugin/.claude-plugin/plugin.json`)).name;
    expect(await pluginName(login.dir)).toBe("fix-login-main");
    expect(await pluginName(signup.dir)).toBe("fix-signup-main");
  });

  it("covers CLAUDE.md in the hash, so a build from another base has another hash", async () => {
    const onMain = succeeded(
      await run(new FakeFileSystem(), withSession(sample(), { branch: "main" })),
    );
    const onRelease = succeeded(
      await run(new FakeFileSystem(), withSession(sample(), { branch: "release" })),
    );

    expect(onRelease.hash).not.toBe(onMain.hash);
  });

  it("writes every build afresh and never looks in builds/<hash>", async () => {
    const fs = new FakeFileSystem();
    const first = succeeded(await run(fs, sample(), workspace({ id: "b-1" })));
    const writesAfterFirst = writes(fs).length;

    const second = succeeded(await run(fs, sample(), workspace({ id: "b-1" })));

    expect(second.hash).toBe(first.hash);
    expect(writes(fs).slice(writesAfterFirst).sort()).toEqual(
      expectedFiles.map((path) => `${second.dir}/${path}`),
    );
    expect(fs.calls.filter((call) => call.path.startsWith(`${home}/builds/`))).toEqual([]);
    expect(second).not.toHaveProperty("reused");
  });

  it("builds the same bytes in two homes once the workspace folder is set aside, naming the home nowhere else", async () => {
    const first = new FakeFileSystem();
    const second = new FakeFileSystem();

    const a = succeeded(
      await build(sample(), { fs: first, home: "/Users/a/.flowdeck", workspace: workspace() }),
    );
    const b = succeeded(
      await build(sample(), { fs: second, home: "/tmp/other home", workspace: workspace() }),
    );

    const outsideWorkspace = async (fs: FakeFileSystem, dir: string) =>
      (await readBack(fs, dir)).map(({ path, content }) => ({
        path,
        content: content.replaceAll(dir, "<workspace>"),
      }));
    const files = await outsideWorkspace(first, a.dir);
    const notManifest = ({ path }: { path: string }) => path !== "manifest.json";
    expect((await outsideWorkspace(second, b.dir)).filter(notManifest)).toEqual(
      files.filter(notManifest),
    );
    for (const { content } of [...files, ...(await outsideWorkspace(second, b.dir))]) {
      expect(content).not.toContain("/Users/a");
      expect(content).not.toContain("/tmp/other home");
    }
    const guardCommands = guardHookFiles().map(
      ({ path }) => `bash "\${CLAUDE_PLUGIN_ROOT}/${path.replace(/^plugin\//, "")}"`,
    );
    const hookFiles = files.filter(({ path }) => path.endsWith("/plugin/hooks/hooks.json"));
    expect(hookFiles.map(({ path }) => path)).toEqual([
      "sessions/main/plugin/hooks/hooks.json",
      "workspace/plugin/hooks/hooks.json",
    ]);
    for (const { path, content } of hookFiles) {
      const session = !path.startsWith("workspace/");
      const runLog = runLogCommand(session ? "session" : "workspace");
      const workspaceRun = session
        ? ["guard", "outcome", "session-start", "session-end"].map(workspaceRunCommand)
        : [];
      const allowed = [...guardCommands, runLog, ...workspaceRun];
      const commands = Object.values(
        (JSON.parse(content) as { hooks: Record<string, { hooks: { command: string }[] }[]> })
          .hooks,
      ).flatMap((entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)));
      expect(commands).toContain(runLog);
      for (const command of commands) {
        expect(allowed.includes(command), `${path}: ${command}`).toBe(true);
      }
    }
  });

  it("returns its record: every written file with the sha256 of its bytes, and every manifest node", async () => {
    const fs = new FakeFileSystem();

    const result = succeeded(await run(fs));

    const onDisk = await hashed(fs, result.dir);
    expect(result.record.files).toEqual(
      onDisk.map(({ path, content }) => ({
        path,
        sha256: createHash("sha256").update(content).digest("hex"),
      })),
    );
    const manifest = JSON.parse(await fs.readFile(`${result.dir}/manifest.json`));
    expect(result.record).toMatchObject({ hash: result.hash, dir: result.dir });
    expect(result.record).not.toHaveProperty("source");
    expect(result.record.nodes).toEqual(
      manifest.containers
        .flatMap((container: { nodes: unknown[] }) => container.nodes)
        .map((node: { id: string; type: string; settings: unknown; file?: string }) => ({
          nodeId: node.id,
          type: node.type,
          config: node.settings,
          ...(node.file === undefined ? {} : { file: node.file }),
        })),
    );
    expect(result.record.nodes.map((node) => node.nodeId)).toEqual([
      "workspace-1-start",
      "workspace-1-stop",
      "start",
      "p",
      "a",
      "stop",
    ]);
  });

  it("two sources give the same workspace bytes and hash", async () => {
    const named = workspace();
    const fromFlow1 = new FakeFileSystem();
    const fromFlow2 = new FakeFileSystem();
    const first = succeeded(
      await build(sample(), {
        fs: fromFlow1,
        home,
        source: { flowId: "flow-1", version: 3 },
        workspace: named,
      }),
    );
    const second = succeeded(
      await build(sample(), {
        fs: fromFlow2,
        home,
        source: { flowId: "flow-2", version: 7 },
        workspace: named,
      }),
    );

    const firstFiles = await readBack(fromFlow1, first.dir);
    expect(await readBack(fromFlow2, second.dir)).toEqual(firstFiles);
    expect(second.hash).toBe(first.hash);
    for (const { content } of firstFiles) {
      expect(content).not.toContain("flow-1");
      expect(content).not.toContain("flow-2");
    }
  });

  it("gives a different hash when one character of a prompt changes", async () => {
    const before = succeeded(
      await run(new FakeFileSystem(), sample(`${agentInstructions} Do the work.`)),
    );
    const after = succeeded(
      await run(new FakeFileSystem(), sample(`${agentInstructions} Do the work!`)),
    );

    expect(after.hash).not.toBe(before.hash);
  });

  it("refuses a broken flow without touching the file system", async () => {
    const broken = parseFlow(
      JSON.parse(
        readFileSync(new URL("../../fixtures/broken/node-ids.json", import.meta.url), "utf8"),
      ),
    );
    const fs = new FakeFileSystem();

    const result = await run(fs, broken);

    expect(result.ok).toBe(false);
    expect(result.ok ? [] : result.errors).not.toEqual([]);
    expect(fs.calls).toEqual([]);
  });

  it("builds a blueprint whose Mandatory text variable has no value, keeping {{name}} and writing no values", async () => {
    const fs = new FakeFileSystem();

    const { dir } = succeeded(await run(fs, sample(`Fix {{ticket}}. ${agentInstructions}`)));

    const manifest = JSON.parse(await fs.readFile(`${dir}/manifest.json`));
    expect(manifest).not.toHaveProperty("values");
    expect(manifest.settings.variables).toEqual([
      { name: "ticket", type: "text", options: [], mode: "mandatory", role: "internal" },
    ]);
    expect(await fs.readFile(`${dir}/sessions/main/plugin/agents/p.md`)).toContain("{{ticket}}");
    for (const path of ["sessions/main/CLAUDE.md", "workspace/CLAUDE.md"]) {
      expect(await fs.readFile(`${dir}/${path}`), path).not.toMatch(/^- Variable /m);
    }
  });

  it("writes the same bytes as the recorded build", async () => {
    const fs = new FakeFileSystem();
    const { dir } = succeeded(await run(fs));

    const files = Object.fromEntries(
      (await readBack(fs, dir)).map(({ path, content }) => [path, content]),
    );

    expect(Object.values(files).join("\n")).not.toContain("Blueprint:");
    expect(files).toMatchSnapshot();
  });

  it("builds a flow with notes into the same hash and the same bytes as the flow without them", async () => {
    const plain = sample();
    const noted = parseFlow({
      ...plain,
      notes: [
        {
          id: "n1",
          text: "Plan first",
          position: { x: 0, y: 0 },
          size: { width: 200, height: 100 },
        },
        {
          id: "p",
          text: "same id as a node",
          position: { x: 9, y: 9 },
          size: { width: 1, height: 1 },
        },
      ],
    });
    expect(noted.notes).toHaveLength(2);
    const plainFs = new FakeFileSystem();
    const notedFs = new FakeFileSystem();

    const without = succeeded(await run(plainFs, plain));
    const withNotes = succeeded(await run(notedFs, noted));

    expect(withNotes.hash).toBe(without.hash);
    expect(await readBack(notedFs, withNotes.dir)).toEqual(await readBack(plainFs, without.dir));
  });

  it("lays down a folder per container for two sessions, matching its file list", async () => {
    const fs = new FakeFileSystem();

    const { dir } = succeeded(await run(fs, twoSessionWorkflow()));

    expect(await fs.list(dir)).toMatchInlineSnapshot(`
      [
        ".claude/settings.json",
        ".claude/skills/flowdeck/.claude-plugin/plugin.json",
        ".claude/skills/flowdeck/hooks/flowdeck-run-log.cjs",
        ".claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs",
        ".claude/skills/flowdeck/hooks/hooks.json",
        ".claude/skills/flowdeck/skills/edit/SKILL.md",
        ".claude/skills/flowdeck/skills/help/SKILL.md",
        ".claude/skills/flowdeck/skills/run/SKILL.md",
        ".claude/skills/flowdeck/skills/status/SKILL.md",
        ".claude/skills/flowdeck/skills/stop/SKILL.md",
        "build-report.json",
        "flow.json",
        "manifest.json",
        "sessions/android/CLAUDE.md",
        "sessions/android/plugin/.claude-plugin/plugin.json",
        "sessions/android/plugin/agents/plan.md",
        "sessions/android/plugin/hooks/flowdeck-run-log.cjs",
        "sessions/android/plugin/hooks/hooks.json",
        "sessions/android/plugin/hooks/no-force-push.sh",
        "sessions/android/plugin/hooks/rules-after-compact.sh",
        "sessions/android/plugin/skills/run/SKILL.md",
        "sessions/android/settings.json",
        "sessions/ios/CLAUDE.md",
        "sessions/ios/plugin/.claude-plugin/plugin.json",
        "sessions/ios/plugin/agents/plan.md",
        "sessions/ios/plugin/hooks/flowdeck-run-log.cjs",
        "sessions/ios/plugin/hooks/hooks.json",
        "sessions/ios/plugin/hooks/no-force-push.sh",
        "sessions/ios/plugin/hooks/rules-after-compact.sh",
        "sessions/ios/plugin/skills/run/SKILL.md",
        "sessions/ios/settings.json",
        "workspace/CLAUDE.md",
        "workspace/plugin/.claude-plugin/plugin.json",
        "workspace/plugin/hooks/flowdeck-run-log.cjs",
        "workspace/plugin/hooks/hooks.json",
        "workspace/plugin/hooks/no-force-push.sh",
        "workspace/plugin/hooks/rules-after-compact.sh",
        "workspace/plugin/skills/run/SKILL.md",
        "workspace/settings.json",
      ]
    `);
  });
});

describe("relockBuild", () => {
  const edited = "workspace/plugin/skills/run/SKILL.md";
  const editedCopy = ".claude/skills/fix-login-workspace/skills/run/SKILL.md";
  const added = "sessions/main/plugin/agents/extra.md";
  const addedCopy = ".claude/skills/fix-login-main/agents/extra.md";

  const lockedWithCopies = async (fs: FakeFileSystem) => {
    const laid = await layDown(sample(), { home, workspace: workspace() });
    if (!laid.ok) throw new Error("lay-down failed");
    const manifest = JSON.parse(
      laid.files.find((file) => file.path === "manifest.json")?.content ?? "",
    ) as Manifest;
    const dir = workspaceDir(home, workspace().id);
    const { hash } = await lockBuild(
      fs,
      dir,
      lockedFiles(withPluginCopies(laid.files, manifest.containers), manifest),
    );
    return { dir, hash };
  };

  const manifestOf = async (fs: FakeFileSystem, dir: string) =>
    JSON.parse(await fs.readFile(`${dir}/manifest.json`)) as {
      hash: string;
      editedFrom?: string[];
      files: Record<string, string>;
      containers: Manifest["containers"];
    };

  const contents = async (fs: FakeFileSystem, dir: string) =>
    new Map((await readBack(fs, dir)).map(({ path, content }) => [path, content]));

  const mutating = new Set([
    "writeFile",
    "writePrivateFile",
    "replaceFile",
    "mkdir",
    "remove",
    "removeTree",
  ]);

  it("re-locks an edited build under a new hash that verifies, chaining every earlier hash in editedFrom", async () => {
    const fs = new FakeFileSystem();
    const { dir, hash: oldHash } = await lockedWithCopies(fs);
    expect(await verify(dir, oldHash, { fs })).toEqual({ ok: true });
    await fs.writeFile(`${dir}/${edited}`, "Edited from the terminal.");

    const { hash: secondHash } = await relockBuild(fs, dir);

    expect(secondHash).not.toBe(oldHash);
    expect(await verify(dir, secondHash, { fs })).toEqual({ ok: true });
    expect((await verify(dir, oldHash, { fs })).ok).toBe(false);
    expect((await manifestOf(fs, dir)).editedFrom).toEqual([oldHash]);
    expect((await manifestOf(fs, dir)).hash).toBe(secondHash);

    await fs.writeFile(`${dir}/${edited}`, "Edited again.");
    const { hash: thirdHash } = await relockBuild(fs, dir);

    expect(await verify(dir, thirdHash, { fs })).toEqual({ ok: true });
    expect((await manifestOf(fs, dir)).editedFrom).toEqual([oldHash, secondHash]);
  });

  it("writes only inside the build folder and changes only the manifest and the edited file's copy", async () => {
    const fs = new FakeFileSystem();
    const { dir } = await lockedWithCopies(fs);
    await fs.writeFile(`${dir}/${edited}`, "Edited from the terminal.");
    const before = await contents(fs, dir);
    const callsBefore = fs.calls.length;

    await relockBuild(fs, dir);

    const writesDuring = fs.calls.slice(callsBefore).filter((call) => mutating.has(call.method));
    expect(writesDuring.length).toBeGreaterThan(0);
    for (const call of writesDuring) {
      expect(call.path.startsWith(`${dir}/`), `${call.method} ${call.path}`).toBe(true);
    }
    const after = await contents(fs, dir);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(
      (path) => before.get(path) !== after.get(path),
    );
    expect(changed.sort()).toEqual([editedCopy, "manifest.json"]);
  });

  it("keeps build.json byte for byte, and the relocked build verifies with it present", async () => {
    const fs = new FakeFileSystem();
    const { dir } = await lockedWithCopies(fs);
    const identity = `${JSON.stringify({ name: "fix-login", createdAt: 1700, containers: [] })}\n`;
    await fs.writeFile(`${dir}/build.json`, identity);
    await fs.writeFile(`${dir}/${edited}`, "Edited from the terminal.");

    const { hash } = await relockBuild(fs, dir);

    expect(await fs.readFile(`${dir}/build.json`)).toBe(identity);
    expect(await verify(dir, hash, { fs })).toEqual({ ok: true });
  });

  it("re-makes every container plugin copy byte for byte from its source, a file the edit adds included", async () => {
    const fs = new FakeFileSystem();
    const { dir } = await lockedWithCopies(fs);
    await fs.writeFile(`${dir}/${edited}`, "Edited from the terminal.");
    await fs.writeFile(`${dir}/${added}`, "---\nname: extra\n---\nA new agent.");

    await relockBuild(fs, dir);

    const files = await contents(fs, dir);
    const manifest = await manifestOf(fs, dir);
    const sources = [...files.keys()].filter(
      (path) =>
        /^(workspace|sessions\/[^/]+)\/plugin\//.test(path) && !/\/plugin\/hooks\//.test(path),
    );
    expect(sources).toContain(added);
    for (const source of sources) {
      const root = source.slice(0, source.indexOf("/plugin/"));
      const container = manifest.containers.find((each) =>
        each.kind === "workspace" ? root === "workspace" : root === `sessions/${each.slug}`,
      );
      const copy = `.claude/skills/${container?.prefix}/${source.slice(root.length + "/plugin/".length)}`;
      expect(files.get(copy) === files.get(source), copy).toBe(true);
    }
    expect(files.get(editedCopy)).toBe("Edited from the terminal.");
    expect(Object.keys(manifest.files)).toEqual(
      expect.arrayContaining([added, addedCopy, editedCopy]),
    );
  });
});
