import { z } from "zod";

export type BuildWorktree = {
  container: string;
  repo: string;
  base: string;
  branch: string;
  branchCreated: boolean;
  path: string;
};

export const buildIdentityFile = "build.json";

export const buildIdentitySchema = z.strictObject({
  name: z.string(),
  createdAt: z.number(),
  containers: z.array(
    z.strictObject({
      container: z.string(),
      repo: z.string(),
      base: z.string(),
      branch: z.string(),
      branchCreated: z.boolean(),
      worktree: z.string(),
    }),
  ),
});

export type BuildIdentity = z.infer<typeof buildIdentitySchema>;

export function buildIdentity({
  name,
  createdAt,
  worktrees,
}: {
  name: string;
  createdAt: number;
  worktrees: readonly BuildWorktree[];
}): BuildIdentity {
  return {
    name,
    createdAt,
    containers: worktrees.map(({ container, repo, base, branch, branchCreated, path }) => ({
      container,
      repo,
      base,
      branch,
      branchCreated,
      worktree: path,
    })),
  };
}
