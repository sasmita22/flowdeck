import { execFile, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitFolderState } from "../../../src/adapters/git/git-state.js";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import {
  runBuild,
  startBuild,
  type BuildRequest,
} from "../../../src/core/compiler/build-version.js";
import { flowdeckPluginFolder } from "../../../src/core/compiler/flowdeck-plugin.js";
import type { HookSettings } from "../../../src/core/compiler/hook-settings.js";
import type { Manifest } from "../../../src/core/compiler/lower.js";
import { eventLine, openRun, runFolder } from "../../../src/core/run/run-folder.js";
import { fakeBuildDeps } from "../../fixtures/fake-build-deps.js";
import { sessionsWorkflow } from "../../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";
import { FakeFlowStore } from "../../fakes/fake-flow-store.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";

const run = promisify(execFile);

const runLogPath = fileURLToPath(new URL("../../../bin/flowdeck-run-log.ts", import.meta.url));
const tsxRequire = createRequire(import.meta.url).resolve("tsx/cjs/api");
const runLogShim = `require(${JSON.stringify(tsxRequire)}).require(${JSON.stringify(runLogPath)}, __filename);\n`;

const stopPayload: Record<string, unknown> = JSON.parse(
  await readFile(new URL("../../fixtures/hooks/stop.json", import.meta.url), "utf8"),
);

const worktreesOf = async (repo: string): Promise<string[]> => {
  const { stdout } = await run("git", ["-C", repo, "worktree", "list", "--porcelain"]);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((path) => path !== repo);
};

const isGitWorktree = async (path: string): Promise<boolean> => {
  try {
    return (await stat(join(path, ".git"))).isFile();
  } catch {
    return false;
  }
};

describe("a build with three session containers", () => {
  const slugs = ["android", "ios", "web"] as const;
  let home: string;
  let repos: TmpRepo[];

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "fd-workspace-build-")));
    repos = await Promise.all(slugs.map(() => createTmpRepo({ commit: true })));
  });

  afterEach(async () => {
    await Promise.all(repos.map((repo) => repo.cleanup()));
    await rm(home, { recursive: true, force: true });
  });

  const repoPath = (index: number): string => {
    const repo = repos[index];
    if (repo === undefined) throw new Error(`no repo ${index}`);
    return repo.path;
  };

  const build = async () => {
    const saved = sessionsWorkflow(
      slugs.map((name, index) => ({ name, repo: repoPath(index), branch: "main" })),
    );
    const request: BuildRequest = {
      name: "three-repos",
      values: {},
      branch: { mode: "new", name: "flowdeck/three-repos", base: "main" },
    };
    const flows = new FakeFlowStore();
    flows.save(saved);
    const fs = new NodeFileSystem();
    const deps = {
      ...fakeBuildDeps(fs, home),
      runLogScript: runLogShim,
      workspaceRunScript: "flowdeck-workspace-run",
      flows,
      buildProgress: new FakeBuildProgressStore(),
      fs,
      home,
      gitState: new GitFolderState(),
      worktree: new GitWorktree(),
      newId: () => "0f3a9c2e-0000-4000-8000-000000000182",
      now: () => Date.parse("2026-12-02T10:00:00Z"),
    };
    const started = await startBuild(saved, request, deps);
    if (!("kind" in started)) throw new Error(`build not started: ${JSON.stringify(started)}`);
    const result = await runBuild(started, saved, request, deps);
    if (!result.ok) throw new Error(`build failed: ${JSON.stringify(result)}`);
    return result.dir;
  };

  it("cuts exactly one worktree per session container, each at the workspace root under its slug", async () => {
    const ws = await build();

    const worktrees = (await Promise.all(repos.map((repo) => worktreesOf(repo.path)))).flat();
    expect(worktrees).toEqual(slugs.map((slug) => `${ws}/${slug}`));
    expect(worktrees.filter((path) => dirname(path) !== ws)).toEqual([]);
    expect(worktrees.filter((path) => path.startsWith(`${ws}/sessions/`))).toEqual([]);

    const children = await readdir(ws);
    const rootWorktrees = [];
    for (const child of children) {
      if (await isGitWorktree(join(ws, child))) rootWorktrees.push(child);
    }
    expect(rootWorktrees.sort()).toEqual([...slugs]);
  });

  it("records each worktree's path on its manifest container", async () => {
    const ws = await build();

    const manifest = JSON.parse(await readFile(`${ws}/manifest.json`, "utf8")) as Manifest;
    const worktrees = (await Promise.all(repos.map((repo) => worktreesOf(repo.path)))).flat();
    expect(
      manifest.containers
        .filter((container) => container.kind === "session")
        .map(({ slug, worktree }) => ({ slug, worktree })),
    ).toEqual(slugs.map((slug) => ({ slug, worktree: `${ws}/${slug}` })));
    expect(worktrees).toEqual(slugs.map((slug) => `${ws}/${slug}`));
  });

  it("logs a Stop through the terminal run's registered hook with the app closed, and leaves the worktree clean", async () => {
    const ws = await build();
    const ticket = "FD-1";
    const worktree = `${ws}/android`;
    await openRun(new NodeFileSystem(), ws, {
      brief: `${ticket} Log hook events with the app closed`,
      frontier: ["android-1-plan"],
      branches: { android: "flowdeck/three-repos" },
      repo: repoPath(0),
      branch: "flowdeck/three-repos",
      worktree,
    });
    const pluginRoot = `${ws}/${flowdeckPluginFolder}`;
    const settings = JSON.parse(
      await readFile(`${pluginRoot}/hooks/hooks.json`, "utf8"),
    ) as HookSettings;
    const command = settings.hooks.Stop.at(-1)?.hooks.at(-1)?.command ?? "";
    const appClosedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith("FLOWDECK_")),
    );

    const result = spawnSync("bash", ["-c", command], {
      cwd: worktree,
      env: {
        ...appClosedEnv,
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        CLAUDE_PLUGIN_ROOT: pluginRoot,
      },
      input: JSON.stringify(stopPayload),
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    const events = await readFile(`${runFolder(ws, ticket)}/events.jsonl`, "utf8");
    expect(events.split("\n").slice(0, -1)).toHaveLength(1);
    const { at } = JSON.parse(events) as { at: string };
    expect(events).toBe(eventLine(stopPayload, at));

    await mkdir(`${worktree}/src`);
    await writeFile(`${worktree}/src/app.txt`, "an agent's change\n");
    const { stdout } = await run("git", [
      "-C",
      worktree,
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignored",
    ]);
    expect(stdout).toBe("?? src/app.txt\n");
  });
});
