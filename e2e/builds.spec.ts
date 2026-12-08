import { expect, test, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  buildDialogTestIds,
  containerTestIds,
  controlTestIds,
  pageTestIds,
} from "../src/app/renderer/test-ids.js";
import { modelChoices } from "../src/core/flow/choices.js";
import { runCommandLine } from "../src/core/run/run-command.js";
import type { Flow, FlowContainer } from "../src/core/flow/schema.js";
import type { Variable } from "../src/core/flow/variables.js";
import {
  agent,
  agentInstructions,
  gate,
  onWorkspaceMainFlow,
  thenWire,
  withSession,
} from "../test/fixtures/flow-builders.js";
import { seedBlueprint } from "../test/fixtures/seed-flow.js";
import { createTmpRepo, type TmpRepo } from "../test/fixtures/tmp-repo.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import { buildIdentityOf, builtIdsNamed, waitForBuilt } from "./build-run.js";
import { endSessionsOfHome } from "./own-sessions.js";
import { pendingBuildsOnDisk } from "./build-progress-disk.js";

const run = promisify(execFile);

let home: string;
let repo: TmpRepo;
let launched: LaunchedApp | undefined;

const blueprint = (): Flow => {
  const built = onWorkspaceMainFlow(
    [
      agent("p1", { settings: { instructions: `Work on {{ticket}}. ${agentInstructions}` } }),
      gate("g1", { settings: { instruction: "Check the plan" } }),
      agent("s2"),
    ],
    [thenWire("p1", "g1"), thenWire("g1", "s2")],
  );
  return withSession(
    {
      ...built,
      nodes: built.nodes.map((node, index) => ({ ...node, position: { x: index * 240, y: 0 } })),
    },
    { repo: "", branch: "" },
  );
};

const launch = async () => {
  launched = await launchWithFakeClaude({
    home,
    logPath: test.info().outputPath("app.log"),
    env: {
      FLOWDECK_CLAUDE_CONFIG: join(home, "claude.json"),
    },
  });
  await expect(launched.window.getByTestId(controlTestIds.build)).toBeVisible();
  return launched.window;
};

const rows = <T>(sql: string, ...params: unknown[]): T[] => {
  const db = new Database(join(home, "flowdeck.db"), { readonly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
};

const openBuildDialog = async (window: Page, flowId: string) => {
  await window.getByTestId(controlTestIds.back).or(window.getByTestId("menu-blueprints")).click();
  await window.getByTestId(pageTestIds.blueprintBuild(flowId)).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeVisible();
};

const build = async (window: Page, flowId: string, name: string) => {
  await openBuildDialog(window, flowId);
  await window.getByTestId(buildDialogTestIds.name).fill(name);
  await window.getByTestId(buildDialogTestIds.confirm).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();
  return waitForBuilt(window, home, name);
};

const toMenu = async (window: Page) => {
  const runBack = window.getByTestId(pageTestIds.runBack);
  await expect(window.getByTestId("menu-builds").or(runBack)).toBeVisible();
  if (await runBack.isVisible()) await runBack.click();
};

const toBuilds = async (window: Page) => {
  await toMenu(window);
  await window.getByTestId("menu-builds").click();
  await expect(window.getByTestId(pageTestIds.title)).toHaveText("Builds");
};

test.beforeEach(async () => {
  launched = undefined;
  home = await realpath(await mkdtemp(join(tmpdir(), "fd-builds-")));
  repo = await createTmpRepo({ commit: true });
  await writeFile(join(home, "claude.json"), JSON.stringify({ mcpServers: {} }));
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

test("The canvas offers Build and no Run, a build's card offers no Run, and a build's page offers Run", async () => {
  const { flowId } = seedBlueprint(home, "Fixer", blueprint(), repo.path);
  const window = await launch();

  const titleActions = window.locator(".fd-title-actions");
  await expect(titleActions.getByTestId(controlTestIds.build)).toBeVisible();
  await expect(titleActions.getByRole("button", { name: /run/i })).toHaveCount(0);
  await window.getByTestId(controlTestIds.build).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeVisible();
  await window.getByTestId(buildDialogTestIds.cancel).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();

  const buildId = await build(window, flowId, "fix-a");
  await expect(window.getByTestId(pageTestIds.buildRuns)).toBeVisible();
  await expect(window.getByTestId(pageTestIds.buildRunButton)).toBeVisible();
  await toBuilds(window);
  const card = window.getByTestId(pageTestIds.buildCard(buildId));
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: /^run$/i })).toHaveCount(0);
});

test("A finished build's page opens the Run dialog after a relaunch", async () => {
  const variables: Variable[] = [
    { name: "ticket", type: "text", options: [], mode: "mandatory" },
    { name: "desc", type: "text", options: [], mode: "mandatory" },
  ];
  const seeded = blueprint();
  const { flowId } = seedBlueprint(
    home,
    "Fixer",
    { ...seeded, settings: { ...seeded.settings, variables } },
    repo.path,
  );
  const first = await launch();
  const buildId = await build(first, flowId, "fix-a");
  const previous = launched;
  launched = undefined;
  await previous?.close();
  const window = await launch();

  await window.getByTestId(controlTestIds.back).or(window.getByTestId("menu-builds")).click();
  await toBuilds(window);
  await window.getByTestId(pageTestIds.buildOpen(buildId)).click();
  await window.getByTestId(pageTestIds.buildRunButton).click();
  await window.getByTestId(pageTestIds.runDialogBrief).fill("FD-12");
  await window.getByTestId(pageTestIds.runDialogBrief).press("Enter");
  await window.getByTestId(pageTestIds.runDialogVariable("desc")).fill("Fix login crash");
  await window.getByTestId(pageTestIds.runDialogVariable("desc")).press("Enter");

  await expect(window.getByTestId(pageTestIds.runDialogCommand)).toHaveText(
    runCommandLine("FD-12", variables, { desc: "Fix login crash" }),
  );
});

test("Build asks for a name, repo and base and no values, and refuses a name already taken", async () => {
  const { flowId } = seedBlueprint(home, "Fixer", blueprint(), repo.path);
  const window = await launch();

  await openBuildDialog(window, flowId);
  await expect(window.getByTestId(buildDialogTestIds.name)).toHaveValue("");
  await expect(window.getByTestId(buildDialogTestIds.repo)).toHaveValue(repo.path);
  await expect(window.getByTestId(buildDialogTestIds.base)).toHaveValue("main");
  const confirm = window.getByTestId(buildDialogTestIds.confirm);
  await expect(confirm).toBeDisabled();
  await window.getByTestId(buildDialogTestIds.name).fill("fix-a");
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();
  const built = { id: await waitForBuilt(window, home, "fix-a") };
  await toBuilds(window);
  await expect(window.getByTestId(pageTestIds.buildCard(built.id))).toContainText("fix-a");

  await openBuildDialog(window, flowId);
  await window.getByTestId(buildDialogTestIds.name).fill("fix-a");
  await window.getByTestId(buildDialogTestIds.confirm).click();

  await expect(window.getByTestId(buildDialogTestIds.error)).toContainText(
    "A build named fix-a already exists.",
  );
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeVisible();
  expect(builtIdsNamed(home, "fix-a")).toHaveLength(1);
});

const stubFolderPicker = async (picked: string) => {
  await launched?.app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = (async () => ({
      canceled: false,
      filePaths: [path],
    })) as unknown as typeof dialog.showOpenDialog;
  }, picked);
};

test("The Build dialog picks repo, branch and build model with the settings' fields, and leaves the blueprint unchanged", async () => {
  await run("git", ["-C", repo.path, "branch", "dev"]);
  const other = await createTmpRepo({ commit: true });
  try {
    const { flowId } = seedBlueprint(home, "Fixer", blueprint());
    const window = await launch();
    await openBuildDialog(window, flowId);
    const repoField = window.getByTestId(buildDialogTestIds.repo);
    const basePick = window.getByTestId(buildDialogTestIds.base);
    const modelPick = window.getByTestId(controlTestIds.buildModel);

    await expect(repoField).toHaveValue("");
    await expect(window.getByTestId(buildDialogTestIds.repoBrowse)).toHaveAccessibleName(
      "Browse for a folder",
    );
    await expect(basePick).toBeDisabled();
    await expect(basePick.locator("option")).toHaveText(["Choose a repository first"]);
    expect(await modelPick.evaluate((element) => element.tagName)).toBe("SELECT");
    await expect(modelPick.locator("option")).toHaveText(modelChoices.map(({ label }) => label));
    await expect(modelPick).toHaveValue("sonnet");

    await stubFolderPicker(other.path);
    await window.getByTestId(buildDialogTestIds.repoBrowse).click();
    await expect(repoField).toHaveValue(other.path);
    await expect(basePick).toBeEnabled();
    await expect(basePick.locator("option")).toHaveText(["main"]);
    await expect(basePick).toHaveValue("main");

    await repoField.fill(repo.path);
    await repoField.press("Enter");
    await expect(basePick.locator("option")).toHaveText(["dev", "main"]);
    await expect(basePick).toHaveValue("main");
    await basePick.selectOption("dev");
    await modelPick.selectOption("haiku");
    await window.getByTestId(buildDialogTestIds.name).fill("fix-dialog");
    await window.getByTestId(buildDialogTestIds.confirm).click();
    await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();
    const dialogBuild = await waitForBuilt(window, home, "fix-dialog");

    expect(
      buildIdentityOf(home, dialogBuild)?.containers.map(({ repo, base }) => ({ repo, base })),
    ).toEqual([{ repo: repo.path, base: "dev" }]);
    const pending = pendingBuildsOnDisk(home).find(({ name }) => name === "fix-dialog");
    expect(pending?.origin).toMatchObject({
      request: { repo: repo.path, base: "dev", buildModel: "haiku" },
    });
    const sessions = rows<{ containers: string }>(
      "SELECT containers FROM flow_versions WHERE flow_id = ?",
      flowId,
    ).flatMap(({ containers }) =>
      (JSON.parse(containers) as FlowContainer[]).filter(({ kind }) => kind === "session"),
    );
    expect(sessions.length).toBeGreaterThan(0);
    for (const session of sessions) {
      expect(session).toMatchObject({ repo: "", branch: "" });
    }

    await toMenu(window);
    await window.getByTestId("menu-blueprints").click();
    await window.getByTestId(pageTestIds.blueprintOpen(flowId)).click();
    await window
      .getByTestId(containerTestIds.frame("session-1"))
      .click({ position: { x: 6, y: 6 } });
    await expect(window.getByTestId(containerTestIds.field("session-1", "repo"))).toHaveValue("");
    await expect(window.getByTestId(containerTestIds.field("session-1", "branch"))).toBeDisabled();
  } finally {
    await other.cleanup();
  }
});

test("The Build dialog recommends a new branch that follows the build name until edited, and lists existing branches with the checked-out one disabled", async () => {
  await run("git", ["-C", repo.path, "branch", "flowdeck/fix-a"]);
  await run("git", ["-C", repo.path, "branch", "feat-y"]);
  const longBranch = "feature/some-long-branch-name-that-is-wider-than-the-dialog-and-keeps-going";
  await run("git", ["-C", repo.path, "branch", longBranch]);
  const longPath = join(
    home,
    "worktrees",
    "a-checkout-folder-whose-path-is-far-wider-than-the-dialog",
  );
  await run("git", ["-C", repo.path, "worktree", "add", "-b", "flowdeck/mt-custom", longPath]);
  const { flowId } = seedBlueprint(home, "Fixer", blueprint(), repo.path);
  const window = await launch();
  await openBuildDialog(window, flowId);
  const name = window.getByTestId(buildDialogTestIds.name);
  const branchName = window.getByTestId(buildDialogTestIds.branchName);

  await expect(window.getByTestId(buildDialogTestIds.branchNew)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await name.fill("fix-a");
  await expect(branchName).toHaveValue("flowdeck/fix-a-2");
  await name.fill("fix-b");
  await expect(branchName).toHaveValue("flowdeck/fix-b");
  await branchName.fill("mine/fix");
  await name.fill("fix-c");
  await expect(branchName).toHaveValue("mine/fix");

  await window.getByTestId(buildDialogTestIds.branchExisting).click();
  await expect(branchName).toBeHidden();
  const featY = window.getByTestId(buildDialogTestIds.existingBranch("feat-y"));
  const main = window.getByTestId(buildDialogTestIds.existingBranch("main"));
  await expect(featY).toBeEnabled();
  await expect(
    window.getByTestId(buildDialogTestIds.existingBranch("flowdeck/fix-a")),
  ).toBeEnabled();
  await expect(main).toBeDisabled();
  await expect(main).toContainText(`Checked out in ${repo.path}`);

  const custom = window.getByTestId(buildDialogTestIds.existingBranch("flowdeck/mt-custom"));
  await expect(custom).toContainText(`Checked out in ${longPath}`);
  await expect(window.getByTestId(buildDialogTestIds.existingBranch(longBranch))).toBeEnabled();
  const list = window.getByRole("group", { name: "Existing branch" });
  expect(await list.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  const branchLabel = custom.getByText("flowdeck/mt-custom", { exact: true });
  const branchLines = await branchLabel.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getClientRects().length;
  });
  expect(branchLines).toBe(1);
});

test("A build on an existing branch shows that branch and no base on its page, and keeps the branch as not created", async () => {
  await run("git", ["-C", repo.path, "branch", "feat-y"]);
  const { flowId } = seedBlueprint(home, "Fixer", blueprint(), repo.path);
  const window = await launch();
  await openBuildDialog(window, flowId);
  await window.getByTestId(buildDialogTestIds.name).fill("fix-existing");
  const existing = window.getByTestId(buildDialogTestIds.branchExisting);
  await expect(existing).toHaveAttribute("aria-pressed", "false");
  await existing.click();
  await expect(existing).toHaveAttribute("aria-pressed", "true");
  await window.getByTestId(buildDialogTestIds.existingBranch("feat-y")).click();
  await window.getByTestId(buildDialogTestIds.confirm).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();

  const facts = window.locator(".fd-facts");
  const fact = (label: string) =>
    facts
      .locator("div")
      .filter({ has: window.getByRole("term").getByText(label, { exact: true }) });
  await expect(fact("Branch").getByRole("definition")).toHaveText("feat-y", { timeout: 20_000 });
  await expect(fact("Base")).toHaveCount(0);

  const existingBuild = await waitForBuilt(window, home, "fix-existing");
  expect(
    buildIdentityOf(home, existingBuild)?.containers.map(({ branch, branchCreated }) => ({
      branch,
      branchCreated,
    })),
  ).toEqual([{ branch: "feat-y", branchCreated: false }]);
});
