import { expect, test, type Page } from "@playwright/test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlTestIds, pageTestIds } from "../src/app/renderer/test-ids.js";
import { workspaceDir } from "../src/core/compiler/build.js";
import { resumeCommand, runFolder, stopFilePath } from "../src/core/run/run-folder.js";
import { agent, onWorkspaceMainFlow, thenWire } from "../test/fixtures/flow-builders.js";
import { seedBlueprint } from "../test/fixtures/seed-flow.js";
import { createTmpRepo, type TmpRepo } from "../test/fixtures/tmp-repo.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import { agentOutcome, agentStepsOf, buildOnCanvas, writeRunFolder } from "./build-run.js";
import { endSessionsOfHome } from "./own-sessions.js";

const watchMs = 20_000;
const sessionId = "a3c1f0de-5b8e-4c2a-9f6d-7e1b2c3d4e5f";

let home: string;
let repo: TmpRepo;
let launched: LaunchedApp | undefined;

const twoAgents = () => {
  const built = onWorkspaceMainFlow([agent("p1"), agent("p2")], [thenWire("p1", "p2")]);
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

const built = async (window: Page) => {
  const buildId = await buildOnCanvas(window, home, "watch");
  const [first, second] = agentStepsOf(home, buildId);
  if (first === undefined || second === undefined) throw new Error("the build has no two steps");
  return { buildId, first, second };
};

const openRun = async (window: Page, runId: string) => {
  await window.getByTestId("menu-runs").click();
  await window.getByTestId(pageTestIds.runOpen(runId)).click();
};

const stateOf = (buildId: string, name: string) =>
  JSON.parse(
    readFileSync(join(runFolder(workspaceDir(home, buildId), name), "state.json"), "utf8"),
  ) as { status: string };

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-rv-"));
  repo = await createTmpRepo({ commit: true });
  seedBlueprint(home, "Watch", twoAgents(), repo.path);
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

test("Runs lists the runs a workspace holds, and a run's page shows its steps, brief, status and resume command", async () => {
  const window = await launch();
  const { buildId, first, second } = await built(window);
  const done = writeRunFolder(home, buildId, "FD-1", { state: { status: "done" } });
  const going = writeRunFolder(home, buildId, "FD-2", {
    state: { brief: "FD-2 Fix the logout", sessionId, frontier: [second], step: first },
    events: [agentOutcome(first, "2026-12-03T10:00:01Z")],
  });

  await window.getByTestId("menu-runs").click();
  await expect(window.getByTestId(pageTestIds.runResult(done))).toHaveAttribute(
    "data-status",
    "done",
    { timeout: watchMs },
  );
  await expect(window.getByTestId(pageTestIds.runResult(going))).toHaveAttribute(
    "data-status",
    "running",
  );
  await expect(window.getByTestId(pageTestIds.runCard(going))).toContainText("watch");

  await window.getByTestId(pageTestIds.runOpen(going)).click();

  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveAttribute(
    "data-status",
    "running",
  );
  await expect(window.getByTestId(pageTestIds.runBrief)).toHaveText("FD-2 Fix the logout");
  await expect(window.getByTestId(pageTestIds.runStep(first))).toHaveAttribute(
    "data-state",
    "done",
  );
  await expect(window.getByTestId(pageTestIds.runStep(second))).toHaveAttribute(
    "data-state",
    "next",
  );
  await expect(window.getByTestId(pageTestIds.runResumeCommand)).toHaveText(
    resumeCommand(workspaceDir(home, buildId), sessionId),
  );
  await expect(window.getByTestId(pageTestIds.runResumeCopy)).toBeVisible();
  await expect(window.getByTestId(pageTestIds.runEvents)).toContainText("PostToolUse");
  for (const gone of [pageTestIds.runStory, pageTestIds.runResume, "run-again"]) {
    await expect(window.getByTestId(gone)).toHaveCount(0);
  }
  await expect(window.getByTestId(pageTestIds.runSessions)).toHaveCount(0);
  await expect(window.getByText("Sessions", { exact: true })).toHaveCount(0);
});

test("A run's page lists each container session with its state", async () => {
  const window = await launch();
  const { buildId } = await built(window);
  const runId = writeRunFolder(home, buildId, "FD-7", {
    state: { status: "running", sessionId },
    sessionStates: "fd-b1-web running\nfd-b1-ios not-started\n",
  });

  await openRun(window, runId);

  await expect(window.getByTestId(pageTestIds.runSessions)).toBeVisible({ timeout: watchMs });
  await expect(window.getByText("Sessions", { exact: true })).toBeVisible();
  for (const [name, state] of [
    ["fd-b1-web", "running"],
    ["fd-b1-ios", "not-started"],
  ] as const) {
    const row = window.getByTestId(pageTestIds.runSession(name));
    await expect(row, name).toHaveAttribute("data-state", state);
    await expect(row, name).toContainText(name);
    await expect(row, name).toContainText(state);
  }
});

test("A run with no session yet says not started instead of a resume command", async () => {
  const window = await launch();
  const { buildId } = await built(window);
  const runId = writeRunFolder(home, buildId, "FD-3", { state: { status: "stopped" } });

  await openRun(window, runId);

  await expect(window.getByTestId(pageTestIds.runResumeCommand)).toHaveText("not started", {
    timeout: watchMs,
  });
  await expect(window.getByTestId(pageTestIds.runResumeCopy)).toHaveCount(0);
  await expect(window.getByTestId(pageTestIds.runStop)).toHaveCount(0);
});

test("An open run's page follows its folder: a step the terminal finishes turns done with its event, and the Runs list follows a new run", async () => {
  const window = await launch();
  const { buildId, first, second } = await built(window);
  const runId = writeRunFolder(home, buildId, "FD-4", {
    state: { sessionId, frontier: [first] },
  });
  await openRun(window, runId);
  await expect(window.getByTestId(pageTestIds.runStep(first))).toHaveAttribute(
    "data-state",
    "next",
    {
      timeout: watchMs,
    },
  );

  appendFileSync(
    join(runFolder(workspaceDir(home, buildId), "FD-4"), "events.jsonl"),
    `${JSON.stringify(agentOutcome(first, "2026-12-03T10:00:02Z"))}\n`,
  );

  await expect(window.getByTestId(pageTestIds.runStep(first))).toHaveAttribute(
    "data-state",
    "done",
    {
      timeout: watchMs,
    },
  );
  await expect(window.getByTestId(pageTestIds.runStep(second))).toHaveAttribute(
    "data-state",
    "waiting",
  );
  await expect(window.getByTestId(pageTestIds.runEvents)).toContainText("PostToolUse");

  await window.getByTestId(pageTestIds.runBack).click();
  const later = writeRunFolder(home, buildId, "FD-5", { state: { status: "done" } });
  await expect(window.getByTestId(pageTestIds.runCard(later))).toBeVisible({ timeout: watchMs });
});

test("Stop on a running run writes the stop file and marks it stopped, and the page shows stopped", async () => {
  const window = await launch();
  const { buildId, first } = await built(window);
  const runId = writeRunFolder(home, buildId, "FD-6", {
    state: { sessionId, frontier: [first] },
  });
  await openRun(window, runId);

  await window.getByTestId(pageTestIds.runStop).click({ timeout: watchMs });

  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveAttribute(
    "data-status",
    "stopped",
    { timeout: watchMs },
  );
  expect(existsSync(stopFilePath(workspaceDir(home, buildId), "FD-6"))).toBe(true);
  expect(stateOf(buildId, "FD-6").status).toBe("stopped");
  await expect(window.getByTestId(pageTestIds.runStop)).toHaveCount(0);
});

test("The Runs menu dot and the status bar follow a terminal run with no runs page open, and the status bar opens the run started last", async () => {
  const window = await launch();
  const { buildId } = await built(window);
  await window.getByTestId("menu-blueprints").click();
  const status = window.getByTestId("run-status");
  await expect(status).toHaveText("Idle");
  await expect(window.getByTestId(controlTestIds.menuRunsLive)).toHaveCount(0);

  writeRunFolder(home, buildId, "FD-5", { state: { status: "running" } });

  await expect(window.getByTestId(controlTestIds.menuRunsLive)).toHaveAttribute(
    "title",
    "A run is running",
    { timeout: watchMs },
  );
  await expect(status).toHaveText("Running · watch · FD-5");

  writeRunFolder(home, buildId, "FD-6", {
    state: { status: "running", brief: "FD-6 Ship the fix" },
  });

  await expect(window.getByTestId(controlTestIds.menuRunsLive)).toHaveAttribute(
    "title",
    "2 runs are running",
    { timeout: watchMs },
  );
  await expect(status).toHaveText("Running · watch · FD-6");
  await expect(status).toHaveAttribute("title", "Open the live run");

  await status.click();

  await expect(window.getByTestId(pageTestIds.runBrief)).toHaveText("FD-6 Ship the fix");
  await expect(window.getByTestId(pageTestIds.runPageStatus)).toHaveAttribute(
    "data-status",
    "running",
  );
});
