import { basename } from "node:path";
import type { ActivityEntry } from "../../src/core/run/activity.js";
import type {
  BuildEvent,
  PendingBuild,
  StoredBuildEvent,
} from "../../src/core/run/build-progress.js";
import type {
  BuildProgressStore,
  BuildSnapshot,
  NewBuildSnapshot,
  NewPendingBuild,
  PendingBuildEnd,
  PendingBuildStart,
  SnapshotKey,
  StepText,
  StepTextField,
} from "../../src/ports/build-progress-store.js";

export type FakeBuildRecord = {
  pending?: PendingBuild;
  order: number;
  snapshot?: NewBuildSnapshot;
  events: StoredBuildEvent[];
  activity: ActivityEntry[];
  stepTexts: { entryId: number; field: StepTextField; text: string }[];
};

const copy = <T>(value: T): T => structuredClone(value);

const blank = (): FakeBuildRecord => ({ order: 0, events: [], activity: [], stepTexts: [] });

export class FakeBuildProgressStore implements BuildProgressStore {
  private readonly backing: Map<string, FakeBuildRecord>;
  private readonly now: () => number;

  constructor(options: { backing?: Map<string, FakeBuildRecord>; now?: () => number } = {}) {
    this.backing = options.backing ?? new Map();
    this.now = options.now ?? (() => 0);
  }

  private recordOf(id: string): FakeBuildRecord {
    const known = this.backing.get(id);
    if (known !== undefined) return known;
    const made = blank();
    this.backing.set(id, made);
    return made;
  }

  private started(): (FakeBuildRecord & { pending: PendingBuild })[] {
    return [...this.backing.values()]
      .filter(
        (record): record is FakeBuildRecord & { pending: PendingBuild } =>
          record.pending !== undefined,
      )
      .sort((a, b) => a.order - b.order);
  }

  private open(): PendingBuild[] {
    return this.started()
      .filter(({ pending }) => pending.endedAt === undefined)
      .sort((a, b) => a.pending.startedAt - b.pending.startedAt || a.order - b.order)
      .map(({ pending }) => copy(pending));
  }

  private nextId(): string {
    const taken = [...this.backing.keys()].map((id) =>
      Number(/^pending-(\d+)$/.exec(id)?.[1] ?? 0),
    );
    return `pending-${Math.max(0, ...taken) + 1}`;
  }

  startPendingBuild(build: NewPendingBuild): PendingBuildStart {
    if (this.open().some((known) => known.name === build.name)) {
      return { kind: "busy", reason: "name" };
    }
    const pendingId = this.nextId();
    const { snapshot, ...pending } = copy(build);
    const order = Math.max(0, ...[...this.backing.values()].map((record) => record.order)) + 1;
    this.backing.set(pendingId, {
      ...blank(),
      pending: { ...pending, id: pendingId },
      order,
      ...(snapshot === undefined ? {} : { snapshot }),
    });
    return { kind: "started", pendingId };
  }

  appendBuildEvent(pendingId: string, event: BuildEvent): void {
    const seq =
      Math.max(0, ...[...this.backing.values()].flatMap(({ events }) => events.map((e) => e.seq))) +
      1;
    this.recordOf(pendingId).events.push({ ...copy(event), seq, at: this.now() });
  }

  buildEvents(pendingId: string): StoredBuildEvent[] {
    return copy(this.backing.get(pendingId)?.events ?? []);
  }

  endPendingBuild(pendingId: string, end: PendingBuildEnd): void {
    const record = this.backing.get(pendingId);
    if (record?.pending === undefined) {
      throw new Error(`FakeBuildProgressStore: no pending build ${pendingId}`);
    }
    if (record.pending.endedAt !== undefined) {
      throw new Error(`FakeBuildProgressStore: pending build ${pendingId} has ended`);
    }
    if (
      end.buildId !== undefined &&
      record.snapshot !== undefined &&
      this.snapshotHolder(end.buildId) !== undefined
    ) {
      throw new Error(`FakeBuildProgressStore: build ${end.buildId} already has a snapshot`);
    }
    Object.assign(record.pending, copy(end));
  }

  listPendingBuilds(): PendingBuild[] {
    return this.open();
  }

  listLatestEndedPendingBuildsByName(): PendingBuild[] {
    const latest = new Map<string, FakeBuildRecord & { pending: PendingBuild }>();
    for (const record of this.started()) {
      if (record.pending.endedAt === undefined) continue;
      const kept = latest.get(record.pending.name);
      if (kept === undefined || record.pending.endedAt >= (kept.pending.endedAt ?? 0)) {
        latest.set(record.pending.name, record);
      }
    }
    return [...latest.values()]
      .filter(({ pending }) => pending.outcome !== "built")
      .sort((a, b) => (a.pending.endedAt ?? 0) - (b.pending.endedAt ?? 0) || a.order - b.order)
      .map(({ pending }) => copy(pending));
  }

  findPendingBuildByName(name: string): PendingBuild | undefined {
    return this.open().find((known) => known.name === name);
  }

  pendingBuild(id: string): PendingBuild | null {
    const pending = this.backing.get(id)?.pending;
    return pending === undefined ? null : copy(pending);
  }

  deletePendingBuild(id: string): void {
    if (basename(id) !== id || ["", ".", ".."].includes(id))
      throw new Error(`Not a pending build id: ${id}`);
    const gone = this.backing.get(id);
    if (gone?.pending !== undefined) {
      const { name, startedAt } = gone.pending;
      for (const older of this.started()) {
        if (
          older !== gone &&
          older.pending.name === name &&
          older.pending.buildId === undefined &&
          older.pending.endedAt !== undefined &&
          (older.pending.startedAt < startedAt ||
            (older.pending.startedAt === startedAt && older.order < gone.order))
        ) {
          this.backing.set(older.pending.id, blank());
        }
      }
    }
    if (this.backing.has(id)) this.backing.set(id, blank());
  }

  appendBuildActivity(pendingId: string, entry: ActivityEntry): void {
    this.recordOf(pendingId).activity.push(copy(entry));
  }

  buildActivity(pendingId: string): ActivityEntry[] {
    return copy(this.backing.get(pendingId)?.activity ?? []);
  }

  appendBuildStepText(
    pendingId: string,
    entryId: number,
    field: StepTextField,
    text: string,
  ): void {
    this.recordOf(pendingId).stepTexts.push({ entryId, field, text });
  }

  buildStepTexts(pendingId: string, entryId: number): StepText[] {
    const ofEntry = (this.backing.get(pendingId)?.stepTexts ?? []).filter(
      (row) => row.entryId === entryId,
    );
    return ofEntry
      .filter((row, at) => !ofEntry.slice(at + 1).some((later) => later.field === row.field))
      .map(({ field, text }) => ({ field, text }));
  }

  buildSnapshot(key: SnapshotKey): BuildSnapshot | null {
    const record =
      "pendingId" in key ? this.backing.get(key.pendingId) : this.snapshotHolder(key.buildId);
    if (record?.pending === undefined || record.snapshot === undefined) return null;
    return {
      ...copy(record.snapshot),
      pendingId: record.pending.id,
      buildId: record.pending.buildId ?? null,
    };
  }

  private snapshotHolder(buildId: string): FakeBuildRecord | undefined {
    return this.started().find(
      (record) => record.snapshot !== undefined && record.pending.buildId === buildId,
    );
  }
}
