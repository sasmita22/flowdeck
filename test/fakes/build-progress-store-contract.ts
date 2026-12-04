import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flowSvg } from "../../src/core/flow/flow-svg.js";
import type { ActivityEntry } from "../../src/core/run/activity.js";
import type { BuildEvent } from "../../src/core/run/build-progress.js";
import type {
  BuildProgressStore,
  NewBuildSnapshot,
  NewPendingBuild,
  PendingBuildEnd,
} from "../../src/ports/build-progress-store.js";
import { agent, flow, thenWire } from "../fixtures/flow-builders.js";

export type BuildProgressStoreSetup = {
  open(): BuildProgressStore;
  cleanup?(): Promise<void>;
  besideStore?: { plant(): void; planted(): boolean };
};

const savedFlow = flow([agent("a1"), agent("a2")], [thenWire("a1", "a2")]);

const snapshot = (blueprintName = "Report", version = 2): NewBuildSnapshot => ({
  blueprintName,
  version,
  svg: flowSvg(savedFlow),
});

const pending = (
  name: string,
  flowId = "flow-1",
  extra: Partial<NewPendingBuild> = {},
): NewPendingBuild => ({
  flowId,
  version: 2,
  name,
  origin: { source: { flowId, version: 2 }, request: { values: { ticket: "FD-1" } } },
  startedAt: 1_000,
  ...extra,
});

const started = (store: BuildProgressStore, request: NewPendingBuild): string => {
  const start = store.startPendingBuild(request);
  if (start.kind !== "started") throw new Error(`expected a start, got ${start.reason}`);
  return start.pendingId;
};

const ended = (
  store: BuildProgressStore,
  name: string,
  flowId: string,
  end: PendingBuildEnd,
): string => {
  const id = started(store, pending(name, flowId));
  store.endPendingBuild(id, end);
  return id;
};

const toolEntry = (id: number, summary = "ls"): ActivityEntry => ({
  id,
  nodeId: "p1",
  at: 10 + id,
  kind: "tool",
  tool: "Bash",
  summary,
});

const stepEvents: BuildEvent[] = [
  { type: "step", step: 1, status: "running" },
  {
    type: "session",
    name: "fd-build-1",
    claudeSessionId: "c1",
    buildId: "b1",
    repo: "/repo",
    base: "main",
    values: {},
  },
  { type: "step", step: 1, status: "done" },
];

export function describeBuildProgressStore(
  make: () => BuildProgressStoreSetup | Promise<BuildProgressStoreSetup>,
): void {
  let setup: BuildProgressStoreSetup;

  beforeEach(async () => {
    setup = await make();
  });

  afterEach(async () => {
    await setup.cleanup?.();
  });

  const open = () => setup.open();

  describe("starting pending builds", () => {
    it("starts a second build of the same blueprint under another name while one is open", () => {
      const store = open();
      const first = started(store, pending("nightly"));

      const second = store.startPendingBuild(pending("weekly"));

      expect(second).toEqual({ kind: "started", pendingId: expect.any(String) });
      expect(second).not.toEqual({ kind: "started", pendingId: first });
    });

    it("is busy for a name an open build holds, whatever its blueprint", () => {
      const store = open();
      started(store, pending("nightly", "flow-1"));

      expect(store.startPendingBuild(pending("nightly", "flow-2"))).toEqual({
        kind: "busy",
        reason: "name",
      });
      expect(store.listPendingBuilds()).toHaveLength(1);
    });

    it("frees the name once the build ends", () => {
      const store = open();
      const first = started(store, pending("nightly"));

      store.endPendingBuild(first, { outcome: "failed", endedAt: 2_000 });

      const again = store.startPendingBuild(pending("nightly"));
      expect(again.kind).toBe("started");
      expect(again).not.toEqual({ kind: "started", pendingId: first });
    });

    it("finds the open build of a name, and none once it has ended", () => {
      const store = open();
      const id = started(store, pending("nightly"));
      started(store, pending("weekly", "flow-2"));

      expect(store.findPendingBuildByName("nightly")).toMatchObject({ id, name: "nightly" });
      expect(store.findPendingBuildByName("monthly")).toBeUndefined();

      store.endPendingBuild(id, { outcome: "failed", endedAt: 2_000 });

      expect(store.findPendingBuildByName("nightly")).toBeUndefined();
    });

    it("lists the open builds only, the earliest started first and a tie in start order", () => {
      const store = open();
      const late = started(store, pending("late", "flow-1", { startedAt: 3_000 }));
      const early = started(store, pending("early", "flow-1", { startedAt: 1_000 }));
      const tied = started(store, pending("tied", "flow-2", { startedAt: 1_000 }));
      const gone = started(store, pending("gone", "flow-3", { startedAt: 500 }));
      store.endPendingBuild(gone, { outcome: "failed", endedAt: 2_000 });

      expect(store.listPendingBuilds().map(({ id }) => id)).toEqual([early, tied, late]);
    });

    it("reads one build by id: an ended one with its outcome and report, an open one, and none for an unknown id", () => {
      const store = open();
      const report = { version: 1, questions: [{ nodeId: "a1", text: "Which repo?" }] };
      const asked = started(store, pending("asked"));
      store.endPendingBuild(asked, { outcome: "needs-you", endedAt: 2_000, report });
      const going = started(store, pending("going", "flow-2"));

      expect(store.pendingBuild(asked)).toEqual({
        ...pending("asked"),
        id: asked,
        endedAt: 2_000,
        outcome: "needs-you",
        report,
      });
      expect(store.pendingBuild(going)).toEqual({ ...pending("going", "flow-2"), id: going });
      expect(store.pendingBuild("missing")).toBeNull();
    });

    it.each(["..", "../x", ".", "", "a/b"])(
      "reads nothing for %j, an id that is not one folder name",
      (id) => {
        const store = open();
        started(store, pending("nightly"));

        expect(store.pendingBuild(id)).toBeNull();
        expect(store.buildEvents(id)).toEqual([]);
        expect(store.buildActivity(id)).toEqual([]);
        expect(store.buildStepTexts(id, 1)).toEqual([]);
        expect(store.buildSnapshot({ pendingId: id })).toBeNull();
      },
    );

    it("keeps the build id a build locked with", () => {
      const store = open();
      const id = started(store, pending("nightly"));

      store.endPendingBuild(id, { outcome: "built", endedAt: 2_000, buildId: "b1" });

      expect(store.pendingBuild(id)).toMatchObject({ outcome: "built", buildId: "b1" });
    });

    it("throws when a build is ended twice", () => {
      const store = open();
      const id = started(store, pending("nightly"));
      store.endPendingBuild(id, { outcome: "built", endedAt: 2_000, buildId: "b1" });

      expect(() => store.endPendingBuild(id, { outcome: "failed", endedAt: 3_000 })).toThrow();
      expect(store.pendingBuild(id)?.outcome).toBe("built");
    });

    it("gives no way to change a build through what it returns", () => {
      const store = open();
      const id = started(store, pending("nightly"));

      const found = store.pendingBuild(id);
      Object.assign(found ?? {}, { name: "other" });
      const [listed] = store.listPendingBuilds();
      Object.assign(listed ?? {}, { name: "other" });

      expect(store.pendingBuild(id)?.name).toBe("nightly");
    });
  });

  describe("events, activity and step texts", () => {
    it("returns a build's events in the order they were appended, each with a rising seq and a time", () => {
      const store = open();
      const id = started(store, pending("nightly"));
      const other = started(store, pending("weekly", "flow-2"));

      for (const event of stepEvents) store.appendBuildEvent(id, event);
      store.appendBuildEvent(other, { type: "step", step: 2, status: "running" });

      const stored = store.buildEvents(id);
      expect(stored).toEqual(stepEvents.map((event) => expect.objectContaining(event)));
      const seqs = stored.map((event) => event.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
      expect(new Set(seqs).size).toBe(3);
      expect(stored.every((event) => typeof event.at === "number")).toBe(true);
      expect(store.buildEvents(other)).toHaveLength(1);
      expect(store.buildEvents("missing")).toEqual([]);
    });

    it("returns a build's activity in the order it was appended, an entry written again kept twice", () => {
      const store = open();
      const id = started(store, pending("nightly"));
      const entries = [toolEntry(2, "Read a.ts"), toolEntry(1, "turn"), toolEntry(2, "Read b.ts")];

      for (const entry of entries) store.appendBuildActivity(id, entry);

      expect(store.buildActivity(id)).toEqual(entries);
      expect(store.buildActivity("missing")).toEqual([]);
    });

    it("reads back the latest text per field of one entry, and nothing for an unknown build or entry", () => {
      const store = open();
      const id = started(store, pending("nightly"));

      store.appendBuildStepText(id, 1, "output", "old output");
      store.appendBuildStepText(id, 1, "input", "input");
      store.appendBuildStepText(id, 1, "output", "new output");
      store.appendBuildStepText(id, 2, "report", "another entry");

      expect(store.buildStepTexts(id, 1)).toEqual([
        { field: "input", text: "input" },
        { field: "output", text: "new output" },
      ]);
      expect(store.buildStepTexts(id, 2)).toEqual([{ field: "report", text: "another entry" }]);
      expect(store.buildStepTexts(id, 3)).toEqual([]);
      expect(store.buildStepTexts("missing", 1)).toEqual([]);
    });
  });

  describe("latest ended build per name", () => {
    it("lists each name's latest ended build by end time, dropping a name that ended built, never an open one", () => {
      const store = open();
      const report = { version: 1, questions: [{ nodeId: "a1", text: "Which repo?" }] };
      const second = ended(store, "second", "flow-1", {
        outcome: "needs-you",
        endedAt: 3_000,
        report,
      });
      const first = ended(store, "first", "flow-1", { outcome: "failed", endedAt: 2_000 });
      ended(store, "third", "flow-2", { outcome: "failed", endedAt: 2_200 });
      ended(store, "third", "flow-2", { outcome: "built", endedAt: 2_500, buildId: "b3" });
      const stopped = ended(store, "fourth", "flow-1", { outcome: "stopped", endedAt: 2_600 });
      started(store, pending("fifth", "flow-3"));

      expect(store.listLatestEndedPendingBuildsByName()).toEqual([
        expect.objectContaining({ id: first, name: "first", outcome: "failed" }),
        expect.objectContaining({ id: stopped, name: "fourth", outcome: "stopped" }),
        expect.objectContaining({ id: second, name: "second", outcome: "needs-you", report }),
      ]);
    });

    it("keeps only the newer of two failed builds of one name", () => {
      const store = open();
      ended(store, "fix-a", "flow-1", { outcome: "failed", endedAt: 2_000 });
      const newer = ended(store, "fix-a", "flow-1", { outcome: "failed", endedAt: 3_000 });

      expect(store.listLatestEndedPendingBuildsByName()).toEqual([
        expect.objectContaining({ id: newer, name: "fix-a", outcome: "failed", endedAt: 3_000 }),
      ]);
    });

    it("returns no open build, even one sharing a name with an ended build", () => {
      const store = open();
      const failed = ended(store, "fix-a", "flow-1", { outcome: "failed", endedAt: 2_000 });
      started(store, pending("fix-a", "flow-1"));

      expect(store.listLatestEndedPendingBuildsByName().map(({ id }) => id)).toEqual([failed]);
    });
  });

  describe("snapshots", () => {
    it("keeps the snapshot a pending build starts with, and none for one started without", () => {
      const store = open();
      const withSnapshot = started(store, pending("nightly", "flow-1", { snapshot: snapshot() }));
      const without = started(store, pending("weekly", "flow-2"));

      expect(store.buildSnapshot({ pendingId: withSnapshot })).toEqual({
        ...snapshot(),
        pendingId: withSnapshot,
        buildId: null,
      });
      expect(store.buildSnapshot({ pendingId: without })).toBeNull();
      expect(store.buildSnapshot({ buildId: "nope" })).toBeNull();
    });

    it("gives the snapshot the build id its pending build locks with, and none to one ended without", () => {
      const store = open();
      const locked = started(store, pending("nightly", "flow-1", { snapshot: snapshot() }));
      const failed = started(store, pending("weekly", "flow-2", { snapshot: snapshot("Weekly") }));

      store.endPendingBuild(locked, { outcome: "built", endedAt: 2_000, buildId: "b1" });
      store.endPendingBuild(failed, { outcome: "failed", endedAt: 2_000 });

      const linked = { ...snapshot(), pendingId: locked, buildId: "b1" };
      expect(store.buildSnapshot({ buildId: "b1" })).toEqual(linked);
      expect(store.buildSnapshot({ pendingId: locked })).toEqual(linked);
      expect(store.buildSnapshot({ pendingId: failed })).toMatchObject({
        blueprintName: "Weekly",
        buildId: null,
      });
    });

    it("keeps the flow a snapshot froze, read by pending id and then by build id, and none when written without", () => {
      const store = open();
      const frozen = flow([{ ...agent("a1"), label: "Planner" }], []);
      const locked = started(
        store,
        pending("nightly", "flow-1", { snapshot: { ...snapshot(), flow: frozen } }),
      );
      const plain = started(store, pending("weekly", "flow-2", { snapshot: snapshot() }));

      expect(store.buildSnapshot({ pendingId: locked })?.flow).toEqual(frozen);
      store.endPendingBuild(locked, { outcome: "built", endedAt: 2_000, buildId: "b1" });
      expect(store.buildSnapshot({ buildId: "b1" })?.flow).toEqual(frozen);
      expect(store.buildSnapshot({ pendingId: plain })).not.toHaveProperty("flow");
    });

    it("refuses to lock a pending build onto a build id that already has a snapshot, leaving the build open", () => {
      const store = open();
      const first = started(store, pending("first", "flow-1", { snapshot: snapshot("First") }));
      store.endPendingBuild(first, { outcome: "built", endedAt: 1_000, buildId: "b1" });
      const id = started(store, pending("second", "flow-1", { snapshot: snapshot("Second") }));

      expect(() =>
        store.endPendingBuild(id, { outcome: "built", endedAt: 2_000, buildId: "b1" }),
      ).toThrow();
      expect(store.buildSnapshot({ buildId: "b1" })).toMatchObject({
        blueprintName: "First",
        pendingId: first,
      });
      expect(store.buildSnapshot({ pendingId: id })).toMatchObject({ buildId: null });
      expect(store.pendingBuild(id)?.endedAt).toBeUndefined();
    });
  });

  describe("deleting a pending build", () => {
    it("removes an open build and all its data, leaving another build's", () => {
      const store = open();
      const gone = started(store, pending("nightly", "flow-1", { snapshot: snapshot() }));
      const kept = started(store, pending("weekly", "flow-2"));
      for (const id of [gone, kept]) {
        store.appendBuildEvent(id, { type: "step", step: 1, status: "running" });
        store.appendBuildActivity(id, toolEntry(1));
        store.appendBuildStepText(id, 1, "output", "full");
      }

      store.deletePendingBuild(gone);

      expect(store.listPendingBuilds().map(({ id }) => id)).toEqual([kept]);
      expect(store.findPendingBuildByName("nightly")).toBeUndefined();
      expect(store.pendingBuild(gone)).toBeNull();
      expect(store.buildEvents(gone)).toEqual([]);
      expect(store.buildActivity(gone)).toEqual([]);
      expect(store.buildStepTexts(gone, 1)).toEqual([]);
      expect(store.buildSnapshot({ pendingId: gone })).toBeNull();
      expect(store.buildEvents(kept)).toHaveLength(1);
      expect(store.buildActivity(kept)).toEqual([toolEntry(1)]);
      expect(store.buildStepTexts(kept, 1)).toEqual([{ field: "output", text: "full" }]);
    });

    it("hides an ended build from the latest ended builds", () => {
      const store = open();
      const gone = ended(store, "first", "flow-1", { outcome: "failed", endedAt: 2_000 });
      const kept = ended(store, "second", "flow-1", { outcome: "failed", endedAt: 3_000 });

      store.deletePendingBuild(gone);

      expect(store.listLatestEndedPendingBuildsByName().map(({ id }) => id)).toEqual([kept]);
    });

    it("does not bring back an older ended build of the name once the latest is deleted", () => {
      const store = open();
      const older = ended(store, "nightly", "flow-1", { outcome: "failed", endedAt: 2_000 });
      const latest = ended(store, "nightly", "flow-1", { outcome: "needs-you", endedAt: 3_000 });

      store.deletePendingBuild(latest);

      expect(store.listLatestEndedPendingBuildsByName()).toEqual([]);
      expect(store.pendingBuild(older)).toBeNull();
    });

    it("leaves a going build of the name, started earlier, as it is", () => {
      const store = open();
      const older = started(store, pending("nightly", "flow-1", { startedAt: 100 }));
      store.endPendingBuild(older, { outcome: "failed", endedAt: 200 });
      const latest = started(store, pending("nightly", "flow-1", { startedAt: 1_000 }));
      store.endPendingBuild(latest, { outcome: "failed", endedAt: 2_000 });
      const going = started(store, pending("nightly", "flow-1", { startedAt: 500 }));

      store.deletePendingBuild(latest);

      expect(store.pendingBuild(older)).toBeNull();
      expect(store.listPendingBuilds().map(({ id }) => id)).toEqual([going]);
    });

    it("leaves a deleted pending build as it is when it is deleted again, and an unknown id alone", () => {
      const store = open();
      const id = ended(store, "nightly", "flow-1", { outcome: "failed", endedAt: 2_000 });
      store.deletePendingBuild(id);

      expect(() => store.deletePendingBuild(id)).not.toThrow();
      expect(() => store.deletePendingBuild("missing")).not.toThrow();
      expect(store.listLatestEndedPendingBuildsByName()).toEqual([]);
      expect(store.pendingBuild(id)).toBeNull();
    });

    it.each(["..", "../x", ".", "", "a/b"])(
      "refuses to delete %j, leaving every build and anything beside the store in place",
      (id) => {
        const store = open();
        const kept = started(store, pending("nightly"));
        setup.besideStore?.plant();

        expect(() => store.deletePendingBuild(id)).toThrow();

        expect(store.pendingBuild(kept)).toMatchObject({ id: kept });
        if (setup.besideStore) expect(setup.besideStore.planted()).toBe(true);
      },
    );
  });

  describe("a new instance over the same data", () => {
    it("reads back every build, event, activity entry, step text and snapshot", () => {
      const first = open();
      const report = { version: 1, questions: [{ nodeId: "a1", text: "Which repo?" }] };
      const going = started(first, pending("going", "flow-1", { snapshot: snapshot() }));
      for (const event of stepEvents) first.appendBuildEvent(going, event);
      first.appendBuildActivity(going, toolEntry(1));
      first.appendBuildStepText(going, 1, "output", "full output");
      const asked = ended(first, "asked", "flow-2", {
        outcome: "needs-you",
        endedAt: 2_000,
        report,
      });
      const built = started(first, pending("built", "flow-3", { snapshot: snapshot("Built") }));
      first.endPendingBuild(built, { outcome: "built", endedAt: 2_500, buildId: "b1" });

      const again = open();

      expect(again.listPendingBuilds()).toEqual(first.listPendingBuilds());
      expect(again.pendingBuild(going)).toEqual(first.pendingBuild(going));
      expect(again.pendingBuild(asked)).toEqual(first.pendingBuild(asked));
      expect(again.listLatestEndedPendingBuildsByName()).toEqual(
        first.listLatestEndedPendingBuildsByName(),
      );
      expect(again.findPendingBuildByName("going")).toMatchObject({ id: going });
      expect(again.buildEvents(going)).toEqual(first.buildEvents(going));
      expect(again.buildActivity(going)).toEqual([toolEntry(1)]);
      expect(again.buildStepTexts(going, 1)).toEqual([{ field: "output", text: "full output" }]);
      expect(again.buildSnapshot({ pendingId: going })).toEqual(
        first.buildSnapshot({ pendingId: going }),
      );
      expect(again.buildSnapshot({ buildId: "b1" })).toMatchObject({ blueprintName: "Built" });
    });

    it("keeps the names open builds hold, and gives new builds and events fresh ids and later seqs", () => {
      const first = open();
      const going = started(first, pending("going"));
      first.appendBuildEvent(going, { type: "step", step: 1, status: "running" });

      const again = open();
      const next = again.startPendingBuild(pending("next", "flow-2"));
      again.appendBuildEvent(going, { type: "step", step: 1, status: "done" });

      expect(again.startPendingBuild(pending("going", "flow-3"))).toEqual({
        kind: "busy",
        reason: "name",
      });
      expect(next.kind === "started" && next.pendingId).not.toBe(going);
      const [before, after] = again.buildEvents(going).map((event) => event.seq);
      expect(after).toBeGreaterThan(before ?? Number.POSITIVE_INFINITY);
    });

    it("sees a build deleted through another instance as gone", () => {
      const first = open();
      const id = started(first, pending("nightly", "flow-1", { snapshot: snapshot() }));
      first.appendBuildEvent(id, { type: "step", step: 1, status: "running" });

      first.deletePendingBuild(id);
      const again = open();

      expect(again.pendingBuild(id)).toBeNull();
      expect(again.listPendingBuilds()).toEqual([]);
      expect(again.buildEvents(id)).toEqual([]);
      expect(again.buildSnapshot({ pendingId: id })).toBeNull();
    });
  });
}
