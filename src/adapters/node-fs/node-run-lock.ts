import { open, rm, stat } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { stateLockFile } from "../../core/run/run-folder.js";
import type { RunLock } from "../../ports/run-lock.js";

const retryMs = 10;
const waitMs = 2000;
const staleMs = 10_000;

const isStale = async (lock: string): Promise<boolean> => {
  try {
    return Date.now() - (await stat(lock)).mtimeMs > staleMs;
  } catch {
    return false;
  }
};

const take = async (lock: string): Promise<boolean> => {
  try {
    await (await open(lock, "wx")).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
};

const acquire = async (runDir: string): Promise<string> => {
  const lock = `${runDir}/${stateLockFile}`;
  const deadline = Date.now() + waitMs;
  while (!(await take(lock))) {
    if (await isStale(lock)) {
      await rm(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`${lock} is held by another writer`);
    await sleep(retryMs);
  }
  return lock;
};

export function createNodeRunLock(): RunLock {
  return {
    async withLock<T>(runDir: string, work: () => Promise<T>): Promise<T> {
      const lock = await acquire(runDir);
      try {
        return await work();
      } finally {
        await rm(lock, { force: true });
      }
    },
  };
}
