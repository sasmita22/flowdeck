import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { ActivityEntry } from "../../core/run/activity.js";
import type { PendingBuild, StoredBuildEvent } from "../../core/run/build-progress.js";
import type {
  BuildProgressStore,
  BuildSnapshot,
  NewBuildSnapshot,
  StepText,
  StepTextField,
} from "../../ports/build-progress-store.js";

type StoredPending = {
  pending: PendingBuild;
  order: number;
  snapshot?: Omit<NewBuildSnapshot, "svg">;
};

type StepTextRow = { entryId: number; field: StepTextField; text: string };

const pendingFile = "pending.json";
const eventsFile = "events.jsonl";
const activityFile = "activity.jsonl";
const stepTextsFile = "step-texts.json";
const snapshotFile = "snapshot.svg";

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
};

const readLines = <T>(path: string): T[] => {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .flatMap((line) => {
      if (line === "") return [];
      try {
        return [JSON.parse(line) as T];
      } catch {
        return [];
      }
    });
};

const writeJsonAtomically = (path: string, value: unknown): void => {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, path);
};

const isStoredPending = (value: unknown): value is StoredPending => {
  const pending = (value as { pending?: { id?: unknown; name?: unknown } } | null)?.pending;
  return typeof pending?.id === "string" && typeof pending.name === "string";
};

const byStart = (a: StoredPending, b: StoredPending) =>
  a.pending.startedAt - b.pending.startedAt || a.order - b.order;

const byEnd = (a: StoredPending, b: StoredPending) =>
  (a.pending.endedAt ?? 0) - (b.pending.endedAt ?? 0) || a.order - b.order;

export function createDiskBuildProgressStore(home: string): BuildProgressStore {
  const root = join(home, "build-progress");
  const isPendingId = (pendingId: string) =>
    basename(pendingId) === pendingId && !["", ".", ".."].includes(pendingId);
  const folderOf = (pendingId: string) => {
    if (!isPendingId(pendingId)) throw new Error(`Not a pending build id: ${pendingId}`);
    return join(root, pendingId);
  };
  const fileOf = (pendingId: string, file: string) => join(folderOf(pendingId), file);

  const read = (pendingId: string): StoredPending | undefined => {
    if (!isPendingId(pendingId)) return undefined;
    const stored = readJson(fileOf(pendingId, pendingFile));
    return isStoredPending(stored) ? stored : undefined;
  };

  const all = (): StoredPending[] => {
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .flatMap((pendingId) => {
        const stored = read(pendingId);
        return stored === undefined ? [] : [stored];
      })
      .sort((a, b) => a.order - b.order);
  };

  const open = (): StoredPending[] =>
    all()
      .filter(({ pending }) => pending.endedAt === undefined)
      .sort(byStart);

  const write = (stored: StoredPending): void => {
    mkdirSync(folderOf(stored.pending.id), { recursive: true });
    writeJsonAtomically(fileOf(stored.pending.id, pendingFile), stored);
  };

  const appendLine = (pendingId: string, file: string, value: unknown): void => {
    mkdirSync(folderOf(pendingId), { recursive: true });
    appendFileSync(fileOf(pendingId, file), `${JSON.stringify(value)}\n`);
  };

  const snapshotHolder = (buildId: string): StoredPending | undefined =>
    all().find((stored) => stored.snapshot !== undefined && stored.pending.buildId === buildId);

  const snapshotOf = (stored: StoredPending | undefined): BuildSnapshot | null => {
    if (stored?.snapshot === undefined) return null;
    return {
      ...stored.snapshot,
      svg: readFileSync(fileOf(stored.pending.id, snapshotFile), "utf8"),
      pendingId: stored.pending.id,
      buildId: stored.pending.buildId ?? null,
    };
  };

  const linesOf = <T>(pendingId: string, file: string): T[] =>
    isPendingId(pendingId) ? readLines<T>(fileOf(pendingId, file)) : [];

  const eventsOf = (pendingId: string): StoredBuildEvent[] =>
    linesOf<StoredBuildEvent>(pendingId, eventsFile);

  const stepTextRows = (pendingId: string): StepTextRow[] => {
    if (!isPendingId(pendingId)) return [];
    const rows = readJson(fileOf(pendingId, stepTextsFile));
    return Array.isArray(rows) ? (rows as StepTextRow[]) : [];
  };

  return {
    startPendingBuild(build) {
      const known = all();
      if (
        known.some(({ pending }) => pending.endedAt === undefined && pending.name === build.name)
      ) {
        return { kind: "busy", reason: "name" };
      }
      const id = randomUUID();
      const { snapshot, ...request } = build;
      const order = Math.max(0, ...known.map((stored) => stored.order)) + 1;
      const pending = { ...request, id };
      mkdirSync(folderOf(id), { recursive: true });
      if (snapshot === undefined) {
        write({ pending, order });
      } else {
        const { svg, ...meta } = snapshot;
        writeFileSync(fileOf(id, snapshotFile), svg);
        write({ pending, order, snapshot: meta });
      }
      return { kind: "started", pendingId: id };
    },

    appendBuildEvent(pendingId, event) {
      const seq = Math.max(0, ...eventsOf(pendingId).map((stored) => stored.seq)) + 1;
      appendLine(pendingId, eventsFile, { ...event, seq, at: Date.now() });
    },

    buildEvents: eventsOf,

    endPendingBuild(pendingId, end) {
      const stored = read(pendingId);
      if (stored === undefined) throw new Error(`No pending build ${pendingId}`);
      if (stored.pending.endedAt !== undefined) {
        throw new Error(`Pending build ${pendingId} has ended`);
      }
      if (
        end.buildId !== undefined &&
        stored.snapshot !== undefined &&
        snapshotHolder(end.buildId) !== undefined
      ) {
        throw new Error(`Build ${end.buildId} already has a snapshot`);
      }
      write({ ...stored, pending: { ...stored.pending, ...end } });
    },

    listPendingBuilds() {
      return open().map(({ pending }) => pending);
    },

    listLatestEndedPendingBuildsByName() {
      const latest = new Map<string, StoredPending>();
      for (const stored of all()) {
        const { name, endedAt } = stored.pending;
        if (endedAt === undefined) continue;
        const kept = latest.get(name);
        if (kept === undefined || endedAt >= (kept.pending.endedAt ?? 0)) latest.set(name, stored);
      }
      return [...latest.values()]
        .filter(({ pending }) => pending.outcome !== "built")
        .sort(byEnd)
        .map(({ pending }) => pending);
    },

    findPendingBuildByName(name) {
      return open().find(({ pending }) => pending.name === name)?.pending;
    },

    pendingBuild(id) {
      return read(id)?.pending ?? null;
    },

    deletePendingBuild(id) {
      const gone = read(id);
      if (gone !== undefined) {
        for (const older of all()) {
          if (
            older.pending.id !== id &&
            older.pending.name === gone.pending.name &&
            older.pending.buildId === undefined &&
            older.pending.endedAt !== undefined &&
            byStart(older, gone) < 0
          ) {
            rmSync(folderOf(older.pending.id), { recursive: true, force: true });
          }
        }
      }
      rmSync(folderOf(id), { recursive: true, force: true });
    },

    appendBuildActivity(pendingId, entry) {
      appendLine(pendingId, activityFile, entry);
    },

    buildActivity(pendingId) {
      return linesOf<ActivityEntry>(pendingId, activityFile);
    },

    appendBuildStepText(pendingId, entryId, field, text) {
      mkdirSync(folderOf(pendingId), { recursive: true });
      writeJsonAtomically(fileOf(pendingId, stepTextsFile), [
        ...stepTextRows(pendingId),
        { entryId, field, text },
      ]);
    },

    buildStepTexts(pendingId, entryId): StepText[] {
      const ofEntry = stepTextRows(pendingId).filter((row) => row.entryId === entryId);
      return ofEntry
        .filter((row, at) => !ofEntry.slice(at + 1).some((later) => later.field === row.field))
        .map(({ field, text }) => ({ field, text }));
    },

    buildSnapshot(key) {
      return snapshotOf("pendingId" in key ? read(key.pendingId) : snapshotHolder(key.buildId));
    },
  };
}
