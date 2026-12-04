import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createDiskBuildProgressStore } from "../src/adapters/node-fs/disk-build-progress-store.js";
import type { PendingBuild, StoredBuildEvent } from "../src/core/run/build-progress.js";

export const buildProgressOf = (home: string) => createDiskBuildProgressStore(home);

export const pendingBuildsOnDisk = (home: string): PendingBuild[] => {
  const root = join(home, "build-progress");
  if (!existsSync(root)) return [];
  const progress = buildProgressOf(home);
  return readdirSync(root)
    .flatMap((id) => progress.pendingBuild(id) ?? [])
    .sort((a, b) => a.startedAt - b.startedAt);
};

export const buildEventsOnDisk = (home: string, pendingId?: string): StoredBuildEvent[] => {
  const progress = buildProgressOf(home);
  const ids = pendingId === undefined ? pendingBuildsOnDisk(home).map(({ id }) => id) : [pendingId];
  return ids.flatMap((id) => progress.buildEvents(id));
};
