import { flowDataPath } from "./flow-data.js";

export type VerifyFileSystem = {
  list(dir: string): Promise<string[]>;
  folders(dir: string): Promise<string[]>;
  readFile(path: string): Promise<string>;
};

const manifestPath = "manifest.json";

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

const pluginFolder = "plugin";
const skillsFolder = ".claude/skills";
export const workspaceRootFiles = [manifestPath, flowDataPath, ".claude/settings.json"];
const containerRootFiles = ["CLAUDE.md", "settings.json"];

type Listing = { paths: string[]; read(path: string): Promise<string> };

async function listOrMissing(fs: VerifyFileSystem, dir: string): Promise<string[] | undefined> {
  try {
    return await fs.list(dir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

async function readOrMissing(fs: VerifyFileSystem, path: string): Promise<string | undefined> {
  try {
    return await fs.readFile(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

const containerRoots = async (fs: VerifyFileSystem, dir: string): Promise<string[]> => [
  "workspace",
  ...(await fs.folders(`${dir}/sessions`)).map((slug) => `sessions/${slug}`),
];

export async function workspaceListing(
  fs: VerifyFileSystem,
  dir: string,
  rootFiles: readonly string[],
): Promise<Listing | undefined> {
  const root = new Map<string, string>();
  const plugins: string[] = [];
  for (const container of await containerRoots(fs, dir)) {
    const plugin = await listOrMissing(fs, `${dir}/${container}/${pluginFolder}`);
    if (plugin === undefined) continue;
    plugins.push(...plugin.map((path) => `${container}/${pluginFolder}/${path}`));
    for (const file of containerRootFiles) {
      const path = `${container}/${file}`;
      const content = await readOrMissing(fs, `${dir}/${path}`);
      if (content !== undefined) root.set(path, content);
    }
  }
  if (plugins.length === 0) return undefined;
  const skills = (await listOrMissing(fs, `${dir}/${skillsFolder}`)) ?? [];
  plugins.push(...skills.map((path) => `${skillsFolder}/${path}`));
  for (const path of rootFiles) {
    const content = await readOrMissing(fs, `${dir}/${path}`);
    if (content !== undefined) root.set(path, content);
  }
  return {
    paths: [...root.keys(), ...plugins],
    read: async (path) => root.get(path) ?? fs.readFile(`${dir}/${path}`),
  };
}
