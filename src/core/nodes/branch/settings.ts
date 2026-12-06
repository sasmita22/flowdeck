import { z } from "zod";

export const settings = z
  .object({
    variable: z.string(),
  })
  .strict();

export type BranchSettings = z.infer<typeof settings>;
