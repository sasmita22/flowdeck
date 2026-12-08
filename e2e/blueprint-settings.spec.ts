import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  blueprintVariableTestIds,
  controlTestIds,
  libraryTestIds,
  pageTestIds,
} from "../src/app/renderer/test-ids.js";
import {
  agent,
  flow,
  flowSettings,
  output,
  thenWire,
  trigger,
} from "../test/fixtures/flow-builders.js";
import { seedBlueprint } from "../test/fixtures/seed-flow.js";
import { type LaunchedApp } from "../scripts/drive.js";
import { launchWithFakeClaude } from "./fake-claude.js";
import { endSessionsOfHome } from "./own-sessions.js";

let home: string;
let launched: LaunchedApp | undefined;

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-bs-"));
});

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    await endSessionsOfHome(home);
    await rm(home, { recursive: true, force: true });
  }
});

test("Blueprint settings show the build model, permission mode and variables, and no budget, allowed tools or connectors", async () => {
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  const { window } = launched;
  await window.getByTestId(controlTestIds.sessionSettings).click();
  const settings = window.getByTestId(controlTestIds.blueprintSettings);
  await expect(settings).toBeVisible();

  await expect(settings.getByTestId("settings-build-model")).toBeVisible();
  await expect(settings.getByRole("combobox", { name: "Build model", exact: true })).toBeVisible();
  await expect(settings.getByTestId("settings-permission-mode")).toBeVisible();
  await expect(
    settings.getByRole("combobox", { name: "Permission mode", exact: true }),
  ).toBeVisible();
  await expect(settings.getByTestId(blueprintVariableTestIds.add)).toBeVisible();

  for (const removed of ["budget", "allowed-tools", "connectors"]) {
    await expect(window.locator(`[data-testid$="-${removed}"]`)).toHaveCount(0);
  }
  for (const removed of [/budget/i, /allowed tools/i, /connector/i]) {
    await expect(settings.getByText(removed)).toHaveCount(0);
    await expect(settings.getByLabel(removed)).toHaveCount(0);
  }
});

const openSettings = async (window: Page) => {
  await window.getByTestId(controlTestIds.sessionSettings).click();
  const settings = window.getByTestId(controlTestIds.blueprintSettings);
  await expect(settings).toBeVisible();
  return settings;
};

const openLibrarySettings = async () => {
  const library = seedBlueprint(
    home,
    "Review",
    flow(
      [trigger("start"), { ...agent("review"), label: "Review" }, output("stop")],
      [thenWire("start", "review"), thenWire("review", "stop")],
      flowSettings,
      { containers: [] },
    ),
  );
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  const { window } = launched;
  await window.getByTestId(controlTestIds.back).or(window.getByTestId("menu-blueprints")).click();
  await window.getByTestId(pageTestIds.blueprintOpen(library.flowId)).click();
  await expect(window.getByTestId(controlTestIds.build)).toBeVisible();
  return openSettings(window);
};

const tabTo = async (window: Page, target: Locator) => {
  for (let step = 0; step < 20; step += 1) {
    if (await target.evaluate((element) => element === document.activeElement)) return;
    await window.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
};

const variableName = (index: number) => blueprintVariableTestIds.field(index, "name");

test("Add variable takes the click straight after typing a name, and keeps the name", async () => {
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  const settings = await openSettings(launched.window);
  const add = settings.getByTestId(blueprintVariableTestIds.add);

  await add.click();
  await settings.getByTestId(variableName(0)).fill("alpha");
  await add.click();

  await expect(settings.getByTestId(variableName(1))).toHaveCount(1);
  await expect(settings.getByTestId(variableName(0))).toHaveValue("alpha");
});

test("Remove takes the click straight after typing a variable's name", async () => {
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  const settings = await openSettings(launched.window);

  await settings.getByTestId(blueprintVariableTestIds.add).click();
  await settings.getByTestId(variableName(0)).fill("alpha");
  await settings.getByTestId(blueprintVariableTestIds.remove(0)).click();

  await expect(settings.getByTestId(variableName(0))).toHaveCount(0);
});

test("Add input takes the click straight after typing a name, and keeps the name", async () => {
  const settings = await openLibrarySettings();
  const add = settings.getByTestId(libraryTestIds.blueprintAddInput);

  await add.click();
  await settings.getByTestId(variableName(0)).fill("src");
  await add.click();

  await expect(settings.getByTestId(variableName(1))).toHaveCount(1);
  await expect(settings.getByTestId(variableName(0))).toHaveValue("src");
});

test("Add output takes the click straight after typing a name, and keeps the name", async () => {
  const settings = await openLibrarySettings();
  const add = settings.getByTestId(libraryTestIds.blueprintAddOutput);

  await add.click();
  await settings.getByTestId(libraryTestIds.blueprintOutputName(0)).fill("report");
  await add.click();

  await expect(settings.getByTestId(libraryTestIds.blueprintOutputName(1))).toHaveCount(1);
  await expect(settings.getByTestId(libraryTestIds.blueprintOutputName(0))).toHaveValue("report");
});

test("Add variable from the keyboard saves the typed name, then adds a row", async () => {
  launched = await launchWithFakeClaude({ home, logPath: test.info().outputPath("app.log") });
  const { window } = launched;
  const settings = await openSettings(window);
  const add = settings.getByTestId(blueprintVariableTestIds.add);

  await add.click();
  await settings.getByTestId(variableName(0)).fill("alpha");
  await tabTo(window, add);
  await window.keyboard.press("Enter");
  await expect(add).toBeFocused();
  await expect(settings.getByTestId(variableName(1))).toHaveCount(1);
  await expect(settings.getByTestId(variableName(0))).toHaveValue("alpha");

  await settings.getByTestId(variableName(1)).fill("beta");
  await tabTo(window, add);
  await window.keyboard.press(" ");
  await expect(add).toBeFocused();
  await expect(settings.getByTestId(variableName(2))).toHaveCount(1);
  await expect(settings.getByTestId(variableName(1))).toHaveValue("beta");
});
