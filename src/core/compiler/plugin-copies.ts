import type { BuildFile, ManifestContainer } from "./lower.js";
import { containerRoot } from "./pieces.js";

export const pluginCopiesFolder = ".claude/skills";

type CopiedContainer = Pick<ManifestContainer, "kind" | "slug" | "prefix">;

const copyFolder = (container: CopiedContainer) => `${pluginCopiesFolder}/${container.prefix}/`;

export function pluginCopies(
  files: readonly BuildFile[],
  containers: readonly CopiedContainer[],
): BuildFile[] {
  return containers.flatMap((container) => {
    const plugin = `${containerRoot(container)}/plugin/`;
    return files
      .filter((file) => file.path.startsWith(plugin) && !file.path.startsWith(`${plugin}hooks/`))
      .map((file) => ({
        path: `${copyFolder(container)}${file.path.slice(plugin.length)}`,
        content: file.content,
      }));
  });
}

export function withPluginCopies(
  files: readonly BuildFile[],
  containers: readonly CopiedContainer[],
): BuildFile[] {
  const folders = containers.map(copyFolder);
  const sources = files.filter((file) => !folders.some((folder) => file.path.startsWith(folder)));
  return [...sources, ...pluginCopies(sources, containers)];
}
