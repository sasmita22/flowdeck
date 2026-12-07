import Database from "better-sqlite3";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqliteFlowStore } from "../../../src/adapters/sqlite/flows.js";
import { openDatabase } from "../../../src/adapters/sqlite/open-database.js";

const migrationsDir = fileURLToPath(
  new URL("../../../src/adapters/sqlite/migrations/", import.meta.url),
);

type StoredNode = { id: string; type: string; settings: Record<string, unknown> };
type StoredPort = [node: string, name: string, direction: "in" | "out"];
type StoredWire = [fromNode: string, fromPort: string, toNode: string, toPort: string];

const producer: StoredNode = {
  id: "plan",
  type: "agent",
  settings: {
    instructions: "Fix {{ticket}}",
    model: "sonnet",
    produces: [{ variable: "go", yesIf: "tests pass", noIf: "tests fail" }],
  },
};
const branch: StoredNode = { id: "b", type: "branch", settings: { variable: "go", shared: true } };
const onTrue: StoredNode = {
  id: "ship",
  type: "agent",
  settings: {
    instructions: "Write yesIf and noIf in the notes, shared with the team",
    model: "sonnet",
  },
};
const onFalse: StoredNode = {
  id: "fix",
  type: "agent",
  settings: { instructions: "Fix it", model: "sonnet" },
};
const nodes = [producer, branch, onTrue, onFalse];

const oldPorts: StoredPort[] = [
  ["plan", "in", "in"],
  ["plan", "out", "out"],
  ["b", "in", "in"],
  ["b", "yes", "out"],
  ["b", "no", "out"],
  ["ship", "in", "in"],
  ["ship", "out", "out"],
  ["fix", "in", "in"],
  ["fix", "out", "out"],
];
const oldWires: StoredWire[] = [
  ["plan", "out", "b", "in"],
  ["b", "yes", "ship", "in"],
  ["b", "no", "fix", "in"],
];

const containers = [
  { id: "workspace-1", kind: "workspace", model: "sonnet", nodes: [] },
  {
    id: "session-1",
    kind: "session",
    name: "main",
    repo: "/tmp/repo",
    branch: "main",
    model: "sonnet",
    nodes: nodes.map(({ id }) => id),
  },
];
const flowSettings = { buildModel: "sonnet", permissionMode: "default" };

function seedOldBlueprint(db: Database.Database, flowId: string): void {
  db.transaction(() => {
    db.prepare("INSERT INTO flows (id, name, created_at) VALUES (?, ?, '2026-01-01')").run(
      flowId,
      flowId,
    );
    for (const [ordinal, node] of nodes.entries()) {
      db.prepare(
        `INSERT INTO nodes (flow_id, version, ordinal, id, type, label, x, y, parent, settings)
         VALUES (?, 1, ?, ?, ?, ?, 0, 0, NULL, ?)`,
      ).run(flowId, ordinal, node.id, node.type, node.id, JSON.stringify(node.settings));
    }
    for (const [ordinal, [node, name, direction]] of oldPorts.entries()) {
      db.prepare(
        `INSERT INTO ports (flow_id, version, node_id, ordinal, name, direction, kind)
         VALUES (?, 1, ?, ?, ?, ?, 'then')`,
      ).run(flowId, node, ordinal, name, direction);
    }
    for (const [ordinal, [fromNode, fromPort, toNode, toPort]] of oldWires.entries()) {
      db.prepare(
        `INSERT INTO wires (flow_id, version, ordinal, kind, from_node, from_port, to_node, to_port, file)
         VALUES (?, 1, ?, 'then', ?, ?, ?, ?, NULL)`,
      ).run(flowId, ordinal, fromNode, fromPort, toNode, toPort);
    }
    db.prepare(
      `INSERT INTO flow_versions (flow_id, version, session, containers, settings, saved_at)
       VALUES (?, 1, '{}', ?, ?, '2026-01-01')`,
    ).run(flowId, JSON.stringify(containers), JSON.stringify(flowSettings));
  })();
}

const lockTriggers = (db: Database.Database) =>
  db
    .prepare(
      `SELECT name, sql FROM sqlite_master
        WHERE type = 'trigger' AND tbl_name IN ('nodes', 'ports', 'wires', 'flow_versions')
        ORDER BY name`,
    )
    .all();

const portsOf = (db: Database.Database, flowId: string) =>
  db
    .prepare("SELECT node_id, name, direction FROM ports WHERE flow_id = ? ORDER BY ordinal")
    .raw()
    .all(flowId);

const wiresOf = (db: Database.Database, flowId: string) =>
  db
    .prepare(
      "SELECT from_node, from_port, to_node, to_port FROM wires WHERE flow_id = ? ORDER BY ordinal",
    )
    .raw()
    .all(flowId);

const settingsOf = (db: Database.Database, flowId: string, nodeId: string): unknown =>
  JSON.parse(
    db
      .prepare("SELECT settings FROM nodes WHERE flow_id = ? AND id = ?")
      .pluck()
      .get(flowId, nodeId) as string,
  );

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

describe("rewriting a saved yes/no Branch to true/false in place", () => {
  let folder: string;
  const opened: Database.Database[] = [];

  const stageBefore = async (migration: string) => {
    const dir = join(folder, `before-${migration}`);
    await mkdir(dir);
    for (const file of (await readdir(migrationsDir)).filter((each) => each < migration)) {
      await copyFile(join(migrationsDir, file), join(dir, file));
    }
    return dir;
  };

  const migrated = async () => {
    const path = join(folder, "flowdeck.db");
    const old = openDatabase({ path, migrationsDir: await stageBefore("032") });
    seedOldBlueprint(old, "old");
    const triggersBefore = lockTriggers(old);
    old.close();
    const db = openDatabase({ path });
    opened.push(db);
    return { db, triggersBefore };
  };

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "fd-branch-true-false-"));
  });

  afterEach(async () => {
    for (const db of opened.splice(0)) db.close();
    await rm(folder, { recursive: true, force: true });
  });

  it("renames the Branch's yes and no ports to true and false, leaving every other port", async () => {
    const { db } = await migrated();

    expect(portsOf(db, "old")).toEqual(
      oldPorts.map(([node, name, direction]) => [
        node,
        node === "b" ? ({ yes: "true", no: "false" }[name] ?? name) : name,
        direction,
      ]),
    );
  });

  it("moves the wires leaving the Branch's yes and no to true and false, leaving every other wire", async () => {
    const { db } = await migrated();

    expect(wiresOf(db, "old")).toEqual([
      ["plan", "out", "b", "in"],
      ["b", "true", "ship", "in"],
      ["b", "false", "fix", "in"],
    ]);
  });

  it("turns the produce row's yesIf and noIf into trueIf and falseIf with the same texts", async () => {
    const { db } = await migrated();

    expect(settingsOf(db, "old", "plan")).toEqual({
      instructions: "Fix {{ticket}}",
      model: "sonnet",
      produces: [{ variable: "go", trueIf: "tests pass", falseIf: "tests fail" }],
    });
  });

  it("drops shared from the Branch settings", async () => {
    const { db } = await migrated();

    expect(settingsOf(db, "old", "b")).toEqual({ variable: "go" });
  });

  it("leaves the settings of nodes that neither branch nor produce as they were", async () => {
    const { db } = await migrated();

    expect(settingsOf(db, "old", "ship")).toEqual(onTrue.settings);
    expect(settingsOf(db, "old", "fix")).toEqual(onFalse.settings);
  });

  it("keeps every lock trigger with the same SQL as before", async () => {
    const { db, triggersBefore } = await migrated();

    expect(triggersBefore).toHaveLength(12);
    expect(lockTriggers(db)).toEqual(triggersBefore);
  });

  it.each(["nodes", "ports", "wires", "flow_versions"])(
    "still refuses updating and deleting a saved %s row",
    async (table) => {
      const { db } = await migrated();

      refusedByTrigger(() =>
        db.prepare(`UPDATE ${table} SET version = version WHERE flow_id = 'old'`).run(),
      );
      refusedByTrigger(() => db.prepare(`DELETE FROM ${table} WHERE flow_id = 'old'`).run());
    },
  );

  it("lists and loads the blueprint, inferring its variables", async () => {
    const { db } = await migrated();
    const store = new SqliteFlowStore({ db });

    expect(store.list().map(({ flowId }) => flowId)).toEqual(["old"]);
    const loaded = store.load({ flowId: "old", version: 1 });
    expect(loaded?.flow.settings.variables).toEqual(
      expect.arrayContaining([
        { name: "go", type: "true/false", options: [], mode: "mandatory", role: "internal" },
        { name: "ticket", type: "text", options: [], mode: "mandatory", role: "internal" },
      ]),
    );
    expect(loaded?.flow.settings.variables).toHaveLength(2);
  });
});
