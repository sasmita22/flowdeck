import type { VariableValues } from "../flow/variables.js";
import { sha256Hex } from "./hash.js";
import type { Manifest } from "./lower.js";

export type BuildSource = { flowId: string; version: number };

export type BuildFileRecord = { path: string; sha256: string };

type BuildNodeRecord = { nodeId: string; type: string; config: unknown; file?: string };

export type NewBuild = {
  id: string;
  hash: string;
  name: string;
  repo: string | null;
  base: string | null;
  branch: string | null;
  branchCreated: boolean | null;
  values: VariableValues;
  dir: string;
  source?: BuildSource;
  files: BuildFileRecord[];
  nodes: BuildNodeRecord[];
  manifest: string;
};

const manifestPath = "manifest.json";

const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

type BuildIdentity = Pick<
  NewBuild,
  "id" | "name" | "repo" | "base" | "branch" | "branchCreated" | "values"
>;

export const manifestFiles = (manifestContent: string): { path: string; sha256: string }[] => {
  const { files } = JSON.parse(manifestContent) as Pick<Manifest, "files">;
  return [
    ...Object.entries(files).map(([path, sha256]) => ({ path, sha256 })),
    { path: manifestPath, sha256: sha256Hex(manifestContent) },
  ].sort(byPath);
};

export function buildRecord(
  dir: string,
  manifestContent: string,
  { id, name, repo, base, branch, branchCreated, values }: BuildIdentity,
  source?: BuildSource,
): NewBuild {
  const manifest = JSON.parse(manifestContent) as Manifest & { hash: string };
  return {
    id,
    hash: manifest.hash,
    name,
    repo,
    base,
    branch,
    branchCreated,
    values,
    dir,
    manifest: manifestContent,
    ...(source === undefined ? {} : { source }),
    files: manifestFiles(manifestContent),
    nodes: manifest.containers
      .flatMap((container) => container.nodes)
      .map((node) => ({
        nodeId: node.id,
        type: node.type,
        config: node.settings,
        ...(node.file === undefined ? {} : { file: node.file }),
      })),
  };
}
