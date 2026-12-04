import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { NodeFileSystem } from "../../../src/adapters/node-fs/node-file-system.js";
import {
  claudeProjectFolder,
  deleteBuildResultSchema,
  deleteWorkspace,
  teardownWorkspace,
  worktreePreview,
} from "../../../src/core/run/delete-build.js";
import type { RunWorktree } from "../../../src/core/run/workspace.js";
import type { PullRequestState } from "../../../src/ports/pull-requests.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { FakePullRequests } from "../../fakes/fake-pull-requests.js";
import { FakeWorktree } from "../../fakes/fake-worktree.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";

const run = promisify(execFile);

const committer = [
  "-c",
  "user.name=Flowdeck Test",
  "-c",
  "user.email=test@flowdeck.invalid",
  "-c",
  "commit.gpgsign=false",
];

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repo, ...args]);
  return stdout;
}

const branches = async (repo: string): Promise<string[]> =>
  (await git(repo, "branch", "--list", "--format=%(refname:short)")).split("\n").filter(Boolean);

const worktreePaths = async (repo: string): Promise<string[]> =>
  (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const buildId = "0f3a9c2e-1111-2222-3333-444455556666";
const branch = "flowdeck/fix-login-0f3a9c2e";

type BuildBranch = { repo: string; base: string; branch: string; branchCreated: boolean };

const worktreeOf = (
  path: string,
  over: Partial<BuildBranch> = {},
  repo = "/work/carousell-web",
): RunWorktree => {
  const made: BuildBranch = { repo, base: "main", branch, branchCreated: true, ...over };
  return {
    repo: made.repo,
    base: made.base,
    branch: made.branch,
    create: made.branchCreated,
    path,
  };
};

describe("deleteWorkspace", () => {
  const home = "/fd-home";
  const workspace = `${home}/workspaces/${buildId}`;
  const worktreePath = `${workspace}/carousell-web`;
  const sessionFolder = `${home}/build-sessions/fd-build-fix-login`;
  const claudeConfig = {
    projectsDir: "/claude-config/projects",
    claudeJson: "/claude-config/.claude.json",
  };
  const slug = "-fd-home-workspaces-0f3a9c2e-1111-2222-3333-444455556666";

  const seededFiles = (runId: string): Record<string, string> => ({
    [`${workspace}/CLAUDE.md`]: "# fix-login",
    [`${worktreePath}/README.md`]: "# carousell-web",
    [`${sessionFolder}/notes.md`]: "plan",
    [`${home}/build-sessions/fd-build-other/notes.md`]: "other",
    [`${home}/runs/${runId}/output.log`]: "ran",
    [`${claudeConfig.projectsDir}/${slug}/s1.jsonl`]: "{}",
    [`${claudeConfig.projectsDir}/${slug}-carousell-web/s2.jsonl`]: "{}",
    [`${claudeConfig.projectsDir}/${slug}7/s3.jsonl`]: "{}",
    [`${claudeConfig.projectsDir}/-fd-home-workspaces/s4.jsonl`]: "{}",
    [`${claudeConfig.projectsDir}/-work-carousell-web/s5.jsonl`]: "{}",
    [claudeConfig.claudeJson]: JSON.stringify({
      numStartups: 3,
      projects: {
        [workspace]: { trusted: true },
        [worktreePath]: { trusted: true },
        [`${workspace}7`]: { trusted: true },
        "/work/carousell-web": { trusted: true },
      },
    }),
  });

  const runId = "r1";

  const setUp = (
    over: Partial<BuildBranch> = {},
    prStates: Record<string, PullRequestState> = {},
  ) => {
    const fs = new FakeFileSystem(seededFiles(runId));
    const worktree = new FakeWorktree();
    const pullRequests = new FakePullRequests(prStates);
    const deps = { worktree, fs, pullRequests, claudeConfig, sessionFolder };
    const remove = () => deleteWorkspace(deps, workspace, [worktreeOf(worktreePath, over)]);
    return { remove, fs, worktree, pullRequests };
  };

  describe("removing its folders", () => {
    it("removes the workspace, the build-session folder and the workspace's Claude projects", async () => {
      const { remove, fs, worktree } = setUp();

      await remove();

      expect(worktree.removed.map((removed) => removed.path)).toEqual([worktreePath]);
      expect(await fs.exists(workspace)).toBe(false);
      expect(await fs.exists(sessionFolder)).toBe(false);
      expect(await fs.folders(claudeConfig.projectsDir)).toEqual(
        ["-fd-home-workspaces", `${slug}7`, "-work-carousell-web"].sort(),
      );
    });

    it.each([
      [
        "readable",
        (fs: FakeFileSystem, content: string) => fs.writeFile(claudeConfig.claudeJson, content),
      ],
      [
        "private",
        (fs: FakeFileSystem, content: string) =>
          fs.writePrivateFile(claudeConfig.claudeJson, content),
      ],
    ])(
      "drops only the .claude.json projects at or inside the workspace, replacing the file and keeping it %s",
      async (mode, arrange) => {
        const { remove, fs } = setUp();
        await arrange(fs, await fs.readFile(claudeConfig.claudeJson));
        const callsBefore = fs.calls.length;

        await remove();

        expect(JSON.parse(await fs.readFile(claudeConfig.claudeJson))).toEqual({
          numStartups: 3,
          projects: {
            [`${workspace}7`]: { trusted: true },
            "/work/carousell-web": { trusted: true },
          },
        });
        expect(
          fs.calls
            .slice(callsBefore)
            .filter(
              (call) =>
                call.path === claudeConfig.claudeJson &&
                call.method !== "exists" &&
                call.method !== "readFile",
            ),
        ).toEqual([{ method: "replaceFile", path: claudeConfig.claudeJson }]);
        expect(fs.isPrivate(claudeConfig.claudeJson)).toBe(mode === "private");
      },
    );

    it.each([
      ["is missing", (fs: FakeFileSystem) => fs.remove(claudeConfig.claudeJson)],
      [
        "has no projects",
        (fs: FakeFileSystem) => fs.writeFile(claudeConfig.claudeJson, '{"numStartups":3}'),
      ],
      [
        "is not valid JSON",
        (fs: FakeFileSystem) => fs.writeFile(claudeConfig.claudeJson, '{"projects":'),
      ],
      [
        "has no project at or inside the workspace",
        (fs: FakeFileSystem) =>
          fs.writeFile(claudeConfig.claudeJson, '{"projects":{"/work/carousell-web":{}}}'),
      ],
    ])("leaves .claude.json unwritten when it %s", async (_label, arrange) => {
      const { remove, fs } = setUp();
      await arrange(fs);
      const before = (await fs.exists(claudeConfig.claudeJson))
        ? await fs.readFile(claudeConfig.claudeJson)
        : undefined;

      const result = await remove();

      expect(result).toEqual([]);
      expect(fs.calls).not.toContainEqual({
        method: "replaceFile",
        path: claudeConfig.claudeJson,
      });
      expect(
        (await fs.exists(claudeConfig.claudeJson))
          ? await fs.readFile(claudeConfig.claudeJson)
          : undefined,
      ).toBe(before);
    });

    it("keeps the run's folder and other build sessions", async () => {
      const { remove, fs } = setUp();

      await remove();

      expect(await fs.readFile(`${home}/runs/${runId}/output.log`)).toBe("ran");
      expect(await fs.readFile(`${home}/build-sessions/fd-build-other/notes.md`)).toBe("other");
    });
  });

  describe("for a branch it did not create", () => {
    it("never asks about a PR and leaves the branch locally and on the remote", async () => {
      const { remove, worktree, pullRequests } = setUp({ branch: "feat-y", branchCreated: false });

      const result = await remove();

      expect(result).toEqual([]);
      expect(pullRequests.calls).toEqual([]);
      expect(worktree.removed).toEqual([
        {
          repo: "/work/carousell-web",
          base: "main",
          branch: "feat-y",
          create: false,
          path: worktreePath,
          force: true,
        },
      ]);
      expect(worktree.deletedBranches).toEqual([]);
      expect(worktree.deletedRemoteBranches).toEqual([]);
    });
  });

  describe("for a branch it created", () => {
    it("with no PR, deletes the branch locally and on the remote", async () => {
      const { remove, worktree, pullRequests } = setUp({ base: "release" });

      const result = await remove();

      expect(result).toEqual([]);
      expect(pullRequests.calls).toEqual([{ repo: "/work/carousell-web", branch }]);
      expect(worktree.removed).toEqual([
        {
          repo: "/work/carousell-web",
          base: "release",
          branch,
          create: true,
          path: worktreePath,
          force: true,
        },
      ]);
      expect(worktree.deletedRemoteBranches).toEqual([
        { repo: "/work/carousell-web", branch, tip: `tip-of-${branch}` },
      ]);
    });

    it("keeps the branch on a remote where it points at work this build didn't make, and says where", async () => {
      const { remove, worktree } = setUp();
      vi.spyOn(worktree, "deleteRemoteBranch").mockResolvedValue(["origin"]);

      const result = await remove();

      expect(result).toEqual([
        { kind: "branch", branch, reason: "remote-moved", remotes: ["origin"] },
      ]);
    });

    it("finishes the delete and says the branch was kept when the remote delete fails", async () => {
      const { remove, fs, worktree } = setUp();
      vi.spyOn(worktree, "deleteRemoteBranch").mockRejectedValue(new Error("network down"));

      const result = await remove();

      expect(result).toEqual([{ kind: "branch", branch, reason: "remote-delete-failed" }]);
      expect(await fs.exists(sessionFolder)).toBe(false);
      expect(await fs.exists(`${claudeConfig.projectsDir}/${slug}`)).toBe(false);
      expect(fs.calls).toContainEqual({ method: "replaceFile", path: claudeConfig.claudeJson });
    });

    it("leaves every remote alone when the branch has no local tip to match", async () => {
      const { remove, worktree } = setUp();
      vi.spyOn(worktree, "branchTip").mockResolvedValue(undefined);

      const result = await remove();

      expect(result).toEqual([]);
      expect(worktree.deletedRemoteBranches).toEqual([]);
    });

    it.each([
      ["open", "open-pr"],
      ["unknown", "pr-unknown"],
    ] as const)(
      "with PR state %s, keeps the branch locally and on the remote and says why",
      async (state, reason) => {
        const { remove, worktree } = setUp({}, { [branch]: state });

        const result = await remove();

        expect(result).toEqual([{ kind: "branch", branch, reason }]);
        expect(worktree.removed).toEqual([
          {
            repo: "/work/carousell-web",
            base: "main",
            branch,
            create: false,
            path: worktreePath,
            force: true,
          },
        ]);
        expect(worktree.deletedBranches).toEqual([]);
        expect(worktree.deletedRemoteBranches).toEqual([]);
      },
    );

    it.each(["none", "open"] as const)(
      "with PR state %s, says the worktree was kept when its removal leaves it, and touches no remote",
      async (state) => {
        const { remove, worktree } = setUp({}, { [branch]: state });
        vi.spyOn(worktree, "remove").mockResolvedValue({ worktree: "kept", branch: "kept" });

        const result = await remove();

        expect(result).toEqual([{ kind: "worktree", path: worktreePath }]);
        expect(worktree.deletedRemoteBranches).toEqual([]);
      },
    );
  });

  describe("on real git and files", () => {
    let repo: TmpRepo;
    let home: string;
    let elsewhere: string;
    const fs = new NodeFileSystem();
    const worktree = new GitWorktree();

    beforeEach(async () => {
      repo = await createTmpRepo({ commit: true });
      home = await realpath(await mkdtemp(join(tmpdir(), "fd-delete-home-")));
      elsewhere = `${home}-elsewhere`;
      await mkdir(elsewhere);
      await fs.writePrivateFile(join(home, "claude", ".claude.json"), '{"projects":{}}\n');
    });

    afterEach(async () => {
      await repo.cleanup();
      await rm(home, { recursive: true, force: true });
      await rm(elsewhere, { recursive: true, force: true });
    });

    const deps = () => ({
      worktree,
      fs,
      pullRequests: new FakePullRequests(),
      claudeConfig: {
        projectsDir: join(home, "claude", "projects"),
        claudeJson: join(home, "claude", ".claude.json"),
      },
    });

    const makeBuild = async () => {
      const build = { dir: `${home}/workspaces/${buildId}` };
      const worktreePath = join(build.dir, basename(repo.path));
      await fs.writeFile(join(build.dir, "CLAUDE.md"), "# fix-login\n");
      await fs.writeFile(join(build.dir, "manifest.json"), "{}\n");
      await fs.writeFile(join(build.dir, "plugin", "commands", "p1.md"), "Fix FD-1\n");
      await worktree.add({
        repo: repo.path,
        base: "main",
        branch,
        path: worktreePath,
        create: true,
      });
      const remove = () =>
        deleteWorkspace(deps(), build.dir, [worktreeOf(worktreePath, {}, repo.path)]);
      return { build, worktreePath, remove };
    };

    it("removes a clean build's workspace and its branch", async () => {
      const { build, worktreePath, remove } = await makeBuild();

      const result = await remove();

      expect(result).toEqual([]);
      expect(await exists(build.dir)).toBe(false);
      expect(await worktreePaths(repo.path)).not.toContain(worktreePath);
      expect(await branches(repo.path)).not.toContain(branch);
    });

    it.each([
      [
        "uncommitted",
        async (path: string) => {
          await writeFile(join(path, "notes.txt"), "work in progress\n");
        },
      ],
      [
        "committed but unpushed",
        async (path: string) => {
          await writeFile(join(path, "notes.txt"), "work in progress\n");
          await git(path, "add", "notes.txt");
          await git(path, ...committer, "commit", "--quiet", "-m", "wip");
        },
      ],
    ])(
      "removes a worktree holding %s work with its branch, and keeps nothing",
      async (_label, work) => {
        const { build, worktreePath, remove } = await makeBuild();
        await work(worktreePath);

        const result = await remove();

        expect(result).toEqual([]);
        expect(await exists(worktreePath)).toBe(false);
        expect(await worktreePaths(repo.path)).not.toContain(worktreePath);
        expect(await branches(repo.path)).not.toContain(branch);
        expect(await exists(build.dir)).toBe(false);
      },
    );

    it("deletes a branch holding commits whose worktree folder is gone, and keeps nothing", async () => {
      const { build, worktreePath, remove } = await makeBuild();
      await writeFile(join(worktreePath, "notes.txt"), "work in progress\n");
      await git(worktreePath, "add", "notes.txt");
      await git(worktreePath, ...committer, "commit", "--quiet", "-m", "wip");
      await rm(worktreePath, { recursive: true, force: true });

      const result = await remove();

      expect(result).toEqual([]);
      expect(await branches(repo.path)).not.toContain(branch);
      expect(await exists(build.dir)).toBe(false);
    });

    const makeBuildOnExistingBranch = async () => {
      await git(repo.path, "branch", "feat-y");
      const build = { dir: `${home}/workspaces/${buildId}` };
      const worktreePath = join(build.dir, basename(repo.path));
      await fs.writeFile(join(build.dir, "CLAUDE.md"), "# fix-login\n");
      await worktree.add({
        repo: repo.path,
        base: "main",
        branch: "feat-y",
        path: worktreePath,
        create: false,
      });
      const remove = () =>
        deleteWorkspace(deps(), build.dir, [
          worktreeOf(worktreePath, { branch: "feat-y", branchCreated: false }, repo.path),
        ]);
      return { build, worktreePath, remove };
    };

    it("keeps a branch it did not create, though merged into the base with nothing unpushed, and says nothing kept", async () => {
      const { build, worktreePath, remove } = await makeBuildOnExistingBranch();

      const result = await remove();

      expect(result).toEqual([]);
      expect(await branches(repo.path)).toContain("feat-y");
      expect(await worktreePaths(repo.path)).not.toContain(worktreePath);
      expect(await exists(build.dir)).toBe(false);
    });

    it("removes a dirty worktree on a branch it did not create, keeping the branch", async () => {
      const { build, worktreePath, remove } = await makeBuildOnExistingBranch();
      await writeFile(join(worktreePath, "notes.txt"), "work in progress\n");

      const result = await remove();

      expect(result).toEqual([]);
      expect(await worktreePaths(repo.path)).not.toContain(worktreePath);
      expect(await exists(build.dir)).toBe(false);
      expect(await branches(repo.path)).toContain("feat-y");
    });
  });
});

describe("teardownWorkspace", () => {
  let repo: TmpRepo;
  let home: string;
  const fs = new NodeFileSystem();

  beforeEach(async () => {
    repo = await createTmpRepo({ commit: true });
    home = await realpath(await mkdtemp(join(tmpdir(), "fd-teardown-home-")));
  });

  afterEach(async () => {
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
  });

  const layDownWorkspace = async () => {
    const dir = join(home, "workspaces", buildId);
    await fs.writeFile(join(dir, "CLAUDE.md"), "# fix-login\n");
    await fs.writeFile(join(dir, "plugin", "commands", "p1.md"), "Fix FD-1\n");
    return dir;
  };

  it("removes a workspace with no worktree, touching no worktree or branch", async () => {
    const dir = await layDownWorkspace();
    const worktree = new FakeWorktree();
    const deps = { worktree, fs, home };

    await teardownWorkspace(deps, { dir });

    expect(await exists(dir)).toBe(false);
    expect(worktree.removed).toEqual([]);
    expect(worktree.deletedBranches).toEqual([]);
  });

  it("removes the workspace, its worktree and its branch", async () => {
    const dir = await layDownWorkspace();
    const worktreePath = join(dir, basename(repo.path));
    const worktree = new GitWorktree();
    await worktree.add({ repo: repo.path, base: "main", branch, path: worktreePath, create: true });
    const deps = { worktree, fs, home };

    await teardownWorkspace(deps, {
      dir,
      worktrees: [{ repo: repo.path, base: "main", branch, create: true, path: worktreePath }],
    });

    expect(await exists(dir)).toBe(false);
    expect(await worktreePaths(repo.path)).not.toContain(worktreePath);
    expect(await branches(repo.path)).not.toContain(branch);
  });

  const commitIn = async (path: string) => {
    await writeFile(join(path, "notes.txt"), "work in progress\n");
    await git(path, "add", "notes.txt");
    await git(path, ...committer, "commit", "--quiet", "-m", "wip");
  };

  const layDownWorktree = async () => {
    const dir = await layDownWorkspace();
    const path = join(dir, basename(repo.path));
    const runWorktree = { repo: repo.path, base: "main", branch, create: true, path };
    await new GitWorktree().add(runWorktree);
    return { dir, runWorktree };
  };

  it.each([
    [
      "uncommitted",
      async (path: string) => {
        await writeFile(join(path, "notes.txt"), "work in progress\n");
      },
    ],
    ["committed but unpushed", commitIn],
  ])(
    "keeps a worktree holding %s work with its branch, removes the rest and returns the kept path",
    async (_label, work) => {
      const { dir, runWorktree } = await layDownWorktree();
      await work(runWorktree.path);

      const kept = await teardownWorkspace(
        { worktree: new GitWorktree(), fs },
        { dir, worktrees: [runWorktree] },
      );

      expect(kept).toEqual([{ kind: "worktree", path: runWorktree.path }]);
      expect(await readFile(join(runWorktree.path, "notes.txt"), "utf8")).toBe(
        "work in progress\n",
      );
      expect(await branches(repo.path)).toContain(branch);
      expect(await exists(join(dir, "CLAUDE.md"))).toBe(false);
      expect(await exists(join(dir, "plugin"))).toBe(false);
    },
  );

  it("keeps a branch holding commits whose worktree folder is gone, and says the branch was kept", async () => {
    const { dir, runWorktree } = await layDownWorktree();
    await commitIn(runWorktree.path);
    await rm(runWorktree.path, { recursive: true, force: true });

    const kept = await teardownWorkspace(
      { worktree: new GitWorktree(), fs },
      { dir, worktrees: [runWorktree] },
    );

    expect(kept).toEqual([{ kind: "branch", branch }]);
    expect(await branches(repo.path)).toContain(branch);
    expect(await exists(dir)).toBe(false);
  });
});

describe("teardownWorkspace on a branch it did not create", () => {
  let home: string;
  const fs = new NodeFileSystem();

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), "fd-teardown-existing-")));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const existingBranchWorkspace = async (worktree: FakeWorktree) => {
    const dir = join(home, "workspaces", buildId);
    await fs.writeFile(join(dir, "CLAUDE.md"), "# fix-login\n");
    const runWorktree = {
      repo: "/work/carousell-web",
      base: "main",
      branch: "feat-y",
      create: false,
      path: join(dir, "carousell-web"),
    };
    await worktree.add(runWorktree);
    return { dir, runWorktree };
  };

  it("removes the worktree, never asks about unpushed work or deletes the branch, and says nothing kept", async () => {
    const worktree = new FakeWorktree({ unpushed: ["feat-y"] });
    const hasUnpushed = vi.spyOn(worktree, "hasUnpushed");
    const { dir, runWorktree } = await existingBranchWorkspace(worktree);

    const kept = await teardownWorkspace({ worktree, fs }, { dir, worktrees: [runWorktree] });

    expect(kept).toEqual([]);
    expect(hasUnpushed).not.toHaveBeenCalled();
    expect(worktree.removed).toEqual([runWorktree]);
    expect(worktree.deletedBranches).toEqual([]);
    expect(worktree.branches).toContain("feat-y");
    expect(await exists(dir)).toBe(false);
  });

  it("says nothing kept when the worktree folder is already gone", async () => {
    const worktree = new FakeWorktree();
    const { dir, runWorktree } = await existingBranchWorkspace(worktree);
    await rm(runWorktree.path, { recursive: true, force: true });

    const kept = await teardownWorkspace({ worktree, fs }, { dir, worktrees: [runWorktree] });

    expect(kept).toEqual([]);
    expect(worktree.deletedBranches).toEqual([]);
  });

  it("still keeps a dirty worktree", async () => {
    const worktree = new FakeWorktree();
    const { dir, runWorktree } = await existingBranchWorkspace(worktree);
    const dirty = new FakeWorktree({ dirty: [runWorktree.path] });

    const kept = await teardownWorkspace(
      { worktree: dirty, fs },
      { dir, worktrees: [runWorktree] },
    );

    expect(kept).toEqual([{ kind: "worktree", path: runWorktree.path }]);
    expect(dirty.removed).toEqual([]);
    expect(dirty.deletedBranches).toEqual([]);
    expect(await exists(runWorktree.path)).toBe(true);
  });
});

describe("worktreePreview", () => {
  const home = "/fd-home";
  const worktreePath = `${home}/workspaces/${buildId}/carousell-web`;
  const presentWorktree = () =>
    new FakeFileSystem({ [`${worktreePath}/README.md`]: "# carousell-web" });
  const created = () => [worktreeOf(worktreePath)];
  const preview = (dirtyWorktree: boolean, unpushedBranch: boolean, onBranch = branch) => ({
    dirtyWorktree,
    unpushedBranch,
    worktrees: [{ path: worktreePath, branch: onBranch, dirtyWorktree, unpushedBranch }],
  });

  it("reports a dirty present worktree", async () => {
    const worktree = new FakeWorktree({ dirty: [worktreePath] });

    expect(await worktreePreview({ worktree, fs: presentWorktree() }, created())).toEqual(
      preview(true, false),
    );
  });

  it("reports a clean present worktree on a branch with nothing unpushed as losing nothing", async () => {
    const worktree = new FakeWorktree();

    expect(await worktreePreview({ worktree, fs: presentWorktree() }, created())).toEqual(
      preview(false, false),
    );
  });

  it("reports unpushed commits on a branch Flowdeck made", async () => {
    const worktree = new FakeWorktree({ unpushed: [branch] });

    expect(await worktreePreview({ worktree, fs: presentWorktree() }, created())).toEqual(
      preview(false, true),
    );
  });

  it("never reports unpushed commits on a branch Flowdeck did not make", async () => {
    const worktree = new FakeWorktree({ unpushed: ["feat-y"] });

    expect(
      await worktreePreview({ worktree, fs: presentWorktree() }, [
        worktreeOf(worktreePath, { branch: "feat-y", branchCreated: false }),
      ]),
    ).toEqual(preview(false, false, "feat-y"));
  });

  it("reports nothing for a build with no worktree", async () => {
    const worktree = new FakeWorktree({ dirty: [worktreePath], unpushed: [branch] });

    expect(await worktreePreview({ worktree, fs: new FakeFileSystem() }, [])).toEqual({
      dirtyWorktree: false,
      unpushedBranch: false,
      worktrees: [],
    });
  });
});

describe("a build with a worktree per session container", () => {
  const home = "/fd-home";
  const dir = `${home}/workspaces/${buildId}`;
  const claudeConfig = {
    projectsDir: "/claude-config/projects",
    claudeJson: "/claude-config/.claude.json",
  };
  const android = {
    container: "android",
    repo: "/repos/android",
    base: "main",
    branch: "flowdeck/fix-login-android",
    branchCreated: true,
    path: `${dir}/sessions/android/android`,
  };
  const ios = {
    container: "ios",
    repo: "/repos/ios",
    base: "develop",
    branch: "flowdeck/fix-login-ios",
    branchCreated: true,
    path: `${dir}/sessions/ios/ios`,
  };
  const runWorktree = ({ repo, base, branch, branchCreated, path }: typeof android) => ({
    repo,
    base,
    branch,
    create: branchCreated,
    path,
  });

  const seeded = () =>
    new FakeFileSystem({
      [`${dir}/manifest.json`]: "{}",
      [`${dir}/workspace/CLAUDE.md`]: "# workspace",
      [`${dir}/sessions/android/CLAUDE.md`]: "# android",
      [`${android.path}/README.md`]: "# android",
      [`${dir}/sessions/ios/CLAUDE.md`]: "# ios",
      [`${ios.path}/README.md`]: "# ios",
      [claudeConfig.claudeJson]: JSON.stringify({
        projects: {
          [`${dir}/workspace`]: { trusted: true },
          [android.path]: { trusted: true },
          [ios.path]: { trusted: true },
          "/repos/android": { trusted: true },
        },
      }),
    });

  const setUp = (worktree = new FakeWorktree()) => {
    const fs = seeded();
    const deps = { worktree, fs, pullRequests: new FakePullRequests(), claudeConfig };
    const remove = () => deleteWorkspace(deps, dir, [runWorktree(android), runWorktree(ios)]);
    return { deps, remove, fs, worktree };
  };

  it("deletes every worktree it is given and the build's folder", async () => {
    const { remove, fs, worktree } = setUp();

    const result = await remove();

    expect(worktree.removed.map((removed) => removed.path)).toEqual([android.path, ios.path]);
    expect(worktree.removed).toEqual([
      expect.objectContaining({ ...runWorktree(android), force: true }),
      expect.objectContaining({ ...runWorktree(ios), force: true }),
    ]);
    expect(result).toEqual([]);
    expect(await fs.exists(dir)).toBe(false);
  });

  it("reports every worktree it had to keep", async () => {
    const { deps, remove } = setUp();
    vi.spyOn(deps.worktree, "remove").mockResolvedValue({ worktree: "kept", branch: "kept" });

    const kept = await remove();

    const reported = JSON.stringify(deleteBuildResultSchema.parse({ ok: true, kept }));
    expect(reported).toContain(android.path);
    expect(reported).toContain(ios.path);
  });

  it("still drops the .claude.json projects of every session folder under the build", async () => {
    const { remove, fs } = setUp();

    await remove();

    expect(JSON.parse(await fs.readFile(claudeConfig.claudeJson))).toEqual({
      projects: { "/repos/android": { trusted: true } },
    });
  });

  it("tears down every worktree and the workspace when none holds work", async () => {
    const worktree = new FakeWorktree();
    const fs = seeded();

    await teardownWorkspace(
      { worktree, fs },
      { dir, worktrees: [runWorktree(android), runWorktree(ios)] },
    );

    expect(worktree.removed.map((removed) => removed.path)).toEqual([android.path, ios.path]);
    expect(await fs.exists(dir)).toBe(false);
  });

  it.each<[string, string[]]>([
    ["both", [android.path, ios.path]],
    ["one", [ios.path]],
  ])(
    "keeps every worktree with unchecked work when %s hold it, removing the rest of the build",
    async (_label, dirty) => {
      const worktree = new FakeWorktree({ dirty });
      const fs = seeded();

      await teardownWorkspace(
        { worktree, fs },
        { dir, worktrees: [runWorktree(android), runWorktree(ios)] },
      );

      for (const path of [android.path, ios.path]) {
        expect(await fs.exists(`${path}/README.md`), path).toBe(dirty.includes(path));
      }
      expect(await fs.exists(`${dir}/workspace/CLAUDE.md`)).toBe(false);
      expect(await fs.exists(`${dir}/sessions/android/CLAUDE.md`)).toBe(false);
      expect(await fs.exists(`${dir}/sessions/ios/CLAUDE.md`)).toBe(false);
    },
  );

  it("previews each worktree's dirty and unpushed state", async () => {
    const { fs } = setUp();
    const worktree = new FakeWorktree({ dirty: [android.path], unpushed: [ios.branch] });

    const preview = await worktreePreview({ worktree, fs }, [
      runWorktree(android),
      runWorktree(ios),
    ]);

    expect(preview).toEqual({
      dirtyWorktree: true,
      unpushedBranch: true,
      worktrees: [
        { path: android.path, branch: android.branch, dirtyWorktree: true, unpushedBranch: false },
        { path: ios.path, branch: ios.branch, dirtyWorktree: false, unpushedBranch: true },
      ],
    });
  });
});

describe("claudeProjectFolder", () => {
  it("names a folder the way Claude Code does, every character but a letter or digit made a dash", () => {
    expect(claudeProjectFolder("/Users/me/.flowdeck/workspaces/a_b c")).toBe(
      "-Users-me--flowdeck-workspaces-a-b-c",
    );
  });
});

describe("deleteBuildResultSchema", () => {
  it("reads each kept kind, a plain delete and a refusal", () => {
    const results = [
      { ok: true },
      { ok: true, kept: [{ kind: "worktree", path: "/w" }] },
      { ok: true, kept: [{ kind: "branch", branch: "flowdeck/b" }] },
      { ok: true, kept: [{ kind: "branch", branch: "flowdeck/b", reason: "open-pr" }] },
      { ok: true, kept: [{ kind: "branch", branch: "flowdeck/b", reason: "pr-unknown" }] },
      {
        ok: true,
        kept: [
          { kind: "branch", branch: "flowdeck/b", reason: "remote-moved", remotes: ["origin"] },
        ],
      },
      {
        ok: true,
        kept: [{ kind: "branch", branch: "flowdeck/b", reason: "remote-delete-failed" }],
      },
      { ok: true, kept: [{ kind: "folder", path: "/f" }] },
      { ok: false, message: "no" },
    ];

    expect(results.map((result) => deleteBuildResultSchema.parse(result))).toEqual(results);
  });

  it("rejects a kept thing of an unknown kind", () => {
    expect(
      deleteBuildResultSchema.safeParse({ ok: true, kept: [{ kind: "tag", path: "/t" }] }).success,
    ).toBe(false);
  });
});
