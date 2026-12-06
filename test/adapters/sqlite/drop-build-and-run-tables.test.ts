import Database from "better-sqlite3";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteFlowStore } from "../../../src/adapters/sqlite/flows.js";
import { openDatabase } from "../../../src/adapters/sqlite/open-database.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import { agent, flowSettings, output, thenWire, trigger } from "../../fixtures/flow-builders.js";

const migrationsDir = fileURLToPath(
  new URL("../../../src/adapters/sqlite/migrations/", import.meta.url),
);

const migrationName = "031_drop_build_and_run_tables";

const blueprintTables = ["flows", "flow_versions", "nodes", "ports", "wires"] as const;
const keptTables = [...blueprintTables, "migrations"].sort();

const flowOf = (label: string): Flow =>
  ({
    nodes: [trigger("start"), { ...agent("a1"), label }, output("stop")],
    wires: [thenWire("start", "a1"), thenWire("a1", "stop")],
    containers: [],
    settings: flowSettings,
  }) as unknown as Flow;

const manifestJson = JSON.stringify({ version: 1, containers: [], files: {} });

function seedBuildRunAndPending(db: Database.Database, flowId: string): void {
  db.transaction(() => {
    const build = `${flowId}-b`;
    db.prepare(
      `INSERT INTO build_nodes (build_id, ordinal, node_id, type, config, file)
       VALUES (?, 0, 'a1', 'agent', '{}', NULL)`,
    ).run(build);
    db.prepare(
      `INSERT INTO builds (id, hash, name, dir, created_at, flow_id, version)
       VALUES (?, ?, ?, '/fd/b', 1, ?, 1)`,
    ).run(build, build, build, flowId);
    db.prepare("INSERT INTO build_manifests (build_id, manifest_json) VALUES (?, ?)").run(
      build,
      manifestJson,
    );
    db.prepare(
      `INSERT INTO pending_builds (id, flow_id, version, name, origin_json, started_at)
       VALUES (?, ?, 1, ?, '{}', 3)`,
    ).run(`${flowId}-p`, flowId, `${flowId}-p`);
    db.prepare(
      `INSERT INTO runs (id, build_dir, inputs, status, created_at, build_id, manifest_json, number)
       VALUES (?, '/fd/b', '{}', 'done', '2026-01-01', ?, ?, 1)`,
    ).run(`${flowId}-r`, build, manifestJson);
  })();
}

const userTables = (db: Database.Database) =>
  (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      )
      .pluck()
      .all() as string[]
  ).sort();

const rowsOf = (db: Database.Database, table: string) =>
  db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();

const blueprintDump = (db: Database.Database) =>
  Object.fromEntries(blueprintTables.map((table) => [table, rowsOf(db, table)]));

type TriggerRow = { name: string; tbl_name: string; sql: string };

const triggersOn = (db: Database.Database, tables: readonly string[]) =>
  (
    db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all() as TriggerRow[]
  ).filter((row) => tables.includes(row.tbl_name));

const allTriggers = (db: Database.Database) =>
  db
    .prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
    .all() as TriggerRow[];

const refusalOf = (write: () => unknown): { code: string; message: string } | undefined => {
  try {
    write();
  } catch (error) {
    if (error instanceof Database.SqliteError) return { code: error.code, message: error.message };
    throw error;
  }
  return undefined;
};

describe("dropping every build, run and build-progress table", () => {
  let folder: string;
  const opened: Database.Database[] = [];

  const stage = async (before: string) => {
    const dir = join(folder, `before-${before}`);
    await mkdir(dir);
    for (const file of (await readdir(migrationsDir)).filter((each) => each < before)) {
      await copyFile(join(migrationsDir, file), join(dir, file));
    }
    return dir;
  };

  const migrated = async () => {
    const path = join(folder, "flowdeck.db");
    const old = openDatabase({ path, migrationsDir: await stage("031") });
    const store = new SqliteFlowStore({
      db: old,
      newId: (() => {
        const ids = ["kept", "pinned", "deleted"];
        return () => ids.shift() ?? "extra";
      })(),
    });
    store.save(flowOf("Review"), { name: "kept" });
    store.save(flowOf("Review again"), "kept");
    store.save(flowOf("Pinned"), { name: "pinned" });
    store.pin("pinned", true);
    store.save(flowOf("Gone"), { name: "deleted" });
    store.delete("deleted");
    seedBuildRunAndPending(old, "kept");
    seedBuildRunAndPending(old, "pinned");
    const before = {
      tables: userTables(old),
      blueprints: blueprintDump(old),
      triggers: triggersOn(old, keptTables),
      migrations: old.prepare("SELECT name FROM migrations ORDER BY name").pluck().all(),
    };
    old.close();
    const db = openDatabase({ path });
    opened.push(db);
    return { db, before };
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "fd-drop-build-run-"));
  });

  afterEach(async () => {
    for (const db of opened.splice(0)) db.close();
    await rm(folder, { recursive: true, force: true });
  });

  it("ships the migration under a name the clean-start sweep does not match", async () => {
    const named = (await readdir(migrationsDir)).filter((file) => file.startsWith("031"));

    expect(named).toEqual([`${migrationName}.sql`]);
  });

  it("leaves only the blueprint tables and migrations", async () => {
    const { db, before } = await migrated();

    expect(before.tables).toEqual(expect.arrayContaining(["builds", "runs", "pending_builds"]));
    expect(userTables(db)).toEqual(keptTables);
  });

  it("keeps every blueprint row as it was", async () => {
    const { db, before } = await migrated();

    expect(before.blueprints.flows).toHaveLength(3);
    expect(blueprintDump(db)).toEqual(before.blueprints);
  });

  it("records the migration after the ones already applied", async () => {
    const { db, before } = await migrated();

    expect(db.prepare("SELECT name FROM migrations ORDER BY name").pluck().all()).toEqual([
      ...before.migrations,
      `${migrationName}.sql`,
      "032_branch_true_false.sql",
    ]);
  });

  it("keeps the triggers of the kept tables and no others", async () => {
    const { db, before } = await migrated();

    expect(before.triggers.length).toBeGreaterThan(0);
    expect(allTriggers(db)).toEqual(before.triggers);
  });

  it("leaves no broken foreign key", async () => {
    const { db } = await migrated();

    expect(db.pragma("foreign_key_check")).toEqual([]);
  });

  const lockedVersion = "saved flow versions are locked";

  it.each([
    ["flow_versions_no_delete", "DELETE FROM flow_versions WHERE flow_id = 'kept'", lockedVersion],
    [
      "flow_versions_no_replace",
      "INSERT INTO flow_versions (flow_id, version, session, saved_at) VALUES ('kept', 1, 's', 'now')",
      lockedVersion,
    ],
    [
      "flow_versions_no_update",
      "UPDATE flow_versions SET session = 'x' WHERE flow_id = 'kept'",
      lockedVersion,
    ],
    [
      "flows_deleted_at_set_once",
      "UPDATE flows SET deleted_at = 1 WHERE id = 'deleted'",
      "a blueprint is deleted once",
    ],
    ["nodes_no_delete", "DELETE FROM nodes WHERE flow_id = 'kept'", lockedVersion],
    [
      "nodes_no_insert",
      "INSERT INTO nodes (flow_id, version, ordinal, id, type, label, x, y, parent, settings) VALUES ('kept', 1, 99, 'n', 'agent', 'n', 0, 0, NULL, '{}')",
      lockedVersion,
    ],
    ["nodes_no_update", "UPDATE nodes SET label = 'x' WHERE flow_id = 'kept'", lockedVersion],
    ["ports_no_delete", "DELETE FROM ports WHERE flow_id = 'kept'", lockedVersion],
    [
      "ports_no_insert",
      "INSERT INTO ports (flow_id, version, node_id, ordinal, name, direction, kind) VALUES ('kept', 1, 'n', 99, 'p', 'in', 'then')",
      lockedVersion,
    ],
    ["ports_no_update", "UPDATE ports SET name = 'x' WHERE flow_id = 'kept'", lockedVersion],
    ["wires_no_delete", "DELETE FROM wires WHERE flow_id = 'kept'", lockedVersion],
    [
      "wires_no_insert",
      "INSERT INTO wires (flow_id, version, ordinal, kind, from_node, from_port, to_node, to_port, file) VALUES ('kept', 1, 99, 'then', 'a', 'out', 'b', 'in', NULL)",
      lockedVersion,
    ],
    ["wires_no_update", "UPDATE wires SET kind = 'x' WHERE flow_id = 'kept'", lockedVersion],
  ])("still fires %s", async (name, write, message) => {
    const { db, before } = await migrated();
    const rowsBefore = blueprintDump(db);

    expect(before.triggers.map((row) => row.name)).toContain(name);
    expect(refusalOf(() => db.prepare(write).run())).toEqual({
      code: "SQLITE_CONSTRAINT_TRIGGER",
      message,
    });
    expect(blueprintDump(db)).toEqual(rowsBefore);
  });

  it("holds exactly the kept triggers fired above", async () => {
    const { before } = await migrated();

    expect(before.triggers.map((row) => row.name).sort()).toEqual([
      "flow_versions_no_delete",
      "flow_versions_no_replace",
      "flow_versions_no_update",
      "flows_deleted_at_set_once",
      "nodes_no_delete",
      "nodes_no_insert",
      "nodes_no_update",
      "ports_no_delete",
      "ports_no_insert",
      "ports_no_update",
      "wires_no_delete",
      "wires_no_insert",
      "wires_no_update",
    ]);
  });

  it("still saves, lists and opens blueprints afterwards", async () => {
    const { db } = await migrated();
    const store = new SqliteFlowStore({ db, newId: () => "fresh" });

    store.save(flowOf("Next"), "kept");
    store.save(flowOf("Fresh"), { name: "fresh" });

    expect(
      store
        .list()
        .map((summary) => summary.flowId)
        .sort(),
    ).toEqual(["fresh", "kept", "pinned"]);
    expect(
      db.prepare("SELECT count(*) FROM flow_versions WHERE flow_id = 'kept'").pluck().get(),
    ).toBe(3);
  });

  it("opens an already-migrated database again without change", async () => {
    const { db } = await migrated();
    const dump = blueprintDump(db);
    db.close();
    opened.splice(0);

    const again = openDatabase({ path: join(folder, "flowdeck.db") });
    opened.push(again);

    expect(userTables(again)).toEqual(keptTables);
    expect(blueprintDump(again)).toEqual(dump);
  });
});
