import { z } from "zod";
import { buildIdentitySchema } from "../compiler/build-identity.js";
import { eventLineSchema, runStatuses } from "./run-folder.js";

export const snapshotKeySchema = z.union([
  z.object({ pendingId: z.string() }),
  z.object({ buildId: z.string() }),
]);

export const buildPictureSchema = z.object({ svg: z.string().nullable() });

export const buildFileContentSchema = z.object({
  path: z.string(),
  sha256: z.string(),
  content: z.string(),
});

export type BuildFileContent = z.infer<typeof buildFileContentSchema>;

export const buildTreeSchema = z.object({ paths: z.array(z.string()) });

export type BuildTree = z.infer<typeof buildTreeSchema>;

export const buildProjectSchema = z.object({
  repoFolder: z.string(),
  path: z.string(),
  branch: z.string(),
  branchCreated: z.boolean(),
  base: z.string(),
  exists: z.boolean(),
  dirty: z.boolean().nullable(),
  unpushed: z.boolean().nullable(),
});

export type BuildProject = z.infer<typeof buildProjectSchema>;

const buildEntrySchema = z.object({
  name: z.string(),
  kind: z.enum(["folder", "file"]),
});

export const buildEntriesSchema = z.array(buildEntrySchema);

export type BuildEntry = z.infer<typeof buildEntrySchema>;

export const pendingBuildTreeSchema = z.object({ paths: z.array(z.string()) });

export type PendingBuildTree = z.infer<typeof pendingBuildTreeSchema>;

export const buildVersionResultSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("built"), id: z.string(), hash: z.string(), dir: z.string() }),
  z.object({ kind: z.literal("started"), pendingId: z.string() }),
  z.object({
    kind: z.literal("error"),
    message: z.string(),
    problems: z
      .array(
        z.object({ node: z.string().optional(), field: z.string().optional(), text: z.string() }),
      )
      .optional(),
  }),
]);

export type BuildVersionResult = z.infer<typeof buildVersionResultSchema>;

export const workspaceBuildSummarySchema = buildIdentitySchema.extend({ id: z.string() });

export type WorkspaceBuildSummary = z.infer<typeof workspaceBuildSummarySchema>;

export const workspaceRunSummarySchema = z.object({
  id: z.string(),
  buildName: z.string(),
  ticket: z.string(),
  status: z.enum(runStatuses),
  step: z.string().nullable(),
});

export type WorkspaceRunSummary = z.infer<typeof workspaceRunSummarySchema>;

export const stepStates = ["failed", "done", "next", "waiting"] as const;

export const workspaceRunDetailSchema = z.object({
  status: z.enum(runStatuses),
  brief: z.string(),
  sessionId: z.string().nullable(),
  resumeCommand: z.string().nullable(),
  events: z.array(eventLineSchema),
  steps: z.array(z.object({ node: z.string(), state: z.enum(stepStates) })),
  sessions: z.array(z.object({ name: z.string(), state: z.string() })),
});

export type WorkspaceRunDetail = z.infer<typeof workspaceRunDetailSchema>;
