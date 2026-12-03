import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { WorktreeRemoval } from "../../core/run/workspace.js";
import type {
  Worktree,
  WorktreeAddOptions,
  WorktreeCheckout,
  WorktreeRemoveOptions,
} from "../../ports/worktree.js";

const run = promisify(execFile);

function stderrOf(error: unknown): string {
  return error instanceof Error && "stderr" in error ? String(error.stderr).trim() : "";
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function succeeds(args: string[]): Promise<boolean> {
  try {
    await run("git", args);
    return true;
  } catch {
    return false;
  }
}

export class GitWorktree implements Worktree {
  async add({ repo, base, branch, path, create }: WorktreeAddOptions): Promise<void> {
    if (!(await succeeds(["-C", repo, "rev-parse", "--git-dir"]))) {
      throw new Error(`${repo} is not a git repository`);
    }
    if (!(await succeeds(["-C", repo, "rev-parse", "--verify", "--quiet", `${base}^{commit}`]))) {
      throw new Error(`Base branch ${base} not found in ${repo}`);
    }
    try {
      const target = create ? ["-b", branch, path, base] : [path, branch];
      await run("git", ["-C", repo, "worktree", "add", ...target]);
    } catch (error) {
      throw new Error(stderrOf(error) || `git worktree add failed in ${repo}`, { cause: error });
    }
  }

  async remove({
    repo,
    base,
    branch,
    path,
    create,
    force = false,
  }: WorktreeRemoveOptions): Promise<WorktreeRemoval> {
    const removeArgs = force || !(await exists(path)) ? ["--force", path] : [path];
    await succeeds(["-C", repo, "worktree", "remove", ...removeArgs]);
    if (await exists(path)) return { worktree: "kept", branch: "kept" };
    if (!create) return { worktree: "removed", branch: "kept" };
    const ref = `refs/heads/${branch}`;
    if (!(await succeeds(["-C", repo, "rev-parse", "--verify", "--quiet", ref]))) {
      return { worktree: "removed", branch: "removed" };
    }
    if (!force && !(await succeeds(["-C", repo, "merge-base", "--is-ancestor", ref, base]))) {
      return { worktree: "removed", branch: "kept" };
    }
    try {
      await run("git", ["-C", repo, "branch", "-D", branch]);
    } catch (error) {
      throw new Error(stderrOf(error) || `git branch -D ${branch} failed in ${repo}`, {
        cause: error,
      });
    }
    return { worktree: "removed", branch: "removed" };
  }

  async isDirty(path: string): Promise<boolean> {
    const { stdout } = await run("git", ["-C", path, "status", "--porcelain"]);
    return stdout.trim() !== "";
  }

  async hasUnpushed(repo: string, branch: string, base: string): Promise<boolean> {
    const { stdout } = await run("git", [
      "-C",
      repo,
      "rev-list",
      `refs/heads/${branch}`,
      "--not",
      base,
      "--remotes",
    ]);
    return stdout.trim() !== "";
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    try {
      await run("git", ["-C", repo, "branch", "-D", branch]);
    } catch (error) {
      throw new Error(stderrOf(error) || `git branch -D ${branch} failed in ${repo}`, {
        cause: error,
      });
    }
  }

  async branchTip(repo: string, branch: string): Promise<string | undefined> {
    try {
      const ref = `refs/heads/${branch}^{commit}`;
      const { stdout } = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", ref]);
      return stdout.trim();
    } catch {
      return undefined;
    }
  }

  async deleteRemoteBranch(repo: string, branch: string, tip: string): Promise<string[]> {
    const ref = `refs/heads/${branch}`;
    const { stdout } = await run("git", ["-C", repo, "remote"]);
    const moved: string[] = [];
    for (const remote of stdout.split("\n").filter((name) => name !== "")) {
      const heads = await run("git", ["-C", repo, "ls-remote", "--heads", remote, ref]);
      const line = heads.stdout.split("\n").find((entry) => entry.endsWith(`\t${ref}`));
      if (line === undefined) continue;
      if (line.split("\t")[0] !== tip) {
        moved.push(remote);
        continue;
      }
      try {
        await run("git", [
          "-C",
          repo,
          "push",
          `--force-with-lease=${ref}:${tip}`,
          remote,
          "--delete",
          ref,
        ]);
      } catch (error) {
        const fallback = `git push ${remote} --delete ${branch} failed in ${repo}`;
        throw new Error(stderrOf(error) || fallback, { cause: error });
      }
    }
    return moved;
  }

  async checkoutAt(path: string): Promise<WorktreeCheckout | undefined> {
    try {
      if (!(await stat(join(path, ".git"))).isFile()) return undefined;
      const { stdout } = await run("git", [
        "-C",
        path,
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
      ]);
      const [top, repo] = stdout.trim().split("\n");
      if (top === undefined || repo === undefined) return undefined;
      if (top !== (await realpath(path))) return undefined;
      const branch = await run("git", ["-C", path, "symbolic-ref", "-q", "--short", "HEAD"])
        .then(({ stdout: name }) => name.trim())
        .catch(() => "");
      return branch === "" ? { path: top, repo } : { path: top, repo, branch };
    } catch {
      return undefined;
    }
  }

  async switchBranch(path: string, branch: string): Promise<"switched" | "dirty"> {
    if (await this.isDirty(path)) return "dirty";
    await run("git", ["-C", path, "switch", branch]);
    return "switched";
  }
}
