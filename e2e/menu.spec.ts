import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  buildDialogTestIds,
  controlTestIds,
  pageTestIds,
  paletteTestId,
  readoutTestIds,
} from "../src/app/renderer/test-ids.js";
import { agent, flow, onMainFlow, thenWire } from "../test/fixtures/flow-builders.js";
import { seedBlueprint } from "../test/fixtures/seed-flow.js";
import { createTmpRepo, type TmpRepo } from "../test/fixtures/tmp-repo.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import {
  agentOutcome,
  agentStepsOf,
  buildIdentityOf,
  buildIdNamed,
  builtIdNamed,
  waitForBuilt,
  writeRunFolder,
} from "./build-run.js";
import { endSessionsOfHome } from "./own-sessions.js";

const secret = "xoxb-fd59-never-shown";

let home: string;
let repo: TmpRepo;
let claudeConfig: string;
let launched: LaunchedApp | undefined;

const twoAgents = () =>
  JSON.parse(
    readFileSync(new URL("../test/fixtures/app-run-two-agents.json", import.meta.url), "utf8"),
  ) as unknown;

const planAndBuild = () => onMainFlow([agent("p1"), agent("p2")], [thenWire("p1", "p2")]);

const launch = async () => {
  launched = await launchWithFakeClaude({
    home,
    logPath: test.info().outputPath("app.log"),
    env: { FLOWDECK_CLAUDE_CONFIG: claudeConfig },
  });
  await expect(launched.window.getByTestId(controlTestIds.save)).toBeVisible();
  return launched;
};

const relaunch = async () => {
  const previous = launched;
  launched = undefined;
  await previous?.close();
  return launch();
};

const closeApp = async () => {
  const previous = launched;
  launched = undefined;
  await previous?.close();
};

const shot = async (target: LaunchedApp, testInfo: TestInfo, name: string) => {
  const { window } = target;
  await window.emulateMedia({ colorScheme: null });
  await target.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800);
  });
  await window.waitForFunction(() => innerWidth === 1280 && innerHeight === 800);
  await window.evaluate(() => document.fonts.ready);
  await window.mouse.move(1, 1);
  const path = testInfo.outputPath(`${name}.png`);
  await window.screenshot({ path });
  await writeFile(
    testInfo.outputPath(`${name}.aria.yml`),
    await window.locator("body").ariaSnapshot(),
  );
  await testInfo.attach(`${name}.png`, { path, contentType: "image/png" });
};

const drop = (window: Page, type: Parameters<typeof paletteTestId>[0], x: number) =>
  window.getByTestId(paletteTestId(type)).dragTo(window.getByTestId("canvas"), {
    targetPosition: { x, y: 150 },
  });

const rename = async (window: Page, name: string) => {
  const title = window.getByTestId(controlTestIds.title);
  await title.fill(name);
  await title.press("Enter");
  await expect(title).toHaveValue(name);
};

const saveNow = async (window: Page) => {
  await window.getByTestId(controlTestIds.save).click();
  await expect(window.getByTestId("flow-unsaved")).toHaveCount(0);
};

const readout = (window: Page) => window.getByTestId(readoutTestIds.flow);

const byPrefix = (window: Page, prefix: string, text?: string): Locator => {
  const all = window.locator(`[data-testid^="${prefix}"]`);
  return text === undefined ? all : all.filter({ hasText: text });
};

const dbRows = <T>(sql: string): T[] => {
  const db = new Database(join(home, "flowdeck.db"), { readonly: true });
  try {
    return db.prepare(sql).all() as T[];
  } finally {
    db.close();
  }
};

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-menu-"));
  repo = await createTmpRepo({ commit: true });
  claudeConfig = join(home, "claude.json");
  await writeFile(
    claudeConfig,
    JSON.stringify({
      mcpServers: { slack: { command: "slack-mcp", env: { SLACK_TOKEN: secret } } },
    }),
  );
});

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    try {
      await endSessionsOfHome(home);
      await rm(home, { recursive: true, force: true });
    } finally {
      await repo.cleanup();
    }
  }
});

test("Two blueprints each keep their own canvas, after a reload too", async () => {
  const testInfo = test.info();
  let { window } = await launch();

  await rename(window, "Alpha");
  await drop(window, "agent", 200);
  await saveNow(window);

  await window.getByTestId(controlTestIds.back).click();
  await expect(window.getByTestId(pageTestIds.title)).toHaveText("Blueprints");
  const appMenu = window.getByRole("navigation", { name: "App" });
  await expect(appMenu.getByTestId("menu-blueprints")).toBeVisible();
  await expect(window.getByTestId("menu-new")).toHaveCount(0);
  await expect(appMenu.getByText("New blueprint")).toHaveCount(0);
  await window.getByTestId(pageTestIds.create).click();
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Untitled");
  await expect(readout(window)).not.toContainText('"agent-1"');
  await rename(window, "Beta");
  await drop(window, "gate", 200);
  await saveNow(window);

  await drop(window, "agent", 420);
  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId(pageTestIds.leaveDiscard).click();
  await expect(byPrefix(window, "blueprint-card-")).toHaveCount(2);
  await byPrefix(window, "blueprint-open-", "Alpha").click();
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Alpha");
  await expect(readout(window)).toContainText('"id":"agent-1"');
  await expect(readout(window)).not.toContainText('"gate-1"');

  ({ window } = await relaunch());
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Beta");
  await expect(readout(window)).toContainText('"id":"gate-1"');
  await expect(readout(window)).not.toContainText('"agent-1"');

  await window.getByTestId(controlTestIds.back).click();
  const betaId = (
    await byPrefix(window, "blueprint-card-", "Beta").getAttribute("data-testid")
  )?.slice("blueprint-card-".length);
  if (betaId === undefined) throw new Error("no Beta card");
  await window.getByTestId(pageTestIds.blueprintRename(betaId)).click();
  const input = window.getByTestId(pageTestIds.blueprintNameInput(betaId));
  await input.fill("Beta report");
  await input.press("Enter");
  await expect(byPrefix(window, "blueprint-open-", "Beta report")).toBeVisible();
  await expect(byPrefix(window, "blueprint-card-", "Alpha")).toContainText("1 version");
  if (launched !== undefined) await shot(launched, testInfo, "blueprints");

  await byPrefix(window, "blueprint-open-", "Beta report").click();
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Beta report");
  await window.getByTestId(controlTestIds.back).click();
  await byPrefix(window, "blueprint-open-", "Alpha").click();
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Alpha");
  await expect(readout(window)).toContainText('"id":"agent-1"');

  await closeApp();
  expect(
    dbRows<{ name: string; versions: number }>(
      `SELECT name, (SELECT count(*) FROM flow_versions WHERE flow_id = flows.id) AS versions
         FROM flows ORDER BY name`,
    ),
  ).toEqual([
    { name: "Alpha", versions: 1 },
    { name: "Beta report", versions: 1 },
  ]);
});

const confirmBuild = async (window: Page, name: string) => {
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeVisible();
  await window.getByTestId(buildDialogTestIds.name).fill(name);
  await window.getByTestId(buildDialogTestIds.confirm).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();
  await waitForBuilt(window, home, name);
};

test("Build a saved version and read its files; a run of it still shows the built steps after the blueprint changes", async () => {
  const testInfo = test.info();
  const planner = seedBlueprint(home, "Planner", planAndBuild(), repo.path);
  seedBlueprint(home, "Agents", twoAgents(), repo.path);
  const target = await launch();
  const { window } = target;
  await expect(window.getByTestId(controlTestIds.title)).toHaveValue("Agents");

  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId(pageTestIds.blueprintBuild(planner.flowId)).click();
  await confirmBuild(window, "plan-it");
  await expect(window.getByTestId(pageTestIds.title)).toHaveText("plan-it");
  await expect(window.getByTestId(pageTestIds.buildFile("manifest.json"))).toBeVisible();
  for (const folder of ["sessions", "sessions/main", "sessions/main/plugin"]) {
    await window.getByTestId(pageTestIds.buildFolder(folder)).click();
  }
  const agents = window.getByTestId(pageTestIds.buildFolder("sessions/main/plugin/agents"));
  const skills = window.getByTestId(pageTestIds.buildFolder("sessions/main/plugin/skills"));
  await expect(agents).toHaveText("Agents");
  await expect(agents).toHaveAttribute("aria-expanded", "false");
  await expect(skills).toHaveText("Skills");
  await expect(skills).toHaveAttribute("aria-expanded", "false");
  await expect(
    window.getByTestId(pageTestIds.buildFile("sessions/main/plugin/agents/p1.md")),
  ).toHaveCount(0);
  await expect(window.locator('[data-testid^="build-file-"][aria-expanded]')).toHaveCount(0);
  const branch = buildIdentityOf(home, builtIdNamed(home, "plan-it") ?? "")?.containers[0]?.branch;
  expect(branch).toMatch(/^flowdeck\/plan-it/);
  const project = window.getByTestId(pageTestIds.buildProject);
  await expect(project).toContainText(basename(repo.path));
  await expect(project).toContainText(branch ?? "");
  await expect(project).toContainText(/\bclean\b/);
  await skills.click();
  await expect(skills).toHaveAttribute("aria-expanded", "true");
  await expect(
    window.getByTestId(pageTestIds.buildFolder("sessions/main/plugin/skills/run")),
  ).toBeVisible();
  await agents.click();
  await expect(agents).toHaveAttribute("aria-expanded", "true");
  await window.getByTestId(pageTestIds.buildFile("sessions/main/plugin/agents/p1.md")).click();
  await expect(window.getByTestId(pageTestIds.buildFileContent)).toContainText(
    "Implement the plan.",
  );
  await expect(
    window.getByTestId(pageTestIds.buildFile("sessions/main/plugin/agents/p1.md")),
  ).toHaveAttribute("aria-current", "true");
  await expect(window.locator('[data-testid^="build-file-"][aria-current]')).toHaveCount(1);
  await shot(target, testInfo, "build-files");
  const collapsed = window.locator('[data-testid^="build-folder-"][aria-expanded="false"]');
  while ((await collapsed.count()) > 0) await collapsed.first().click();
  for (const row of await window.locator('[data-testid^="build-file-"]').all()) {
    if ((await row.getAttribute("data-testid")) === pageTestIds.buildFileContent) continue;
    await row.click();
    await expect(window.getByTestId(pageTestIds.buildFileContent)).not.toContainText(secret);
  }
  await expect(window.locator("body")).not.toContainText(secret);

  await window.getByTestId(pageTestIds.buildBack).click();
  await window.getByTestId("menu-blueprints").click();
  await byPrefix(window, "blueprint-open-", "Agents").click();
  await window.getByTestId(controlTestIds.build).click();
  await confirmBuild(window, "run-agents");
  await expect(window.getByTestId(pageTestIds.title)).toHaveText("run-agents");
  const agentsBuild = buildIdNamed(home, "run-agents");

  await window.getByTestId(pageTestIds.buildBack).click();
  await expect(byPrefix(window, "build-card-")).toHaveCount(2);
  const agentsCard = window.getByTestId(pageTestIds.buildCard(agentsBuild));
  await expect(agentsCard).toContainText("run-agents");
  await shot(target, testInfo, "builds");
  const [first, second] = agentStepsOf(home, agentsBuild);
  if (first === undefined || second === undefined) throw new Error("run-agents has no two steps");
  const runId = writeRunFolder(home, agentsBuild, "FD-1", {
    state: { status: "done" },
    events: [
      agentOutcome(first, "2026-12-03T10:00:01Z"),
      agentOutcome(second, "2026-12-03T10:00:02Z"),
    ],
  });

  await window.getByTestId("menu-runs").click();
  await expect(window.getByTestId(pageTestIds.runResult(runId))).toHaveAttribute(
    "data-status",
    "done",
    { timeout: 20_000 },
  );
  await expect(window.getByTestId(pageTestIds.runCard(runId))).toContainText("run-agents");
  await shot(target, testInfo, "runs");

  await window.getByTestId("menu-blueprints").click();
  await byPrefix(window, "blueprint-open-", "Agents").click();
  await window.getByTestId("node-s2").click();
  await window.getByTestId(controlTestIds.delete).click();
  await saveNow(window);
  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId("menu-runs").click();

  await window.getByTestId(pageTestIds.runOpen(runId)).click();
  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveAttribute(
    "data-status",
    "done",
  );
  for (const step of [first, second]) {
    await expect(window.getByTestId(pageTestIds.runStep(step))).toHaveAttribute(
      "data-state",
      "done",
    );
  }
  await expect(window.getByTestId(controlTestIds.save)).toHaveCount(0);
});

test("Doctor lists the installed connector with its settings, no secret, and no Needed by", async () => {
  const testInfo = test.info();
  seedBlueprint(home, "Notifier", onMainFlow([agent("p1")], []), repo.path);
  const target = await launch();
  const { window } = target;

  await window.getByTestId(controlTestIds.back).click();
  await window.getByTestId("menu-doctor").click();

  const slack = window.getByTestId(pageTestIds.doctorInstalled("slack"));
  await expect(slack).toHaveAttribute("data-status", "ok");
  await expect(slack).toContainText("Installed");
  await expect(slack).toContainText("SLACK_TOKEN: set");
  await expect(window.locator('[data-testid^="doctor-installed-"]')).toHaveCount(1);
  await expect(window.getByRole("heading", { name: "Installed on this Mac" })).toBeVisible();
  await expect(window.locator("body")).not.toContainText("Needed by");
  await expect(window.locator('[data-testid^="doctor-needed-"]')).toHaveCount(0);
  await expect(window.locator("body")).not.toContainText(secret);
  await shot(target, testInfo, "doctor");
});

test("Escape in the blueprint's name field keeps its old name", async () => {
  seedBlueprint(home, "Alpha", flow([agent("p1")], []), repo.path);
  const { window } = await launch();
  const title = window.getByTestId(controlTestIds.title);
  await expect(title).toHaveValue("Alpha");

  await title.fill("Zeta");
  await title.press("Escape");

  await expect(title).toHaveValue("Alpha");
  await window.getByTestId(controlTestIds.back).click();
  await expect(byPrefix(window, "blueprint-open-")).toHaveText(["Alpha"]);
  await closeApp();
  expect(dbRows<{ name: string }>("SELECT name FROM flows")).toEqual([{ name: "Alpha" }]);
});
