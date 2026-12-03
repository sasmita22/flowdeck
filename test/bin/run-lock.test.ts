import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withRunLock } from "../../bin/run-lock.js";
import { stateLockFile } from "../../src/core/run/run-folder.js";

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const lockModule = new URL("../../bin/run-lock.js", import.meta.url).href;

const counter = `
import { readFileSync, writeFileSync } from "node:fs";
import { withRunLock } from ${JSON.stringify(lockModule)};
const folder = process.env.FD_LOCK_FOLDER;
const file = folder + "/count";
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let n = 0; n < 20; n++) {
  withRunLock(folder, () => {
    const count = Number(readFileSync(file, "utf8"));
    Atomics.wait(pause, 0, 0, 1);
    writeFileSync(file, String(count + 1));
  });
}
`;

const runCounter = (folder: string) =>
  new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", tsxLoader, "--input-type=module", "-e", counter],
      { env: { ...process.env, FD_LOCK_FOLDER: folder }, stdio: ["ignore", "ignore", "inherit"] },
    );
    child.on("error", reject);
    child.on("close", resolve);
  });

describe("withRunLock", () => {
  let folder: string;
  const lock = () => join(folder, stateLockFile);

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "fd run lock "));
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("lets 10 processes adding 1 twenty times each reach 200", async () => {
    writeFileSync(join(folder, "count"), "0");

    const statuses = await Promise.all(Array.from({ length: 10 }, () => runCounter(folder)));

    expect(statuses).toEqual(Array.from({ length: 10 }, () => 0));
    expect(readFileSync(join(folder, "count"), "utf8")).toBe("200");
    expect(existsSync(lock())).toBe(false);
  }, 30_000);

  it("returns what it ran and removes the lock", () => {
    expect(withRunLock(folder, () => 7)).toBe(7);
    expect(existsSync(lock())).toBe(false);
  });

  it("removes the lock when what it ran throws", () => {
    expect(() =>
      withRunLock(folder, () => {
        throw new Error("the step failed");
      }),
    ).toThrow("the step failed");
    expect(existsSync(lock())).toBe(false);
  });

  it("takes over a lock older than 10 s", () => {
    writeFileSync(lock(), "");
    const elevenSecondsAgo = new Date(Date.now() - 11_000);
    utimesSync(lock(), elevenSecondsAgo, elevenSecondsAgo);

    expect(withRunLock(folder, () => "ran")).toBe("ran");
    expect(existsSync(lock())).toBe(false);
  });

  it("throws after waiting 2 s on a lock a live holder keeps, and leaves that lock in place", () => {
    writeFileSync(lock(), "");
    let ran = false;
    const started = Date.now();

    expect(() =>
      withRunLock(folder, () => {
        ran = true;
      }),
    ).toThrow();

    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(ran).toBe(false);
    expect(existsSync(lock())).toBe(true);
  }, 10_000);
});
