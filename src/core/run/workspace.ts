export type RunWorktree = {
  repo: string;
  base: string;
  branch: string;
  create: boolean;
  path: string;
};

export type WorktreeRemoval = { worktree: "removed" | "kept"; branch: "removed" | "kept" };

export const repoFolder = (repo: string): string =>
  repo.replace(/\/+$/, "").split("/").at(-1) ?? repo;

export const workspaceFolder = (dir: string): string => `${dir}/workspace`;

export const sessionFolder = (dir: string, slug: string): string => `${dir}/sessions/${slug}`;

export const sessionWorktree = (dir: string, slug: string): string => `${dir}/${slug}`;

export const runsFolder = (dir: string): string => `${dir}/runs`;

export const buildFolderOf = (workspaceFolderPath: string): string =>
  workspaceFolderPath.replace(/\/workspace$/, "");

export const sessionFolderFor = (workspaceFolderPath: string, worktree: string): string =>
  sessionFolder(buildFolderOf(workspaceFolderPath), repoFolder(worktree));
