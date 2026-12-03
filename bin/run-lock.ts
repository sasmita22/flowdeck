import { closeSync, openSync, rmSync, statSync } from "node:fs";
import { stateLockFile } from "../src/core/run/run-folder.js";

const retryMs = 10;
const waitMs = 2000;
const staleMs = 10_000;

const pause = new Int32Array(new SharedArrayBuffer(4));

const isStale = (lock: string): boolean => {
  try {
    return Date.now() - statSync(lock).mtimeMs > staleMs;
  } catch {
    return false;
  }
};

const take = (lock: string): boolean => {
  try {
    closeSync(openSync(lock, "wx"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
};

const acquire = (folder: string): string => {
  const lock = `${folder}/${stateLockFile}`;
  const deadline = Date.now() + waitMs;
  while (!take(lock)) {
    if (isStale(lock)) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`${lock} is held by another writer`);
    Atomics.wait(pause, 0, 0, retryMs);
  }
  return lock;
};

export function withRunLock<T>(folder: string, fn: () => T): T {
  const lock = acquire(folder);
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

export async function withRunLockAsync<T>(folder: string, fn: () => Promise<T>): Promise<T> {
  const lock = acquire(folder);
  try {
    return await fn();
  } finally {
    rmSync(lock, { force: true });
  }
}
