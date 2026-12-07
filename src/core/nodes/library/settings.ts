import { z } from "zod";

const sessionOverride = z.object({
  repo: z.string().optional(),
  branch: z.string().optional(),
  model: z.string().optional(),
});

const inputAssignment = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("value"), value: z.string() }),
  z.object({ kind: z.literal("variable"), name: z.string() }),
]);

export const settings = z.object({
  libraryId: z.string(),
  label: z.string(),
  overrides: z.record(z.string(), sessionOverride).default({}),
  inputs: z.record(z.string(), inputAssignment).optional(),
  outputs: z.record(z.string(), z.string()).default({}),
});
