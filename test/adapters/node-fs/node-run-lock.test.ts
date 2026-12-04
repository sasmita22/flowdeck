import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withRunLock, withRunLockAsync } from "../../../bin/run-lock.js";
import { createNodeRunLock } from "../../../src/adapters/node-fs/node-run-lock.js";
import { stateLockFile } from "../../../src/core/run/run-folder.js";

const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const binLockModule = new URL("../../../bin/run-lock.js", import.meta.url).href;

const binLocker = `
import { writeFileSync } from "node:fs";
import { withRunLock } from ${JSON.stringify(binLockModule)};
const folder = process.env.FD_LOCK_FOLDER;
writeFileSync(folder + "/waiting", "");
withRunLock(folder, () => writeFileSync(folder + "/ran", ""));
`;

const runBinLocker = (folder: string) =>
  new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", tsxLoader, "--input-type=module", "-e", binLocker],
      { env: { ...process.env, FD_LOCK_FOLDER: folder }, stdio: ["ignore", "ignore", "inherit"] },
    );
    child.on("error", reject);
    child.on("close", resolve);
  });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const until = async (done: () => boolean, limitMs = 10_000) => {
  const deadline = Date.now() + limitMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await sleep(10);
  }
};

const gate = () => {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("createNodeRunLock", () => {
  const lock = createNodeRunLock();
  let folder: string;
  const lockFile = () => join(folder, stateLockFile);

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "fd node run lock "));
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("holds state.lock while the work runs, returns its value and removes the lock after", async () => {
    let heldDuringWork = false;

    const value = await lock.withLock(folder, async () => {
      heldDuringWork = existsSync(lockFile());
      return 7;
    });

    expect(value).toBe(7);
    expect(heldDuringWork).toBe(true);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("removes the lock when the work throws", async () => {
    await expect(
      lock.withLock(folder, async () => {
        throw new Error("the step failed");
      }),
    ).rejects.toThrow("the step failed");

    expect(existsSync(lockFile())).toBe(false);
  });

  it("does not start its work while bin/run-lock holds the lock, and starts once bin releases it", async () => {
    const binHolds = gate();
    let startedAt = 0;
    const binHolding = withRunLockAsync(folder, () => binHolds.opened);

    const adapterRun = lock.withLock(folder, async () => {
      startedAt = Date.now();
    });
    await sleep(300);
    expect(startedAt).toBe(0);
    const releasedAt = Date.now();
    binHolds.open();
    await binHolding;
    await adapterRun;

    expect(startedAt).toBeGreaterThanOrEqual(releasedAt);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("keeps bin/run-lock in another process waiting while it holds the lock", async () => {
    const adapterHolds = gate();
    const adapterRun = lock.withLock(folder, () => adapterHolds.opened);

    const binExit = runBinLocker(folder);
    await until(() => existsSync(join(folder, "waiting")));
    await sleep(300);
    const ranWhileHeld = existsSync(join(folder, "ran"));
    adapterHolds.open();
    await adapterRun;

    expect(ranWhileHeld).toBe(false);
    expect(await binExit).toBe(0);
    expect(existsSync(join(folder, "ran"))).toBe(true);
    expect(existsSync(lockFile())).toBe(false);
  }, 20_000);

  it("takes over a lock older than 10 s", async () => {
    writeFileSync(lockFile(), "");
    const elevenSecondsAgo = new Date(Date.now() - 11_000);
    utimesSync(lockFile(), elevenSecondsAgo, elevenSecondsAgo);

    expect(await lock.withLock(folder, async () => "ran")).toBe("ran");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("ends the way bin/run-lock ends on a fresh lock held past 2 s: refused, work not run, lock left in place", async () => {
    writeFileSync(lockFile(), "held");
    let binError: unknown;
    try {
      withRunLock(folder, () => undefined);
    } catch (error) {
      binError = error;
    }
    let ran = false;
    const started = Date.now();

    const adapterError = await lock
      .withLock(folder, async () => {
        ran = true;
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(binError).toBeInstanceOf(Error);
    expect(adapterError).toBeInstanceOf(Error);
    expect(messageOf(adapterError)).toBe(messageOf(binError));
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(ran).toBe(false);
    expect(readFileSync(lockFile(), "utf8")).toBe("held");
  }, 15_000);
});
