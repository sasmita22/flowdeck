import { expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { controlTestIds, pageTestIds } from "../src/app/renderer/test-ids.js";
import { canonicalJson } from "../src/core/compiler/canonical-json.js";
import { hashBuild } from "../src/core/compiler/hash.js";
import type { Manifest } from "../src/core/compiler/lower.js";
import type { Flow } from "../src/core/flow/schema.js";
import { runsFolder } from "../src/core/run/workspace.js";
import { agent, gate, onWorkspaceMainFlow, thenWire } from "../test/fixtures/flow-builders.js";
import { seedFlow } from "../test/fixtures/seed-flow.js";
import { createTmpRepo, type TmpRepo } from "../test/fixtures/tmp-repo.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import { clickToQuit } from "./quit.js";
import { buildAndRun, buildOnCanvas, runFromDetail, startInRunDialog } from "./build-run.js";
import { endSessionsOfHome } from "./own-sessions.js";

const run = promisify(execFile);

let home: string;
let repo: TmpRepo;
let launched: LaunchedApp | undefined;

const laidOut = (nodes: unknown[], wires: unknown[]): Flow => {
  const built = onWorkspaceMainFlow(nodes, wires);
  return {
    ...built,
    nodes: built.nodes.map((node, index) => ({
      ...node,
      position: { x: index * 240, y: (index % 2) * 120 },
    })),
  };
};

const argvLog = () => join(home, "argv.log");

const launch = async (env: Record<string, string> = {}) => {
  launched = await launchWithFakeClaude({
    home,
    logPath: test.info().outputPath("app.log"),
    env: {
      FAKE_CLAUDE_LOG: argvLog(),
      FLOWDECK_CLAUDE_CONFIG: join(home, "claude.json"),
      ...env,
    },
  });
  await expect(launched.window.getByTestId(controlTestIds.build)).toBeVisible();
  return launched.window;
};

const quit = async () => {
  const current = launched;
  if (current === undefined) return;
  await current.app.evaluate(({ app }) => app.quit());
  await clickToQuit(current, pageTestIds.runQuitKeep);
  launched = undefined;
  await current.close();
};

const rows = <T>(sql: string, ...params: unknown[]): T[] => {
  const db = new Database(join(home, "flowdeck.db"), { readonly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
};

const latestRun = () =>
  rows<{ id: string; status: string; tmux_name: string; claude_session_id: string }>(
    `SELECT runs.id, runs.status, run_sessions.tmux_name, run_sessions.claude_session_id
       FROM runs JOIN run_sessions ON run_sessions.run_id = runs.id
      ORDER BY runs.created_at DESC, runs.rowid DESC LIMIT 1`,
  )[0];

const sentTwice = (runId: string) =>
  rows<{ node_id: string; n: number }>(
    "SELECT node_id, count(*) AS n FROM events WHERE run_id = ? AND kind = 'sent' GROUP BY node_id HAVING n > 1",
    runId,
  );

const sentCount = (runId: string, nodeId: string) =>
  rows<{ n: number }>(
    "SELECT count(*) AS n FROM events WHERE run_id = ? AND node_id = ? AND kind = 'sent'",
    runId,
    nodeId,
  )[0]?.n;

const tmuxAlive = async (name: string) => {
  try {
    await run("tmux", ["-L", name, "has-session", "-t", `=${name}`]);
    return true;
  } catch {
    return false;
  }
};

const status = (window: Page, runId: string, nodeId: string) =>
  window.getByTestId(pageTestIds.runStageStatus(runId, nodeId));

const openRun = async (window: Page, runId: string) => {
  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId("menu-runs").click();
  await window.getByTestId(pageTestIds.runOpen(runId)).click();
};

const atGate = (last: unknown): Flow =>
  laidOut(
    [agent("p1"), gate("g1", { settings: { instruction: "Check the plan" } }), last],
    [thenWire("p1", "g1"), thenWire("g1", (last as { id: string }).id)],
  );

const seedStaleConnectors = async (buildId: string) => {
  const db = new Database(join(home, "flowdeck.db"));
  try {
    const { dir } = db.prepare("SELECT dir FROM builds WHERE id = ?").get(buildId) as {
      dir: string;
    };
    const path = join(dir, "manifest.json");
    const built = JSON.parse(await readFile(path, "utf8")) as Manifest;
    const stale = { ...built, session: { connectors: ["jira"] } };
    const files = await Promise.all(
      Object.keys(stale.files).map(async (file) => ({
        path: file,
        content: await readFile(join(dir, file), "utf8"),
      })),
    );
    const hash = hashBuild([...files, { path: "manifest.json", content: canonicalJson(stale) }]);
    await writeFile(path, canonicalJson({ ...stale, hash }));
    const { sql: lock } = db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'builds_only_deleted_once'")
      .get() as { sql: string };
    db.transaction(() => {
      db.exec("DROP TRIGGER builds_only_deleted_once");
      db.prepare("UPDATE builds SET hash = ? WHERE id = ?").run(hash, buildId);
      db.exec(lock);
    })();
  } finally {
    db.close();
  }
};

const startAtGate = async (input: Flow, beforeRun?: (buildId: string) => Promise<void>) => {
  seedFlow(home, input, repo.path);
  const window = await launch();
  const buildId = await buildOnCanvas(window, home, "survive");
  await beforeRun?.(buildId);
  await runFromDetail(window);
  await expect(window.getByTestId("wait-panel")).toBeVisible({ timeout: 30_000 });
  const started = latestRun();
  if (started === undefined) throw new Error("no run was recorded");
  await expect(status(window, started.id, "p1")).toHaveAttribute("data-status", "done");
  return started;
};

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-rs-"));
  repo = await createTmpRepo({ commit: true });
  await writeFile(
    join(home, "claude.json"),
    JSON.stringify({ mcpServers: { jira: { command: "true" } } }),
  );
});

test.afterEach(async () => {
  try {
    const current = launched;
    launched = undefined;
    await current?.close();
  } finally {
    try {
      await endSessionsOfHome(home);
      await rm(home, { recursive: true, force: true });
    } finally {
      await repo.cleanup();
    }
  }
});

test("Quitting leaves the run and its session going, and a relaunch asks the open question again", async () => {
  const { id: runId, tmux_name: session } = await startAtGate(atGate(agent("s2")));
  const [before] = rows<{ id: number }>(
    "SELECT id FROM activity WHERE run_id = ? AND node_id = 'p1' ORDER BY seq LIMIT 1",
    runId,
  );
  if (before === undefined) throw new Error("p1 left no activity before the quit");

  await quit();

  expect(await tmuxAlive(session)).toBe(true);
  expect(latestRun()?.status).toBe("running");
  const window = await launch();
  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId("menu-runs").click();
  await expect(window.getByTestId(pageTestIds.runResult(runId))).toHaveText(
    /^(running|needs you)$/,
    { timeout: 20_000 },
  );
  await window.getByTestId(pageTestIds.runOpen(runId)).click();
  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveText("needs you", {
    timeout: 20_000,
  });
  await expect(window.getByTestId("wait-text").first()).toHaveText("Check the plan");
  await expect(status(window, runId, "p1")).toHaveAttribute("data-status", "done");
  await window.getByTestId("run-tab-activity").click();
  await expect(window.getByTestId(`activity-entry-${before.id}`)).toHaveAttribute(
    "data-node-id",
    "p1",
  );
  await window.getByTestId("run-tab-cost").click();
  await expect(window.getByTestId("cost-node-p1")).toBeVisible();
  await window.getByTestId("run-tab-files").click();
  await expect(window.getByTestId("files-empty")).toHaveText("No node has written a file yet");
  await window.getByTestId("run-tab-activity").click();
  await window.getByTestId("wait-continue").first().click();
  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveText("done", {
    timeout: 20_000,
  });
  expect(latestRun()?.status).toBe("done");
  expect(sentCount(runId, "p1")).toBe(1);
  expect(sentTwice(runId)).toEqual([]);
});

test("A run whose session ended while the app was closed shows interrupted, and Resume starts Claude again with --resume", async () => {
  const input = atGate(agent("p2"));
  const {
    id: runId,
    tmux_name: session,
    claude_session_id: claudeSessionId,
  } = await startAtGate(input, seedStaleConnectors);
  await quit();
  await run("tmux", ["-L", session, "kill-server"]);
  expect(await tmuxAlive(session)).toBe(false);

  const window = await launch();
  await openRun(window, runId);

  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveText("interrupted");
  await expect(window.getByTestId(pageTestIds.runPageNote)).toHaveText(
    "Flowdeck closed while this run was going, and its Claude session has ended since. Resume starts Claude again on the same conversation.",
  );
  await window.getByTestId(pageTestIds.runResume).click();
  await expect(window.getByTestId("wait-text").first()).toHaveText("Check the plan", {
    timeout: 20_000,
  });
  await window.getByTestId("wait-continue").first().click();
  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveText("done", {
    timeout: 30_000,
  });

  const launches = (await readFile(argvLog(), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((argv) => argv.filter((arg) => arg === "--plugin-dir").length < 2)
    .filter((argv) => !argv.includes("-p"));
  expect(launches).toHaveLength(2);
  const [firstLaunch, resumed] = launches;
  expect(firstLaunch).toEqual(expect.arrayContaining(["--session-id", claudeSessionId]));
  const valueOf = (flag: string) => {
    const at = firstLaunch?.indexOf(flag) ?? -1;
    return at === -1 ? undefined : firstLaunch?.[at + 1];
  };
  const [build] = rows<{ dir: string }>(
    "SELECT builds.dir FROM runs JOIN builds ON builds.id = runs.build_id WHERE runs.id = ?",
    runId,
  );
  expect(["--add-dir", "--settings", "--plugin-dir"].map(valueOf)).toEqual([
    runsFolder(build?.dir ?? ""),
    "settings.json",
    "plugin",
  ]);
  for (const argv of launches) {
    expect(argv).not.toContain("--mcp-config");
    expect(argv).not.toContain("--strict-mcp-config");
  }
  expect(resumed).toEqual(firstLaunch?.map((arg) => (arg === "--session-id" ? "--resume" : arg)));
  expect(sentCount(runId, "p1")).toBe(1);
  expect(sentCount(runId, "p2")).toBe(1);
});

test("After a relaunch the run's terminal opens on its session", async () => {
  const { id: runId, tmux_name: session } = await startAtGate(atGate(agent("s2")));
  await quit();

  const window = await launch();
  await openRun(window, runId);
  await window.getByTestId("run-tab-terminal").click();

  await expect(window.getByTestId("terminal-view")).toContainText(`Fake Claude in ${session}`, {
    timeout: 20_000,
  });
});

const runsOfBuild = (buildId: string) =>
  rows<{ id: string }>("SELECT id FROM runs WHERE build_id = ? ORDER BY rowid", buildId).map(
    (row) => row.id,
  );

const finished = async (window: Page) =>
  expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveAttribute("data-status", "done", {
    timeout: 20_000,
  });

const toRuns = async (window: Page) => {
  const back = window.getByTestId(controlTestIds.back).or(window.getByTestId(pageTestIds.runBack));
  if (await back.isVisible()) await back.click();
  await window.getByTestId("menu-runs").click();
};

test("Runs lists every run numbered within its build, filters by build, and keeps a deleted build's run whole, with no way back to the build", async () => {
  const { flowId } = seedFlow(home, laidOut([agent("p1")], []), repo.path);
  const window = await launch();
  const alpha = await buildAndRun(window, home, "alpha");
  await finished(window);
  await window.getByTestId(pageTestIds.runAgain).click();
  await startInRunDialog(window);
  await expect.poll(() => runsOfBuild(alpha).length, { timeout: 20_000 }).toBe(2);
  await finished(window);
  await window.getByTestId(pageTestIds.runBack).click();
  await window.getByTestId("menu-blueprints").click();
  await window.getByTestId(pageTestIds.blueprintOpen(flowId)).click();
  const beta = await buildAndRun(window, home, "beta");
  await finished(window);
  const [alphaFirst, alphaSecond] = runsOfBuild(alpha);
  const [betaFirst] = runsOfBuild(beta);
  if (alphaFirst === undefined || alphaSecond === undefined || betaFirst === undefined) {
    throw new Error("the three runs were not recorded");
  }

  await toRuns(window);
  await expect(window.getByTestId(pageTestIds.runCard(alphaFirst))).toContainText("#1 alpha");
  await expect(window.getByTestId(pageTestIds.runCard(alphaSecond))).toContainText("#2 alpha");
  await expect(window.getByTestId(pageTestIds.runCard(betaFirst))).toContainText("#1 beta");
  await expect(window.getByTestId(pageTestIds.runCardStages(betaFirst))).toHaveText(
    "stages 3 of 3",
  );

  const filter = window.getByTestId(pageTestIds.runsBuildFilter);
  await filter.selectOption({ label: "alpha" });
  await expect(window.getByTestId(pageTestIds.runCard(alphaFirst))).toBeVisible();
  await expect(window.getByTestId(pageTestIds.runCard(alphaSecond))).toBeVisible();
  await expect(window.getByTestId(pageTestIds.runCard(betaFirst))).toHaveCount(0);
  await filter.selectOption({ label: "All builds" });
  await expect(window.getByTestId(pageTestIds.runCard(betaFirst))).toBeVisible();

  await window.getByTestId("menu-builds").click();
  await window.getByTestId(pageTestIds.buildMenu(beta)).click();
  await window.getByTestId(pageTestIds.buildDelete(beta)).click();
  await window.getByTestId(pageTestIds.deletePromptConfirm).click();
  await expect(window.getByTestId(pageTestIds.buildCard(beta))).toHaveCount(0);
  await expect(window.getByTestId(pageTestIds.buildCard(alpha))).toBeVisible();
  await window.getByTestId("menu-runs").click();
  const betaCard = window.getByTestId(pageTestIds.runCard(betaFirst));
  await expect(betaCard).toContainText("#1 beta");
  await expect(betaCard).not.toContainText("deleted");
  await expect(filter.locator("option", { hasText: "deleted" })).toHaveCount(0);
  await expect(filter.locator("option", { hasText: "beta" })).toHaveCount(1);

  await window.getByTestId(pageTestIds.runOpen(betaFirst)).click();
  await finished(window);
  await expect(window.getByTestId(pageTestIds.title)).toContainText("beta");
  await expect(window.getByTestId(pageTestIds.runStageStatus(betaFirst, "p1"))).toHaveAttribute(
    "data-status",
    "done",
  );
  await expect(window.getByTestId(pageTestIds.runStoryAccount)).toContainText(
    "The fake run ended.",
    {
      timeout: 20_000,
    },
  );
  await window.getByTestId("run-tab-cost").click();
  await expect(window.getByTestId("cost-node-p1")).toBeVisible();
  await expect(window.getByTestId("cost-total")).toContainText("Session");
  await expect(window.getByTestId(pageTestIds.runBuildTag)).toHaveCount(0);
  await expect(window.getByTestId(pageTestIds.runAgain)).toHaveCount(0);
  await expect(window.getByTestId(pageTestIds.runResume)).toHaveCount(0);

  await window.getByTestId(pageTestIds.runBack).click();
  await window.getByTestId("menu-builds").click();
  await expect(window.getByTestId(pageTestIds.buildCard(alpha))).toBeVisible();
  await expect(window.getByTestId(pageTestIds.buildCard(beta))).toHaveCount(0);
});
