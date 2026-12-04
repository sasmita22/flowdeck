import { hashBuild, sha256Hex } from "../../src/core/compiler/hash.js";
import type { BuildFile } from "../../src/core/compiler/lower.js";
import {
  workspaceListing,
  workspaceRootFiles,
  type VerifyFileSystem,
} from "../../src/core/compiler/verify.js";

type VerifyProblem = { path: string; problem: "changed" | "missing" | "extra" };

type VerifyResult = { ok: true } | { ok: false; problems: VerifyProblem[] };

const manifestPath = "manifest.json";

type RecordedManifest = { hash: unknown; files: Record<string, string> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseManifest = (content: string): RecordedManifest | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.files)) return undefined;
  if (!Object.values(parsed.files).every((value) => typeof value === "string")) return undefined;
  return { hash: parsed.hash, files: parsed.files as Record<string, string> };
};

const manifestProblem = (problem: VerifyProblem["problem"]): VerifyResult => ({
  ok: false,
  problems: [{ path: manifestPath, problem }],
});

const byPath = (a: VerifyProblem, b: VerifyProblem) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

export async function verify(
  buildDir: string,
  expectedHash: string,
  deps: { fs: VerifyFileSystem },
): Promise<VerifyResult> {
  const listing = await workspaceListing(deps.fs, buildDir, workspaceRootFiles);
  if (listing === undefined) return manifestProblem("missing");
  const listed = listing.paths;
  if (!listed.includes(manifestPath)) return manifestProblem("missing");
  const manifestContent = await listing.read(manifestPath);
  const manifest = parseManifest(manifestContent);
  if (manifest === undefined) return manifestProblem("changed");

  const problems: VerifyProblem[] = [];
  const read: BuildFile[] = [{ path: manifestPath, content: manifestContent }];
  for (const [path, recorded] of Object.entries(manifest.files)) {
    if (path === manifestPath) continue;
    if (!listed.includes(path)) {
      problems.push({ path, problem: "missing" });
      continue;
    }
    const content = await listing.read(path);
    read.push({ path, content });
    if (sha256Hex(content) !== recorded) problems.push({ path, problem: "changed" });
  }
  for (const path of listed) {
    if (path !== manifestPath && !Object.hasOwn(manifest.files, path)) {
      problems.push({ path, problem: "extra" });
    }
  }
  const manifestChanged =
    Object.hasOwn(manifest.files, manifestPath) ||
    manifest.hash !== expectedHash ||
    (problems.length === 0 && hashBuild(read) !== manifest.hash);
  if (manifestChanged) {
    problems.push({ path: manifestPath, problem: "changed" });
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems: problems.sort(byPath) };
}
