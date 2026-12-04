import { open, readdir, readFile, stat } from "node:fs/promises";
import type { RunFollower, RunUpdate } from "../../ports/run-follower.js";

const signatureOf = async (path: string): Promise<string | null> => {
  try {
    const { size, mtimeMs } = await stat(path);
    return `${size}:${mtimeMs}`;
  } catch {
    return null;
  }
};

const readText = async (path: string): Promise<string | null> => {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
};

const readFrom = async (path: string, offset: number): Promise<Buffer> => {
  try {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      if (size <= offset) return Buffer.alloc(0);
      const buffer = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return Buffer.alloc(0);
  }
};

const foldersOf = async (dir: string): Promise<string[]> => {
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
};

const runStatesSignature = async (home: string): Promise<string> => {
  const workspaces = `${home}/workspaces`;
  const paths = (
    await Promise.all(
      (await foldersOf(workspaces)).map(async (id) =>
        (await foldersOf(`${workspaces}/${id}/runs`)).map(
          (name) => `${workspaces}/${id}/runs/${name}/state.json`,
        ),
      ),
    )
  ).flat();
  const signatures = await Promise.all(
    paths.map(async (path) => `${path}=${(await signatureOf(path)) ?? "-"}`),
  );
  return signatures.sort().join("\n");
};

const polling = (intervalMs: number, poll: () => Promise<void>): (() => void) => {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const turn = async () => {
    await poll();
    if (!stopped) timer = setTimeout(() => void turn(), intervalMs);
  };
  void turn();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
};

export function createPollingRunFollower({ intervalMs = 1000 } = {}): RunFollower {
  return {
    followRun(runDir, onUpdate) {
      const statePath = `${runDir}/state.json`;
      const eventsPath = `${runDir}/events.jsonl`;
      let stateSignature: string | null | undefined;
      let offset = 0;
      let following = true;
      const stop = polling(intervalMs, async () => {
        const update: RunUpdate = { state: null, lines: [] };
        const signature = await signatureOf(statePath);
        if (signature !== stateSignature) {
          stateSignature = signature;
          update.state = signature === null ? null : await readText(statePath);
        }
        const fresh = await readFrom(eventsPath, offset);
        const end = fresh.lastIndexOf("\n");
        if (end !== -1) {
          offset += end + 1;
          update.lines = fresh
            .subarray(0, end)
            .toString("utf8")
            .split("\n")
            .filter((line) => line !== "");
        }
        if (following && (update.state !== null || update.lines.length > 0)) onUpdate(update);
      });
      return () => {
        following = false;
        stop();
      };
    },
    followRuns(home, onChange) {
      let signature: string | undefined;
      let following = true;
      const stop = polling(intervalMs, async () => {
        const next = await runStatesSignature(home);
        const changed = signature !== undefined && next !== signature;
        signature = next;
        if (following && changed) onChange();
      });
      return () => {
        following = false;
        stop();
      };
    },
  };
}
