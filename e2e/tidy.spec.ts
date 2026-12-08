import { expect, test, type Locator, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agent,
  bareFlow,
  branch,
  flow,
  flowSettings,
  fork,
  gate,
  output,
  thenWire,
  trigger,
  wire,
} from "../test/fixtures/flow-builders.js";
import { seedFlow } from "../test/fixtures/seed-flow.js";
import {
  launchOnCanvas,
  playwrightPage,
  type ColorScheme,
  type LaunchedApp,
} from "../scripts/drive.js";
import { CANVAS_MIN } from "../src/app/renderer/shell-store.js";
import { branchPortTestIds, controlTestIds } from "../src/app/renderer/test-ids.js";
import type { FlowContainer } from "../src/core/flow/schema.js";
import { endSessionsOfHome } from "./own-sessions.js";

let home: string;
let launched: LaunchedApp | undefined;

type Box = { x: number; y: number; width: number; height: number };

const boxOf = async (locator: Locator): Promise<Box> => {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element has no box");
  return box;
};

const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const at = <N extends object>(node: N, x: number, y: number, label: string) => ({
  ...node,
  position: { x, y },
  label,
});

const sizeTo = async (target: LaunchedApp, size: { width: number; height: number }) => {
  await target.app.evaluate(({ BrowserWindow }, next) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(next.width, next.height);
  }, size);
  await target.window.waitForFunction(
    (next) => window.innerWidth === next.width && window.innerHeight === next.height,
    size,
  );
};

const laptop = { width: 1280, height: 800 };

const nodeBox = (window: Page, id: string) =>
  boxOf(window.locator(`.react-flow__node[data-id="${id}"]`));

const tidyButton = (window: Page) => window.getByTestId("canvas-tidy");

const positions = (window: Page) =>
  window
    .locator(".react-flow__node")
    .evaluateAll((elements) =>
      Object.fromEntries(
        elements.map((element) => [
          element.getAttribute("data-id") ?? "",
          (element as HTMLElement).style.transform,
        ]),
      ),
    );

const savedMembers = (): Map<string, Set<string>> => {
  const db = new Database(join(home, "flowdeck.db"), { readonly: true });
  try {
    const row = db
      .prepare("SELECT containers FROM flow_versions ORDER BY rowid DESC LIMIT 1")
      .get() as { containers: string } | undefined;
    const containers = row === undefined ? [] : (JSON.parse(row.containers) as FlowContainer[]);
    return new Map(containers.map(({ id, nodes }) => [`container-frame-${id}`, new Set(nodes)]));
  } finally {
    db.close();
  }
};

const drawnBoxes = async (window: Page, selector: string) =>
  Promise.all(
    (await window.locator(selector).all()).map(async (node) => ({
      id: (await node.getAttribute("data-id")) ?? "",
      box: await boxOf(node),
    })),
  );

const overlapping = async (window: Page) => {
  const members = savedMembers();
  const ownFrame = (a: string, b: string) =>
    members.get(a)?.has(b) === true || members.get(b)?.has(a) === true;
  const boxes = await drawnBoxes(window, ".react-flow__node");
  return boxes.some((a, index) =>
    boxes.slice(index + 1).some((b) => !ownFrame(a.id, b.id) && intersects(a.box, b.box)),
  );
};

const framesOverlapping = async (window: Page) => {
  const frames = await drawnBoxes(window, '.react-flow__node[data-id^="container-frame-"]');
  return frames.some((a, index) => frames.slice(index + 1).some((b) => intersects(a.box, b.box)));
};

const launch = async (colorScheme?: ColorScheme) => {
  launched = await launchOnCanvas({
    home,
    logPath: test.info().outputPath("app.log"),
    ...(colorScheme === undefined ? {} : { colorScheme }),
  });
  await expect(launched.window.getByTestId(controlTestIds.save)).toBeVisible();
  return launched.window;
};

const connectPorts = async (window: Page, from: Locator, to: Locator) => {
  const source = await boxOf(from);
  const target = await boxOf(to);
  await window.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await window.mouse.down();
  await window.mouse.move(target.x + target.width / 2, target.y + target.height / 2, {
    steps: 12,
  });
  await window.mouse.up();
};

const dragHandle = async (window: Page, testId: string, dx: number) => {
  const box = await boxOf(window.getByTestId(testId));
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await window.mouse.move(x, y);
  await window.mouse.down();
  await window.mouse.move(x + dx, y, { steps: 10 });
  await window.mouse.up();
};

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-td-"));
});

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    await endSessionsOfHome(home);
    await rm(home, { recursive: true, force: true });
  }
});

test("Tidy moves overlapping nodes and marks the blueprint unsaved, and one Undo puts every node back", async () => {
  const window = await launch();
  const page = playwrightPage(window);
  for (let added = 0; added < 3; added++) {
    await page.drag("palette-agent", "canvas", { x: 200, y: 450 });
  }
  const nodes = window.locator(".react-flow__node-agent");
  await expect(nodes).toHaveCount(3);
  const first = await boxOf(nodes.nth(0));
  const last = await boxOf(nodes.nth(2));
  await window.mouse.move(last.x + last.width / 2, last.y + last.height / 2);
  await window.mouse.down();
  await window.mouse.move(first.x + first.width / 2 + 20, first.y + first.height / 2 + 10, {
    steps: 12,
  });
  await window.mouse.up();
  await window.getByTestId(controlTestIds.save).click();
  await expect(window.getByTestId("flow-unsaved")).toHaveCount(0);
  const before = await positions(window);
  expect(await overlapping(window)).toBe(true);

  await tidyButton(window).click();

  await expect.poll(() => positions(window)).not.toEqual(before);
  expect(await overlapping(window)).toBe(false);
  expect(await framesOverlapping(window)).toBe(false);
  await expect(window.getByTestId("flow-unsaved")).toBeVisible();

  await window.getByTestId(controlTestIds.undo).click();

  await expect.poll(() => positions(window)).toEqual(before);
});

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`The Tidy button sits bottom-right, named Tidy layout, clear of the zoom controls and the toast in the ${colorScheme} theme`, async () => {
    seedFlow(home, flow([at(fork("f1"), 80, 120, "Split"), at(gate("p1"), 300, 120, "Draft")], []));
    const window = await launch(colorScheme);
    if (launched !== undefined) await sizeTo(launched, laptop);
    const button = tidyButton(window);

    await expect(button).toBeVisible();
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute("title", "Tidy layout");
    await expect(button).toHaveAccessibleName("Tidy layout");

    const canvas = await boxOf(window.getByTestId("canvas"));
    const tidy = await boxOf(button);
    expect(tidy.x + tidy.width).toBeLessThanOrEqual(canvas.x + canvas.width);
    expect(tidy.y + tidy.height).toBeLessThanOrEqual(canvas.y + canvas.height);
    expect(tidy.x).toBeGreaterThan(canvas.x + canvas.width / 2);
    expect(tidy.y).toBeGreaterThan(canvas.y + canvas.height / 2);
    expect(canvas.x + canvas.width - (tidy.x + tidy.width)).toBeLessThanOrEqual(48);
    expect(canvas.y + canvas.height - (tidy.y + tidy.height)).toBeLessThanOrEqual(48);

    expect(intersects(tidy, await boxOf(window.locator(".react-flow__controls")))).toBe(false);

    await connectPorts(window, window.getByTestId("port-f1-out"), window.getByTestId("port-p1-in"));
    const toast = window.getByTestId("canvas-message");
    await expect(toast).toBeVisible();
    expect(intersects(tidy, await boxOf(toast))).toBe(false);

    await window.mouse.move(1, 1);
    await expect.soft(window).toHaveScreenshot(`tidy-corner-${colorScheme}.png`, {
      threshold: 0,
      clip: {
        x: canvas.x + canvas.width / 2,
        y: tidy.y - 24,
        width: canvas.width / 2,
        height: canvas.y + canvas.height - (tidy.y - 24),
      },
    });
  });
}

test("after Tidy, Start's and Stop's labels clear every wire and node", async () => {
  const labels = { start: "When the report is due", stop: "Report summary" };
  seedFlow(
    home,
    flow(
      [
        at(trigger("start"), 40, 40, labels.start),
        at(agent("a"), 60, 60, "Write"),
        at(output("stop"), 80, 80, labels.stop),
      ],
      [thenWire("start", "a"), thenWire("a", "stop")],
    ),
  );
  const window = await launch();
  if (launched !== undefined) await sizeTo(launched, laptop);
  const before = await positions(window);

  await tidyButton(window).click();

  await expect.poll(() => positions(window)).not.toEqual(before);
  const wires = await Promise.all(
    (await window.locator(".react-flow__edge path").all()).map((path) => boxOf(path)),
  );
  expect(wires.length).toBeGreaterThan(0);
  for (const [id, label] of Object.entries(labels)) {
    const text = await boxOf(
      window.locator(`.react-flow__node[data-id="${id}"]`).getByText(label, { exact: true }),
    );
    const others = await Promise.all(
      ["start", "a", "stop"].filter((other) => other !== id).map((other) => nodeBox(window, other)),
    );
    expect(
      wires.filter((wire) => intersects(text, wire)),
      `wires over ${id}'s label`,
    ).toEqual([]);
    expect(
      others.filter((other) => intersects(text, other)),
      `nodes over ${id}'s label`,
    ).toEqual([]);
  }
});

test("after Tidy, a Branch's wire tags clear its exit labels and every node, and each Agent's caption clears the next Agent", async () => {
  const kinds = [
    "bug",
    "performance-regression",
    "documentation",
    "feature",
    "chore",
    "test",
    "build",
    "ci",
  ];
  const wired = ["bug", "performance-regression", "documentation", "ci"];
  const short = { settings: { instructions: "Fix it." } };
  seedFlow(
    home,
    flow(
      [
        at(agent("a"), 40, 40, "Triage"),
        at(branch("b", "kind"), 60, 60, "Branch"),
        ...wired.map((kind, index) => at(agent(kind, short), 80 + index * 10, 80, kind)),
      ],
      [thenWire("a", "b"), ...wired.map((kind) => wire("b", kind, kind, "in"))],
      {
        ...flowSettings,
        variables: [
          { name: "kind", type: "enum", options: kinds, mode: "optional", role: "internal" },
        ],
      },
    ),
  );
  const window = await launch();
  const before = await positions(window);

  await tidyButton(window).click();

  await expect.poll(() => positions(window)).not.toEqual(before);
  const exitLabels = await Promise.all(
    kinds.map(async (kind) => ({
      name: `exit label ${kind}`,
      box: await boxOf(window.getByTestId(branchPortTestIds.label("b", kind))),
    })),
  );
  const nodes = await Promise.all(
    ["a", "b", ...wired].map(async (id) => ({ name: id, box: await nodeBox(window, id) })),
  );
  for (const kind of wired) {
    const tag = await boxOf(window.getByTestId(`branch-wire-b-${kind}`));
    expect(
      [...exitLabels, ...nodes].filter(({ box }) => intersects(tag, box)).map(({ name }) => name),
      `what the ${kind} wire tag covers`,
    ).toEqual([]);
  }
  for (const kind of wired) {
    const caption = window.getByTestId(`node-issue-${kind}`);
    await expect(caption).toHaveText("Instructions need at least 200 characters.");
    const text = await boxOf(caption);
    if (process.platform === "darwin") {
      expect(text.height, `${kind}'s caption wraps`).toBeGreaterThan(20);
    }
    expect(
      nodes
        .filter(({ name, box }) => name !== kind && intersects(text, box))
        .map(({ name }) => name),
      `nodes over ${kind}'s caption`,
    ).toEqual([]);
  }
});

test("after Tidy fits a one-row chain, Start's and Stop's labels lie inside the canvas", async () => {
  const labels = { start: "When the report is due", stop: "Report summary" };
  seedFlow(
    home,
    flow(
      [
        at(trigger("start"), 40, 40, labels.start),
        at(agent("a"), 60, 60, "Write the draft"),
        at(agent("b"), 80, 80, "Review the draft"),
        at(output("stop"), 100, 100, labels.stop),
      ],
      [thenWire("start", "a"), thenWire("a", "b"), thenWire("b", "stop")],
    ),
  );
  const window = await launch();
  if (launched !== undefined) await sizeTo(launched, { width: 1600, height: 1000 });
  const before = await positions(window);

  await tidyButton(window).click();

  await expect.poll(() => positions(window)).not.toEqual(before);
  const rows = new Set(
    await Promise.all(["start", "a", "b", "stop"].map(async (id) => (await nodeBox(window, id)).y)),
  );
  expect(rows.size, "nodes on one row").toBe(1);
  const canvas = await boxOf(window.getByTestId("canvas"));
  for (const [id, label] of Object.entries(labels)) {
    const text = await boxOf(
      window.locator(`.react-flow__node[data-id="${id}"]`).getByText(label, { exact: true }),
    );
    expect(text.x, `${id}'s label left edge`).toBeGreaterThanOrEqual(canvas.x);
    expect(text.x + text.width, `${id}'s label right edge`).toBeLessThanOrEqual(
      canvas.x + canvas.width,
    );
  }
});

test("On the narrowest canvas the toast stays readable and clear of the Tidy button and the zoom controls", async () => {
  seedFlow(home, flow([at(fork("f1"), 80, 120, "Split"), at(gate("p1"), 300, 120, "Draft")], []));
  const window = await launch();
  await connectPorts(window, window.getByTestId("port-f1-out"), window.getByTestId("port-p1-in"));
  const toast = window.getByTestId("canvas-message");
  await expect(toast).toBeVisible();

  await launched?.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(960, 640);
  });
  await window.waitForFunction(() => innerWidth === 960 && innerHeight === 640);
  await window.getByTestId(controlTestIds.inspectorShow).click();
  await dragHandle(window, controlTestIds.sidebarResize, 600);
  await dragHandle(window, controlTestIds.inspectorResize, -600);
  const canvas = await boxOf(window.getByTestId("canvas"));
  expect(canvas.width).toBeLessThanOrEqual(CANVAS_MIN + 2);

  await expect(toast).toBeVisible();
  const box = await boxOf(toast);
  expect(box.width).toBeGreaterThanOrEqual(240);
  expect(box.height).toBeLessThanOrEqual(80);
  expect(box.x).toBeGreaterThanOrEqual(canvas.x);
  expect(box.x + box.width).toBeLessThanOrEqual(canvas.x + canvas.width);
  expect(intersects(box, await boxOf(tidyButton(window)))).toBe(false);
  expect(intersects(box, await boxOf(window.locator(".react-flow__controls")))).toBe(false);
});

test("On an empty canvas the Tidy button is disabled and clear of the empty-canvas hint", async () => {
  seedFlow(home, bareFlow());
  const window = await launch();
  const button = tidyButton(window);
  const hint = window.getByTestId("canvas-empty-hint");

  await expect(hint).toBeVisible();
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  expect(intersects(await boxOf(button), await boxOf(hint))).toBe(false);
});
