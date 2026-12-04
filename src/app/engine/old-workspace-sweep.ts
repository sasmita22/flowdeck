import { dirname, join } from "node:path";
import { workspaceDir } from "../../core/compiler/build.js";
import { isOldWorkspace } from "../../core/run/workspace-reader.js";
import type { FileSystem } from "../../ports/file-system.js";
import type { Worktree, WorktreeCheckout } from "../../ports/worktree.js";

export const oldWorkspaceMigration = "031_drop_build_and_run_tables";

type OldWorkspaceSweepDeps = {
  home: string;
  fs: Pick<FileSystem, "exists" | "readFile" | "folders" | "removeTree" | "realPath">;
  worktree: Pick<Worktree, "checkoutAt" | "isDirty" | "remove">;
  migrations: MigrationReport;
  sessionsAtStart: readonly string[];
  sessionSocketPath: (name: string) => Promise<string | undefined>;
  endSession: (name: string) => Promise<void>;
  log: (line: string) => void;
};

type MigrationReport = { applied: readonly string[]; existedBefore: boolean };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const sweepsOldWorkspaces = ({ applied, existedBefore }: MigrationReport): boolean =>
  existedBefore && applied.includes(oldWorkspaceMigration);

export async function sweepOldWorkspaces(deps: OldWorkspaceSweepDeps): Promise<void> {
  if (!sweepsOldWorkspaces(deps.migrations)) return;
  await endSessionsOfHome(deps);
  const workspaces = join(deps.home, "workspaces");
  for (const id of await deps.fs.folders(workspaces)) {
    try {
      if (await isOldWorkspace(deps.fs, deps.home, id)) await sweepWorkspace(deps, id);
    } catch (error) {
      deps.log(`engine: old workspace ${id} not swept (${messageOf(error)})`);
    }
  }
}

async function endSessionsOfHome(deps: OldWorkspaceSweepDeps): Promise<void> {
  const homeSockets = `${await deps.fs.realPath(join(deps.home, "sockets"))}/`;
  for (const name of deps.sessionsAtStart) {
    try {
      const socket = await deps.sessionSocketPath(name);
      if (socket === undefined) continue;
      if (!`${await deps.fs.realPath(dirname(socket))}/`.startsWith(homeSockets)) continue;
      await deps.endSession(name);
    } catch (error) {
      deps.log(`engine: old workspace session ${name} not ended (${messageOf(error)})`);
    }
  }
}

async function checkoutsIn(deps: OldWorkspaceSweepDeps, dir: string) {
  const under = async (folder: string) =>
    (await deps.fs.folders(folder)).map((name) => join(folder, name));
  const sessions = await under(join(dir, "sessions"));
  const candidates = [...(await under(dir)), ...(await Promise.all(sessions.map(under))).flat()];
  const found = await Promise.all(candidates.map((path) => readCheckout(deps, path)));
  return {
    checkouts: found.flatMap((each) => (each.kind === "checkout" ? [each.checkout] : [])),
    unreadable: found.flatMap((each) => (each.kind === "unreadable" ? [each] : [])),
  };
}

type Candidate =
  | { kind: "checkout"; checkout: WorktreeCheckout }
  | { kind: "unreadable"; path: string; reason: string }
  | { kind: "none" };

async function readCheckout(deps: OldWorkspaceSweepDeps, path: string): Promise<Candidate> {
  const read = await deps.worktree.checkoutAt(path).then(
    (checkout) => ({ checkout, reason: "git cannot read its checkout" }),
    (error: unknown) => ({ checkout: undefined, reason: messageOf(error) }),
  );
  if (read.checkout !== undefined) return { kind: "checkout", checkout: read.checkout };
  if (!(await deps.fs.exists(join(path, ".git")))) return { kind: "none" };
  return { kind: "unreadable", path, reason: read.reason };
}

async function sweepWorkspace(deps: OldWorkspaceSweepDeps, id: string): Promise<void> {
  const dir = workspaceDir(deps.home, id);
  const { checkouts, unreadable } = await checkoutsIn(deps, dir);
  for (const { path, reason } of unreadable) {
    deps.log(`engine: old workspace kept ${path}: ${reason}`);
  }
  let kept = unreadable.length > 0;
  for (const { path, repo, branch } of checkouts) {
    if (await deps.worktree.isDirty(path)) {
      deps.log(
        `engine: old workspace kept worktree ${path} of ${repo}: it has uncommitted changes`,
      );
      kept = true;
      continue;
    }
    const removal = await deps.worktree.remove({
      repo,
      path,
      branch: branch ?? "",
      base: "",
      create: false,
    });
    if (removal.worktree === "kept") {
      deps.log(`engine: old workspace kept worktree ${path} of ${repo}: git did not remove it`);
      kept = true;
    }
  }
  if (!kept) await deps.fs.removeTree(dir);
}
