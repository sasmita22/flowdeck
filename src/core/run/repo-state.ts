import { z } from "zod";

const count = z.number().int().nonnegative();

export const repoStateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("read"),
    branch: z.string().nullable(),
    head: z.string(),
    upstream: z.object({ name: z.string(), ahead: count, behind: count }).nullable(),
    staged: count,
    unstaged: count,
    untracked: count,
  }),
  z.object({ kind: z.literal("unreadable") }),
]);
export type RepoState = z.infer<typeof repoStateSchema>;
