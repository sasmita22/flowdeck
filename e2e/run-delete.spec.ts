import { expect, test } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlTestIds, pageTestIds } from "../src/app/renderer/test-ids.js";
import { workspaceDir } from "../src/core/compiler/build.js";
import { activeRunPath, runFolder } from "../src/core/run/run-folder.js";
import { agent, onWorkspaceMainFlow } from "../test/fixtures/flow-builders.js";
import { seedBlueprint } from "../test/fixtures/seed-flow.js";
import { createTmpRepo, type TmpRepo } from "../test/fixtures/tmp-repo.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import { buildOnCanvas, writeRunFolder } from "./build-run.js";
import { endSessionsOfHome } from "./own-sessions.js";

const watchMs = 20_000;

let home: string;
let repo: TmpRepo;
let launched: LaunchedApp | undefined;

const oneAgent = () => {
  const built = onWorkspaceMainFlow([agent("p1")], []);
  return {
    ...built,
    nodes: built.nodes.map((node, index) => ({ ...node, position: { x: index * 240, y: 0 } })),
  };
};

const launch = async () => {
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  await expect(launched.window.getByTestId(controlTestIds.build)).toBeVisible();
  return launched.window;
};

const folderOf = (buildId: string, name: string) => runFolder(workspaceDir(home, buildId), name);

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-rd-"));
  repo = await createTmpRepo({ commit: true });
  seedBlueprint(home, "Alpha", oneAgent(), repo.path);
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

test("A Runs row has a ⋯ and no Delete button; deleting a done run from Runs removes its folder, there and from its build's runs", async () => {
  const window = await launch();
  const buildId = await buildOnCanvas(window, home, "alpha");
  const first = writeRunFolder(home, buildId, "FD-1", { state: { status: "done" } });
  const second = writeRunFolder(home, buildId, "FD-2", { state: { status: "done" } });
  const third = writeRunFolder(home, buildId, "FD-3", { state: { status: "stopped" } });

  await window.getByTestId("menu-runs").click();
  const trigger = window.getByTestId(pageTestIds.runMenu(second));
  const del = window.getByTestId(pageTestIds.runDelete(second));
  await expect(window.getByTestId(pageTestIds.runCard(second))).toContainText("FD-2 alpha", {
    timeout: watchMs,
  });
  await expect(trigger).toBeVisible();
  await expect(del).toHaveCount(0);

  await trigger.click();
  await expect(del).toBeVisible();
  await window.keyboard.press("Escape");
  await expect(del).toHaveCount(0);

  await trigger.click();
  await del.click();
  await window.getByTestId(pageTestIds.deletePromptConfirm).click();

  await expect(window.getByTestId(pageTestIds.runCard(second))).toHaveCount(0, {
    timeout: watchMs,
  });
  await expect(window.getByTestId(pageTestIds.runCard(first))).toBeVisible();
  await expect(window.getByTestId(pageTestIds.runCard(third))).toBeVisible();
  expect(existsSync(folderOf(buildId, "FD-2"))).toBe(false);
  expect(existsSync(folderOf(buildId, "FD-1"))).toBe(true);

  await window.getByTestId("menu-builds").click();
  await window.getByTestId(pageTestIds.buildOpen(buildId)).click();
  const buildRuns = window.getByTestId(pageTestIds.buildRuns);
  await expect(buildRuns.getByTestId(pageTestIds.runCard(first))).toBeVisible({ timeout: watchMs });
  await expect(buildRuns.getByTestId(pageTestIds.runCard(third))).toBeVisible();
  await expect(buildRuns.getByTestId(pageTestIds.runCard(second))).toHaveCount(0);
});

test("Deleting a running run from its page is refused, naming the run, and removes nothing", async () => {
  const window = await launch();
  const buildId = await buildOnCanvas(window, home, "busy");
  const runId = writeRunFolder(home, buildId, "FD-7", { state: { status: "running" } });

  await window.getByTestId("menu-runs").click();
  await window.getByTestId(pageTestIds.runOpen(runId)).click({ timeout: watchMs });
  await window.getByTestId(pageTestIds.runPageMenu).click();
  await window.getByTestId(pageTestIds.runPageDelete).click();
  await window.getByTestId(pageTestIds.deletePromptConfirm).click();

  await expect(window.getByTestId("run-error")).toContainText(
    "Run FD-7 is in progress; stop it before deleting",
    { timeout: watchMs },
  );
  expect(existsSync(join(folderOf(buildId, "FD-7"), "state.json"))).toBe(true);
  expect(readFileSync(activeRunPath(workspaceDir(home, buildId)), "utf8")).toBe("FD-7");
});

test("Deleting a stopped run from its page lands on Runs without it and clears the active file that named it", async () => {
  const window = await launch();
  const buildId = await buildOnCanvas(window, home, "calm");
  const runId = writeRunFolder(home, buildId, "FD-8", { state: { status: "running" } });
  writeRunFolder(home, buildId, "FD-8", { state: { status: "stopped" } });

  await window.getByTestId("menu-runs").click();
  await window.getByTestId(pageTestIds.runOpen(runId)).click({ timeout: watchMs });
  await window.getByTestId(pageTestIds.runPageMenu).click();
  await window.getByTestId(pageTestIds.runPageDelete).click();
  await window.getByTestId(pageTestIds.deletePromptConfirm).click();

  await expect(window.getByTestId(pageTestIds.title)).toHaveText("Runs", { timeout: watchMs });
  await expect(window.getByTestId(pageTestIds.runCard(runId))).toHaveCount(0, { timeout: watchMs });
  expect(existsSync(folderOf(buildId, "FD-8"))).toBe(false);
  expect(existsSync(activeRunPath(workspaceDir(home, buildId)))).toBe(false);
});
