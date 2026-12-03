import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitWorktree } from "../../../src/adapters/git/worktree.js";
import { isValidBranchName } from "../../../src/core/run/branch-name.js";
import { createTmpRepo, type TmpRepo } from "../../fixtures/tmp-repo.js";

const run = promisify(execFile);

const committer = ["-c", "user.name=Flowdeck Test", "-c", "user.email=test@flowdeck.invalid"];

async function git(repo: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-C", repo, ...args]);
  return stdout;
}

const worktreePaths = async (repo: string): Promise<string[]> =>
  (await git(repo, "worktree", "list", "--porcelain"))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));

const branches = async (repo: string): Promise<string> =>
  git(repo, "branch", "--list", "--format=%(refname:short)");

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe("GitWorktree", () => {
  let repo: TmpRepo;
  let target: string;
  const worktree = new GitWorktree();

  beforeEach(async () => {
    repo = await createTmpRepo({ commit: true });
    target = await realpath(await mkdtemp(join(tmpdir(), "fd-worktrees-")));
  });

  afterEach(async () => {
    await repo.cleanup();
    await rm(target, { recursive: true, force: true });
  });

  it("adds a worktree on a new branch cut from the base", async () => {
    const path = join(target, "abcd1234");

    await worktree.add({
      repo: repo.path,
      base: "main",
      branch: "flowdeck/abcd1234",
      path,
      create: true,
    });

    expect(await worktreePaths(repo.path)).toContain(path);
    expect(await branches(repo.path)).toContain("flowdeck/abcd1234");
    expect((await git(path, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe("flowdeck/abcd1234");
  });

  it("rejects a base branch that does not exist, naming it, and adds nothing", async () => {
    const path = join(target, "abcd1234");
    const branchesBefore = await branches(repo.path);

    await expect(
      worktree.add({
        repo: repo.path,
        base: "nope",
        branch: "flowdeck/abcd1234",
        path,
        create: true,
      }),
    ).rejects.toThrow("nope");

    expect(await worktreePaths(repo.path)).toEqual([repo.path]);
    expect(await branches(repo.path)).toBe(branchesBefore);
    expect(await exists(path)).toBe(false);
  });

  it("rejects a folder that is not a git repository, naming it", async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), "fd-plain-")));
    try {
      await expect(
        worktree.add({
          repo: plain,
          base: "main",
          branch: "flowdeck/abcd1234",
          path: join(target, "abcd1234"),
          create: true,
        }),
      ).rejects.toThrow(plain);
    } finally {
      await rm(plain, { recursive: true, force: true });
    }
  });

  it("rejects a branch that already exists and leaves the first worktree alone", async () => {
    const first = join(target, "first");
    const second = join(target, "second");
    await worktree.add({
      repo: repo.path,
      base: "main",
      branch: "flowdeck/abcd1234",
      path: first,
      create: true,
    });

    await expect(
      worktree.add({
        repo: repo.path,
        base: "main",
        branch: "flowdeck/abcd1234",
        path: second,
        create: true,
      }),
    ).rejects.toThrow();

    expect(await worktreePaths(repo.path)).toEqual([repo.path, first]);
    expect((await git(first, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(
      "flowdeck/abcd1234",
    );
  });

  const addRunWorktree = async () => {
    const options = {
      repo: repo.path,
      base: "main",
      branch: "flowdeck/abcd1234",
      path: join(target, "abcd1234"),
      create: true,
    };
    await worktree.add(options);
    return options;
  };

  it("removes a clean worktree with no commits of its own, together with its branch", async () => {
    const options = await addRunWorktree();

    expect(await worktree.remove(options)).toEqual({ worktree: "removed", branch: "removed" });

    expect(await worktreePaths(repo.path)).toEqual([repo.path]);
    expect(await branches(repo.path)).toBe("main\n");
    expect(await exists(options.path)).toBe(false);
  });

  it("keeps a worktree holding an untracked file, and its branch", async () => {
    const options = await addRunWorktree();
    await writeFile(join(options.path, "made.txt"), "the run's work\n");

    expect(await worktree.remove(options)).toEqual({ worktree: "kept", branch: "kept" });

    expect(await worktreePaths(repo.path)).toEqual([repo.path, options.path]);
    expect(await branches(repo.path)).toContain("flowdeck/abcd1234");
    expect(await readFile(join(options.path, "made.txt"), "utf8")).toBe("the run's work\n");
  });

  it("force-removes a worktree holding an untracked file, together with its branch", async () => {
    const options = await addRunWorktree();
    await writeFile(join(options.path, "made.txt"), "the run's work\n");

    expect(await worktree.remove({ ...options, force: true })).toEqual({
      worktree: "removed",
      branch: "removed",
    });

    expect(await worktreePaths(repo.path)).toEqual([repo.path]);
    expect(await branches(repo.path)).toBe("main\n");
    expect(await exists(options.path)).toBe(false);
  });

  it("force-removes a worktree together with a branch that holds a commit of its own", async () => {
    const options = await addRunWorktree();
    await commitIn(options.path, "made.txt");

    expect(await worktree.remove({ ...options, force: true })).toEqual({
      worktree: "removed",
      branch: "removed",
    });

    expect(await worktreePaths(repo.path)).toEqual([repo.path]);
    expect(await branches(repo.path)).toBe("main\n");
  });

  it("removes a clean worktree but keeps a branch that holds a commit of its own", async () => {
    const options = await addRunWorktree();
    await writeFile(join(options.path, "made.txt"), "committed\n");
    await git(options.path, "add", "made.txt");
    await git(options.path, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "work");
    const tip = (await git(repo.path, "rev-parse", "flowdeck/abcd1234")).trim();

    expect(await worktree.remove(options)).toEqual({ worktree: "removed", branch: "kept" });

    expect(await worktreePaths(repo.path)).toEqual([repo.path]);
    expect((await git(repo.path, "rev-parse", "flowdeck/abcd1234")).trim()).toBe(tip);
  });

  it("clears its own entry when the folder is already gone, leaving the user's other worktrees alone", async () => {
    const options = await addRunWorktree();
    const theirs = join(target, "theirs");
    await git(repo.path, "worktree", "add", "-b", "their-work", theirs, "main");
    await rm(theirs, { recursive: true, force: true });
    await rm(options.path, { recursive: true, force: true });

    expect(await worktree.remove(options)).toEqual({ worktree: "removed", branch: "removed" });
    await worktree.remove(options);

    expect(await worktreePaths(repo.path)).toEqual([repo.path, theirs]);
    expect(await branches(repo.path)).toBe("main\ntheir-work\n");
  });

  const commitIn = async (folder: string, file: string): Promise<void> => {
    await writeFile(join(folder, file), `${file}\n`);
    await git(folder, "add", file);
    await git(folder, ...committer, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", file);
  };

  it("adds a worktree on a new branch named the way the branch rules accept", async () => {
    const path = join(target, "x-2");
    const branch = "flowdeck/x-2";
    expect(isValidBranchName(branch)).toBe(true);

    await worktree.add({ repo: repo.path, base: "main", branch, path, create: true });

    expect((await git(path, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(branch);
  });

  describe("on a branch it did not create", () => {
    const userBranch = "feat-y";

    it("adds a worktree on the existing branch at its own commit, creating no branch", async () => {
      await git(repo.path, "checkout", "--quiet", "-b", userBranch);
      await commitIn(repo.path, "theirs.txt");
      await git(repo.path, "checkout", "--quiet", "main");
      const tip = (await git(repo.path, "rev-parse", userBranch)).trim();
      const path = join(target, "feat-y");

      await worktree.add({
        repo: repo.path,
        base: "main",
        branch: userBranch,
        path,
        create: false,
      });

      expect(await worktreePaths(repo.path)).toEqual([repo.path, path]);
      expect((await git(path, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(userBranch);
      expect((await git(path, "rev-parse", "HEAD")).trim()).toBe(tip);
      expect(await branches(repo.path)).toBe("feat-y\nmain\n");
    });

    it("refuses the branch checked out in the main checkout, naming where, and adds nothing", async () => {
      const path = join(target, "main");

      await expect(
        worktree.add({ repo: repo.path, base: "main", branch: "main", path, create: false }),
      ).rejects.toThrow(repo.path);

      expect(await worktreePaths(repo.path)).toEqual([repo.path]);
      expect(await exists(path)).toBe(false);
    });

    it("keeps the branch on removal even when the base already holds all its commits", async () => {
      await git(repo.path, "branch", userBranch);
      const path = join(target, "feat-y");
      await git(repo.path, "worktree", "add", "--quiet", path, userBranch);

      expect(
        await worktree.remove({
          repo: repo.path,
          base: "main",
          branch: userBranch,
          path,
          create: false,
        }),
      ).toEqual({ worktree: "removed", branch: "kept" });

      expect(await worktreePaths(repo.path)).toEqual([repo.path]);
      expect(await branches(repo.path)).toBe("feat-y\nmain\n");
    });
  });

  const addBuildWorktree = async () => {
    const path = join(target, "1a2b3c4d", "repo");
    const branch = "flowdeck/fix-login-1a2b3c4d";
    await worktree.add({ repo: repo.path, base: "main", branch, path, create: true });
    return { path, branch };
  };

  it("reads a fresh worktree as clean", async () => {
    const { path } = await addBuildWorktree();

    expect(await worktree.isDirty(path)).toBe(false);
  });

  it("reads a worktree holding an untracked file as dirty", async () => {
    const { path } = await addBuildWorktree();
    await writeFile(join(path, "made.txt"), "work\n");

    expect(await worktree.isDirty(path)).toBe(true);
  });

  it("reads a worktree with a changed tracked file as dirty", async () => {
    const { path } = await addBuildWorktree();
    await commitIn(path, "made.txt");
    await writeFile(join(path, "made.txt"), "changed\n");

    expect(await worktree.isDirty(path)).toBe(true);
  });

  const currentBranch = async (path: string) =>
    (await git(path, "branch", "--show-current")).trim();

  it("refuses to switch a worktree holding an uncommitted change, leaving its branch", async () => {
    const { path, branch } = await addBuildWorktree();
    await git(repo.path, "branch", "feature/other");
    await writeFile(join(path, "made.txt"), "work\n");

    expect(await worktree.switchBranch(path, "feature/other")).toBe("dirty");
    expect(await currentBranch(path)).toBe(branch);
  });

  it("switches a clean worktree to an existing branch", async () => {
    const { path } = await addBuildWorktree();
    await git(repo.path, "branch", "feature/other");

    expect(await worktree.switchBranch(path, "feature/other")).toBe("switched");
    expect(await currentBranch(path)).toBe("feature/other");
  });

  it("finds nothing unpushed on a branch with no commits of its own, in a repo with no remote", async () => {
    const { branch } = await addBuildWorktree();

    expect(await worktree.hasUnpushed(repo.path, branch, "main")).toBe(false);
  });

  it("finds a commit of the branch's own as unpushed in a repo with no remote", async () => {
    const { path, branch } = await addBuildWorktree();
    await commitIn(path, "made.txt");

    expect(await worktree.hasUnpushed(repo.path, branch, "main")).toBe(true);
  });

  it("finds nothing unpushed once the branch's commits are on the base", async () => {
    const { path, branch } = await addBuildWorktree();
    await commitIn(path, "made.txt");
    await git(repo.path, "merge", "--quiet", "--ff-only", branch);

    expect(await worktree.hasUnpushed(repo.path, branch, "main")).toBe(false);
  });

  describe("with a remote", () => {
    let remote: string;

    beforeEach(async () => {
      remote = await realpath(await mkdtemp(join(tmpdir(), "fd-remote-")));
      await run("git", ["init", "--quiet", "--bare", remote]);
      await git(repo.path, "remote", "add", "origin", remote);
      await git(repo.path, "push", "--quiet", "origin", "main");
    });

    afterEach(async () => {
      await rm(remote, { recursive: true, force: true });
    });

    it("finds nothing unpushed once the branch's commits are on a remote ref", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "made.txt");
      await git(path, "push", "--quiet", "origin", branch);

      expect(await worktree.hasUnpushed(repo.path, branch, "main")).toBe(false);
    });

    it("finds a commit made after the last push as unpushed", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "pushed.txt");
      await git(path, "push", "--quiet", "origin", branch);
      await commitIn(path, "local.txt");

      expect(await worktree.hasUnpushed(repo.path, branch, "main")).toBe(true);
    });

    const remoteHeads = async (remotePath: string): Promise<string[]> =>
      (await git(repo.path, "ls-remote", "--heads", remotePath))
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split("\t")[1] ?? "");

    it("deletes the branch from every remote that holds it", async () => {
      const mirror = await realpath(await mkdtemp(join(tmpdir(), "fd-remote-")));
      try {
        await run("git", ["init", "--quiet", "--bare", mirror]);
        await git(repo.path, "remote", "add", "mirror", mirror);
        const { path, branch } = await addBuildWorktree();
        await commitIn(path, "made.txt");
        await git(path, "push", "--quiet", "origin", branch);
        await git(path, "push", "--quiet", "mirror", branch);
        expect(await remoteHeads(remote)).toContain(`refs/heads/${branch}`);
        expect(await remoteHeads(mirror)).toContain(`refs/heads/${branch}`);

        const tip = await worktree.branchTip(repo.path, branch);

        expect(await worktree.deleteRemoteBranch(repo.path, branch, tip ?? "")).toEqual([]);
        expect(await remoteHeads(remote)).toEqual(["refs/heads/main"]);
        expect(await remoteHeads(mirror)).toEqual([]);
      } finally {
        await rm(mirror, { recursive: true, force: true });
      }
    });

    it("leaves every remote as it was when none holds the branch", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "made.txt");

      const moved = await worktree.deleteRemoteBranch(
        repo.path,
        branch,
        (await git(path, "rev-parse", "HEAD")).trim(),
      );

      expect(moved).toEqual([]);
      expect(await remoteHeads(remote)).toEqual(["refs/heads/main"]);
      expect(await branches(repo.path)).toContain(branch);
    });

    it("keeps a remote's same-named branch that points at another commit, and names that remote", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "theirs.txt");
      await git(path, "push", "--quiet", "origin", branch);
      const theirs = (await git(path, "rev-parse", "HEAD")).trim();
      await git(path, "reset", "--quiet", "--hard", "main");
      await commitIn(path, "ours.txt");
      const tip = await worktree.branchTip(repo.path, branch);

      expect(await worktree.deleteRemoteBranch(repo.path, branch, tip ?? "")).toEqual(["origin"]);
      expect(await git(repo.path, "ls-remote", "--heads", remote, `refs/heads/${branch}`)).toBe(
        `${theirs}\trefs/heads/${branch}\n`,
      );
    });

    it("leaves the remote's other branches alone", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "made.txt");
      await git(path, "push", "--quiet", "origin", branch);
      await git(repo.path, "branch", "theirs");
      await git(repo.path, "push", "--quiet", "origin", "theirs");

      await worktree.deleteRemoteBranch(
        repo.path,
        branch,
        (await git(path, "rev-parse", "HEAD")).trim(),
      );

      expect(await remoteHeads(remote)).toEqual(["refs/heads/main", "refs/heads/theirs"]);
    });

    it("throws git's own words when the remote refuses the delete, keeping the branch there", async () => {
      const { path, branch } = await addBuildWorktree();
      await commitIn(path, "made.txt");
      await git(path, "push", "--quiet", "origin", branch);
      const hook = join(remote, "hooks", "pre-receive");
      await writeFile(hook, "#!/bin/sh\necho 'deletes are not allowed here' >&2\nexit 1\n", {
        mode: 0o755,
      });

      await expect(
        worktree.deleteRemoteBranch(
          repo.path,
          branch,
          (await git(path, "rev-parse", "HEAD")).trim(),
        ),
      ).rejects.toThrow(/deletes are not allowed here/);
      expect(await remoteHeads(remote)).toContain(`refs/heads/${branch}`);
    });
  });

  it("reads a branch's tip commit", async () => {
    const { path, branch } = await addBuildWorktree();
    await commitIn(path, "made.txt");

    expect(await worktree.branchTip(repo.path, branch)).toBe(
      (await git(path, "rev-parse", "HEAD")).trim(),
    );
  });

  it("reads no tip for a branch that is not there", async () => {
    expect(await worktree.branchTip(repo.path, "flowdeck/missing")).toBeUndefined();
  });

  it("reads no tip for a branch that is not there, though a tag has its name", async () => {
    await git(repo.path, "tag", "flowdeck/missing");

    expect(await worktree.branchTip(repo.path, "flowdeck/missing")).toBeUndefined();
  });

  it("deletes a branch holding commits of its own once its worktree is gone, leaving other branches", async () => {
    const { path, branch } = await addBuildWorktree();
    await commitIn(path, "made.txt");
    await git(repo.path, "branch", "theirs");
    await git(repo.path, "worktree", "remove", path);

    await worktree.deleteBranch(repo.path, branch);

    expect(await branches(repo.path)).toBe("main\ntheirs\n");
  });

  describe("reading the checkout of a folder", () => {
    it("reads the repo and branch of a worktree folder", async () => {
      const path = join(target, "x");
      await worktree.add({
        repo: repo.path,
        base: "main",
        branch: "flowdeck/x",
        path,
        create: true,
      });

      expect(await worktree.checkoutAt(path)).toEqual({
        path,
        repo: join(repo.path, ".git"),
        branch: "flowdeck/x",
      });
    });

    it("reads the repo and no branch of a detached worktree folder", async () => {
      const path = join(target, "detached");
      await git(repo.path, "worktree", "add", "--detach", path);

      expect(await worktree.checkoutAt(path)).toStrictEqual({
        path,
        repo: join(repo.path, ".git"),
      });
    });

    it("reads nothing at the repo's main checkout", async () => {
      expect(await worktree.checkoutAt(repo.path)).toBeUndefined();
    });

    it("reads nothing in a folder inside a worktree", async () => {
      const path = join(target, "x");
      await worktree.add({
        repo: repo.path,
        base: "main",
        branch: "flowdeck/x",
        path,
        create: true,
      });
      await mkdir(join(path, "sub"));

      expect(await worktree.checkoutAt(join(path, "sub"))).toBeUndefined();
    });

    it("reads nothing at a worktree folder whose git work tree is elsewhere", async () => {
      const path = join(target, "x");
      const elsewhere = join(target, "elsewhere");
      await mkdir(elsewhere);
      await git(repo.path, "worktree", "add", "--detach", path);
      await git(repo.path, "config", "extensions.worktreeConfig", "true");
      await git(path, "config", "--worktree", "core.worktree", elsewhere);

      expect(await worktree.checkoutAt(path)).toBeUndefined();
    });

    it("reads nothing in a folder outside any repo", async () => {
      expect(await worktree.checkoutAt(target)).toBeUndefined();
    });
  });
});
