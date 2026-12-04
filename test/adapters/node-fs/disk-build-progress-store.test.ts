import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDiskBuildProgressStore } from "../../../src/adapters/node-fs/disk-build-progress-store.js";
import { flowSvg } from "../../../src/core/flow/flow-svg.js";
import type { NewPendingBuild } from "../../../src/ports/build-progress-store.js";
import { describeBuildProgressStore } from "../../fakes/build-progress-store-contract.js";
import { agent, flow } from "../../fixtures/flow-builders.js";

const pending = (name: string): NewPendingBuild => ({
  flowId: "flow-1",
  version: 1,
  name,
  origin: {},
  startedAt: 1_000,
});

const filesUnder = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)));

describe("createDiskBuildProgressStore", () => {
  describeBuildProgressStore(async () => {
    const home = await mkdtemp(join(tmpdir(), "fd-build-progress-"));
    return {
      open: () => createDiskBuildProgressStore(home),
      cleanup: () => rm(home, { recursive: true, force: true }),
      besideStore: {
        plant: () => writeFileSync(join(home, "flowdeck.db"), "kept"),
        planted: () => existsSync(join(home, "flowdeck.db")),
      },
    };
  });

  describe("on disk", () => {
    let home: string;

    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), "fd-build-progress-"));
    });

    afterEach(async () => {
      await rm(home, { recursive: true, force: true });
    });

    const startedIn = (name: string) => {
      const store = createDiskBuildProgressStore(home);
      const start = store.startPendingBuild({
        ...pending(name),
        snapshot: { blueprintName: "Report", version: 1, svg: flowSvg(flow([agent("a1")], [])) },
      });
      if (start.kind !== "started") throw new Error("not started");
      return { store, pendingId: start.pendingId };
    };

    it("keeps everything of a build under build-progress/<pendingId>/ and nothing in workspaces/", () => {
      const { store, pendingId } = startedIn("nightly");
      store.appendBuildEvent(pendingId, { type: "step", step: 1, status: "running" });
      store.appendBuildActivity(pendingId, {
        id: 1,
        nodeId: "p1",
        at: 1,
        kind: "tool",
        tool: "Bash",
        summary: "ls",
      });
      store.appendBuildStepText(pendingId, 1, "output", "full");
      store.endPendingBuild(pendingId, { outcome: "needs-you", endedAt: 2_000 });

      const files = filesUnder(home);
      expect(files).toContain(join("build-progress", pendingId, "pending.json"));
      expect(files.length).toBeGreaterThan(1);
      expect(files.every((file) => file.startsWith(join("build-progress", pendingId) + "/"))).toBe(
        true,
      );
      expect(existsSync(join(home, "workspaces"))).toBe(false);
    });

    it("removes a deleted build's folder", () => {
      const { store, pendingId } = startedIn("nightly");
      store.appendBuildEvent(pendingId, { type: "step", step: 1, status: "running" });

      store.deletePendingBuild(pendingId);

      expect(existsSync(join(home, "build-progress", pendingId))).toBe(false);
    });

    it("ignores a folder holding only a half-written pending.json temp file", () => {
      const { store, pendingId } = startedIn("nightly");
      const torn = join(home, "build-progress", "torn");
      mkdirSync(torn, { recursive: true });
      writeFileSync(join(torn, "pending.json.tmp"), '{"flowId":"flow-1","na');

      const again = createDiskBuildProgressStore(home);

      expect(again.listPendingBuilds().map(({ id }) => id)).toEqual([pendingId]);
      expect(again.listLatestEndedPendingBuildsByName()).toEqual([]);
      expect(again.pendingBuild("torn")).toBeNull();
      expect(again.startPendingBuild(pending("other")).kind).toBe("started");
      expect(store.pendingBuild(pendingId)).toMatchObject({ name: "nightly" });
    });

    it("reads a build whose folder still holds a temp file beside its pending.json", () => {
      const { pendingId } = startedIn("nightly");
      writeFileSync(join(home, "build-progress", pendingId, "pending.json.tmp"), "{");

      const again = createDiskBuildProgressStore(home);

      expect(again.pendingBuild(pendingId)).toMatchObject({ id: pendingId, name: "nightly" });
      expect(again.findPendingBuildByName("nightly")).toMatchObject({ id: pendingId });
    });

    it("lists nothing when the build-progress folder does not exist yet", () => {
      const store = createDiskBuildProgressStore(join(home, "fresh"));

      expect(store.listPendingBuilds()).toEqual([]);
      expect(store.listLatestEndedPendingBuildsByName()).toEqual([]);
      expect(store.pendingBuild("missing")).toBeNull();
    });
  });
});
