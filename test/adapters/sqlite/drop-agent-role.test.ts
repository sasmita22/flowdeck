import Database from "better-sqlite3";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteFlowStore } from "../../../src/adapters/sqlite/flows.js";
import { openDatabase } from "../../../src/adapters/sqlite/open-database.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import { flowSettings, output, thenWire, trigger } from "../../fixtures/flow-builders.js";

const migrationsDir = fileURLToPath(
  new URL("../../../src/adapters/sqlite/migrations/", import.meta.url),
);

const instructions = "x".repeat(200);
const withRole = { role: "Reviewer", instructions, model: "sonnet", produces: [] };
const withoutRole = { instructions, model: "sonnet", produces: [] };

const agentNode = (settings: Record<string, unknown>) => ({
  id: "a1",
  type: "agent",
  label: "Review",
  position: { x: 0, y: 0 },
  settings,
});

const unparsed = (nodes: unknown[], wires: unknown[]) =>
  ({ nodes, wires, containers: [], settings: flowSettings }) as unknown as Flow;

const withAgent = (settings: Record<string, unknown>) =>
  unparsed(
    [trigger("start"), agentNode(settings), output("stop")],
    [thenWire("start", "a1"), thenWire("a1", "stop")],
  );

const noAgent = unparsed([trigger("start"), output("stop")], [thenWire("start", "stop")]);

function saveBlueprint(
  db: Database.Database,
  id: string,
  versions: Flow[],
  options: { deleted?: boolean } = {},
): void {
  const store = new SqliteFlowStore({ db, newId: () => id });
  const [first, ...later] = versions;
  if (first === undefined) throw new Error("no versions");
  store.save(first, { name: id });
  for (const version of later) store.save(version, id);
  if (options.deleted === true) store.delete(id);
}

const manifestJson = JSON.stringify({
  version: 1,
  containers: [
    { kind: "workspace", nodes: [] },
    { kind: "session", nodes: [{ id: "a1", type: "agent", settings: withRole }] },
  ],
  files: {},
});

function seedBuildRunAndPending(db: Database.Database, flowId: string): void {
  db.transaction(() => {
    const build = `${flowId}-b`;
    db.prepare(
      `INSERT INTO build_nodes (build_id, ordinal, node_id, type, config, file)
       VALUES (?, 0, 'a1', 'agent', ?, NULL)`,
    ).run(build, JSON.stringify(withRole));
    db.prepare(
      `INSERT INTO builds (id, hash, name, dir, created_at, flow_id, version)
       VALUES (?, ?, ?, '/fd/b', 1, ?, 1)`,
    ).run(build, build, build, flowId);
    db.prepare("INSERT INTO build_manifests (build_id, manifest_json) VALUES (?, ?)").run(
      build,
      manifestJson,
    );
    db.prepare(
      `INSERT INTO pending_builds (id, flow_id, version, name, origin_json, started_at, ended_at, outcome, build_id)
       VALUES (?, ?, 1, ?, '{}', 1, 2, 'built', ?)`,
    ).run(`${flowId}-p`, flowId, build, build);
    db.prepare(
      `INSERT INTO pending_builds (id, flow_id, version, name, origin_json, started_at)
       VALUES (?, ?, 1, ?, '{}', 3)`,
    ).run(`${flowId}-open`, flowId, `${flowId}-open`);
    db.prepare(
      `INSERT INTO runs (id, build_dir, inputs, status, created_at, build_id, manifest_json, number)
       VALUES (?, '/fd/b', '{}', 'done', '2026-01-01', ?, ?, 1)`,
    ).run(`${flowId}-r`, build, manifestJson);
  })();
}

const countOf = (db: Database.Database, table: string, column: string, value: string) =>
  db.prepare(`SELECT count(*) FROM ${table} WHERE ${column} = ?`).pluck().get(value) as number;

const blueprintRowsOf = (db: Database.Database, id: string) => ({
  flows: countOf(db, "flows", "id", id),
  flow_versions: countOf(db, "flow_versions", "flow_id", id),
  nodes: countOf(db, "nodes", "flow_id", id),
  ports: countOf(db, "ports", "flow_id", id),
  wires: countOf(db, "wires", "flow_id", id),
});

const buildRowsOf = (db: Database.Database, id: string) => ({
  builds: countOf(db, "builds", "flow_id", id),
  build_nodes: countOf(db, "build_nodes", "build_id", `${id}-b`),
  build_manifests: countOf(db, "build_manifests", "build_id", `${id}-b`),
  pending_builds: countOf(db, "pending_builds", "flow_id", id),
  runs: countOf(db, "runs", "build_id", `${id}-b`),
});

const noBlueprintRows = { flows: 0, flow_versions: 0, nodes: 0, ports: 0, wires: 0 };

const refusedByTrigger = (write: () => unknown) => {
  let code: string | undefined;
  try {
    write();
  } catch (error) {
    if (error instanceof Database.SqliteError) code = error.code;
    else throw error;
  }
  expect(code).toBe("SQLITE_CONSTRAINT_TRIGGER");
};

describe("dropping stored blueprints whose Agent still holds a role", () => {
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

  const migrated = async (seed: (db: Database.Database) => void) => {
    const path = join(folder, "flowdeck.db");
    const old = openDatabase({ path, migrationsDir: await stage("030") });
    seed(old);
    const ids = old.prepare("SELECT id FROM flows ORDER BY id").pluck().all() as string[];
    const before = Object.fromEntries(
      ids.map((id) => [id, { ...blueprintRowsOf(old, id), ...buildRowsOf(old, id) }]),
    );
    old.close();
    const db = openDatabase({ path, migrationsDir: await stage("031") });
    opened.push(db);
    return { db, before };
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "fd-drop-agent-role-"));
  });

  afterEach(async () => {
    for (const db of opened.splice(0)) db.close();
    await rm(folder, { recursive: true, force: true });
  });

  it("removes a blueprint whose latest version holds a role, with every version, node, port and wire", async () => {
    const { db, before } = await migrated((old) => {
      saveBlueprint(old, "gone", [withAgent(withoutRole), withAgent(withRole)]);
    });

    expect(before.gone).toMatchObject({ flows: 1, flow_versions: 2 });
    expect(blueprintRowsOf(db, "gone")).toEqual(noBlueprintRows);
  });

  it("removes a blueprint that holds a role only in an older version", async () => {
    const { db, before } = await migrated((old) => {
      saveBlueprint(old, "older", [withAgent(withRole), withAgent(withoutRole)]);
    });

    expect(before.older).toMatchObject({ flows: 1, flow_versions: 2 });
    expect(blueprintRowsOf(db, "older")).toEqual(noBlueprintRows);
  });

  it("removes a deleted blueprint that holds a role", async () => {
    const { db, before } = await migrated((old) => {
      saveBlueprint(old, "deleted", [withAgent(withRole)], { deleted: true });
    });

    expect(before.deleted).toMatchObject({ flows: 1 });
    expect(blueprintRowsOf(db, "deleted")).toEqual(noBlueprintRows);
  });

  it("keeps every row of a blueprint whose Agent holds no role", async () => {
    const { db, before } = await migrated((old) => {
      saveBlueprint(old, "gone", [withAgent(withRole)]);
      saveBlueprint(old, "kept", [withAgent(withoutRole), withAgent(withoutRole)]);
    });

    expect(blueprintRowsOf(db, "gone")).toEqual(noBlueprintRows);
    expect(before.kept).toMatchObject({ flows: 1, flow_versions: 2 });
    expect({ ...blueprintRowsOf(db, "kept"), ...buildRowsOf(db, "kept") }).toEqual(before.kept);
  });

  it("keeps the build, run and pending builds of a dropped blueprint", async () => {
    const { db, before } = await migrated((old) => {
      saveBlueprint(old, "gone", [withAgent(withRole)]);
      seedBuildRunAndPending(old, "gone");
    });

    expect(before.gone).toMatchObject({
      builds: 1,
      build_nodes: 1,
      build_manifests: 1,
      pending_builds: 2,
      runs: 1,
    });
    expect(blueprintRowsOf(db, "gone")).toEqual(noBlueprintRows);
    expect(buildRowsOf(db, "gone")).toEqual({
      builds: 1,
      build_nodes: 1,
      build_manifests: 1,
      pending_builds: 2,
      runs: 1,
    });
  });

  it.each(["wires", "ports", "nodes", "flow_versions"])(
    "still refuses deleting a saved %s row afterwards",
    async (table) => {
      const { db } = await migrated((old) => {
        saveBlueprint(old, "gone", [withAgent(withRole)]);
        saveBlueprint(old, "kept", [noAgent]);
      });

      expect(blueprintRowsOf(db, "gone")).toEqual(noBlueprintRows);
      refusedByTrigger(() => db.prepare(`DELETE FROM ${table} WHERE flow_id = 'kept'`).run());
      expect(blueprintRowsOf(db, "kept")[table as keyof typeof noBlueprintRows]).toBeGreaterThan(0);
    },
  );

  it("lists the kept blueprint and only it", async () => {
    const { db } = await migrated((old) => {
      saveBlueprint(old, "gone", [withAgent(withRole)]);
      saveBlueprint(old, "older", [withAgent(withRole), noAgent]);
      saveBlueprint(old, "kept", [noAgent]);
    });

    const listed = new SqliteFlowStore({ db }).list();

    expect(listed.map((summary) => summary.flowId)).toEqual(["kept"]);
  });
});
