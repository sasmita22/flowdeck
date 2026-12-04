import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import { sweepOldWorkspaces } from "../../../src/app/engine/old-workspace-sweep.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";

const run = promisify(execFile);

const git = async (repo: string, ...args: string[]) =>
  (await run("git", ["-C", repo, ...args])).stdout;

const worktreePaths = async (repo: string) =>
  (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .sort();

const branches = async (repo: string) =>
  (await git(repo, "branch", "--list", "--format=%(refname:short)")).split("\n").filter(Boolean);

const exists = async (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

const justApplied = { applied: ["031_drop_build_and_run_tables"], existedBefore: true };

describe("sweeping workspaces made before workspaces held their blueprint", () => {
  let repo: TmpRepo;
  let home: string;
  let outside: string;
  let lines: string[];
  let ended: string[];

  const ws = (id: string) => join(home, "workspaces", id);

  const addWorktree = async (path: string, branch: string) => {
    await mkdir(join(path, ".."), { recursive: true });
    await git(repo.path, "worktree", "add", "--quiet", "-b", branch, path, "main");
    return path;
  };

  const layout = async () => {
    await mkdir(ws("old-clean"), { recursive: true });
    await writeFile(join(ws("old-clean"), "manifest.json"), "{}");
    const cleanTop = await addWorktree(join(ws("old-clean"), "repo"), "flowdeck/old-clean");
    const cleanSession = await addWorktree(
      join(ws("old-clean"), "sessions", "s1", "repo"),
      "flowdeck/old-clean-s1",
    );

    await mkdir(ws("old-dirty"), { recursive: true });
    await writeFile(join(ws("old-dirty"), "manifest.json"), "{}");
    const dirty = await addWorktree(join(ws("old-dirty"), "repo"), "flowdeck/old-dirty");
    await writeFile(join(dirty, "wip.txt"), "unsaved work");

    await mkdir(ws("new"), { recursive: true });
    await writeFile(join(ws("new"), "flow.json"), "{}");
    await writeFile(join(ws("new"), "manifest.json"), "{}");
    const current = await addWorktree(join(ws("new"), "repo"), "flowdeck/new");

    const elsewhere = await addWorktree(join(outside, "repo"), "flowdeck/elsewhere");
    await mkdir(ws("old-link"), { recursive: true });
    await symlink(elsewhere, join(ws("old-link"), "repo"));
    const linkedWorkspace = await addWorktree(join(outside, "ws", "repo"), "flowdeck/linked");
    await symlink(join(outside, "ws"), ws("old-linked"));

    await writeFile(join(home, "workspaces", "stray.txt"), "x");
    await mkdir(join(home, "worktrees", "w1"), { recursive: true });
    await writeFile(join(home, "worktrees", "w1", "README.md"), "x");
    await mkdir(join(home, "bp-sessions", "flow-1"), { recursive: true });
    await writeFile(join(home, "bp-sessions", "flow-1", "settings.json"), "x");

    return { cleanTop, cleanSession, dirty, current, elsewhere, linkedWorkspace };
  };

  const sweep = (migrations: { applied: string[]; existedBefore: boolean }) =>
    sweepOldWorkspaces({
      home,
      fs: new NodeFileSystem(),
      worktree: new GitWorktree(),
      migrations,
      sessionsAtStart: ["fd-run-own", "fd-run-other"],
      sessionSocketPath: async (name) =>
        name === "fd-run-own"
          ? join(home, "sockets", "fd-run-own.sock")
          : join(outside, "sockets", `${name}.sock`),
      endSession: async (name) => {
        ended.push(name);
      },
      log: (line) => {
        lines.push(line);
      },
    });

  beforeEach(async () => {
    repo = await createTmpRepo({ commit: true });
    home = await realpath(await mkdtemp(join(tmpdir(), "fd-sweep-home-")));
    outside = await realpath(await mkdtemp(join(tmpdir(), "fd-sweep-outside-")));
    lines = [];
    ended = [];
  });

  afterEach(async () => {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  describe("on the first start after the migration on an existing database", () => {
    it("deletes an old workspace with its clean worktrees", async () => {
      const made = await layout();

      await sweep(justApplied);

      expect(await exists(ws("old-clean"))).toBe(false);
      expect(await worktreePaths(repo.path)).not.toContain(made.cleanTop);
      expect(await worktreePaths(repo.path)).not.toContain(made.cleanSession);
    });

    it("keeps an old workspace whose worktree has uncommitted changes, and names that worktree in the log", async () => {
      const made = await layout();

      await sweep(justApplied);

      expect(await worktreePaths(repo.path)).toContain(made.dirty);
      expect(await readFile(join(made.dirty, "wip.txt"), "utf8")).toBe("unsaved work");
      expect(await exists(join(ws("old-dirty"), "manifest.json"))).toBe(true);
      expect(lines.some((line) => line.includes(made.dirty))).toBe(true);
    });

    it("leaves a workspace that holds its blueprint untouched", async () => {
      const made = await layout();

      await sweep(justApplied);

      expect(await exists(join(ws("new"), "flow.json"))).toBe(true);
      expect(await exists(join(ws("new"), "manifest.json"))).toBe(true);
      expect(await worktreePaths(repo.path)).toContain(made.current);
    });

    it("deletes no branch", async () => {
      await layout();
      const before = await branches(repo.path);

      await sweep(justApplied);

      expect(await branches(repo.path)).toEqual(before);
    });

    it("touches nothing outside the home's workspaces folder", async () => {
      const made = await layout();

      await sweep(justApplied);

      expect(await worktreePaths(repo.path)).toContain(made.elsewhere);
      expect(await exists(join(made.elsewhere, ".git"))).toBe(true);
      expect(await exists(ws("old-link"))).toBe(false);
      expect(await worktreePaths(repo.path)).toContain(made.linkedWorkspace);
      expect(await exists(join(made.linkedWorkspace, ".git"))).toBe(true);
      expect(await exists(join(home, "workspaces", "stray.txt"))).toBe(true);
      expect(await exists(join(home, "worktrees", "w1", "README.md"))).toBe(true);
      expect(await exists(join(home, "bp-sessions", "flow-1", "settings.json"))).toBe(true);
      expect(await exists(join(repo.path, ".git"))).toBe(true);
    });

    it.each([
      ["git cannot read it", (worktree: GitWorktree) => worktree],
      [
        "reading it throws",
        (worktree: GitWorktree): GitWorktree =>
          Object.assign(Object.create(worktree) as GitWorktree, {
            checkoutAt: async () => {
              throw new Error("git crashed");
            },
          }),
      ],
    ])(
      "keeps an old workspace holding a checkout whose repo is gone when %s, and names that folder in the log",
      async (_when, worktreeOf) => {
        const orphan = join(ws("old-orphan"), "repo");
        await mkdir(orphan, { recursive: true });
        await writeFile(join(ws("old-orphan"), "manifest.json"), "{}");
        await writeFile(join(orphan, ".git"), `gitdir: ${join(outside, "gone", ".git")}\n`);
        await writeFile(join(orphan, "wip.txt"), "unsaved work");

        await sweepOldWorkspaces({
          home,
          fs: new NodeFileSystem(),
          worktree: worktreeOf(new GitWorktree()),
          migrations: justApplied,
          sessionsAtStart: [],
          sessionSocketPath: async () => undefined,
          endSession: async () => undefined,
          log: (line) => {
            lines.push(line);
          },
        });

        expect(await readFile(join(orphan, "wip.txt"), "utf8")).toBe("unsaved work");
        expect(await exists(join(ws("old-orphan"), "manifest.json"))).toBe(true);
        expect(lines.some((line) => line.includes(`old workspace kept ${orphan}`))).toBe(true);
      },
    );

    it("ends the Flowdeck sessions of this home and leaves another home's alone", async () => {
      await layout();

      await sweep(justApplied);

      expect(ended).toEqual(["fd-run-own"]);
    });
  });

  it.each([
    ["on a database this start created", { ...justApplied, existedBefore: false }],
    ["on the start after the one that applied it", { applied: [], existedBefore: true }],
    [
      "when this start applied other migrations only",
      { applied: ["030_drop_agent_role"], existedBefore: true },
    ],
  ])("touches nothing %s", async (_when, migrations) => {
    const made = await layout();
    const worktreesBefore = await worktreePaths(repo.path);

    await sweep(migrations);

    expect(await exists(join(ws("old-clean"), "manifest.json"))).toBe(true);
    expect(await exists(join(ws("old-dirty"), "manifest.json"))).toBe(true);
    expect(await exists(join(ws("old-link"), "repo"))).toBe(true);
    expect(await worktreePaths(repo.path)).toEqual(worktreesBefore);
    expect(worktreesBefore).toContain(made.cleanTop);
    expect(ended).toEqual([]);
  });
});
