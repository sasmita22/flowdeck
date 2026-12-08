import { expect, test, type Locator, type Page } from "@playwright/test";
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
  join as joinNode,
  loop,
  output,
  sessionContainer,
  thenWire,
  trigger,
  wire,
} from "../test/fixtures/flow-builders.js";
import { seedFlow } from "../test/fixtures/seed-flow.js";
import { launchOnCanvas, type ColorScheme, type LaunchedApp } from "../scripts/drive.js";
import { nodeTitle } from "../src/app/renderer/canvas/palette-items.js";
import { branchPortTestIds, containerTestIds } from "../src/app/renderer/test-ids.js";
import { endSessionsOfHome } from "./own-sessions.js";

let home: string;
let launched: LaunchedApp | undefined;

const at = <N extends object>(node: N, x: number, y: number) => ({ ...node, position: { x, y } });

const everyShape = () => {
  const seeded = bareFlow(
    [
      at(agent("agent"), 10, 80),
      at(gate("gate"), 10, 150),
      at(output("output"), 190, 220),
      at(loop("loop"), 60, 360),
      at(agent("body", { parent: "loop" }), 60, 450),
    ],
    [],
  );
  return seeded;
};

const parallelShapes = () =>
  bareFlow(
    [
      at(fork("fork"), 10, 10),
      at(agent("b1"), 70, 10),
      at(agent("b2"), 70, 90),
      at(agent("b3"), 70, 170),
      at(joinNode("join"), 270, 10),
    ],
    [
      thenWire("fork", "b1"),
      thenWire("fork", "b2"),
      thenWire("fork", "b3"),
      thenWire("b1", "join"),
      thenWire("b2", "join"),
      thenWire("b3", "join"),
    ],
  );

const branchShapes = () =>
  bareFlow(
    [
      at(trigger("trigger"), 10, 10),
      at({ ...branch("branch", "e2e"), label: "E2E?" }, 220, 10),
      at(agent("yes"), 400, 10),
      at(agent("no"), 220, 120),
    ],
    [
      thenWire("trigger", "branch"),
      wire("branch", "true", "yes", "in"),
      wire("branch", "false", "no", "in"),
    ],
  );

const kindOptions = ["bug", "feature", "chore", "docs", "test", "perf", "build", "ci"];

const enumBranchShapes = () =>
  flow(
    [at(trigger("trigger"), 10, 10), at({ ...branch("branch", "kind"), label: "Kind?" }, 220, 10)],
    [thenWire("trigger", "branch")],
    {
      ...flowSettings,
      variables: [{ name: "kind", type: "enum", options: kindOptions, mode: "optional" }],
    },
    { containers: [] },
  );

const pointsOf = async (polygon: Locator) =>
  ((await polygon.getAttribute("points")) ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);

const exact = { threshold: 0 };

const nodeShots = ["agent", "gate"];

const circleShot = async (window: Page, id: string, name: string) => {
  const node = window.getByTestId(`node-${id}`);
  const circle = await boxOf(node);
  const label = await boxOf(node.locator("text").last());
  expect(label.x).toBeGreaterThanOrEqual(circle.x + circle.width);
  expect(label.y + label.height / 2).toBeCloseTo(circle.y + circle.height / 2, 0);
  await window.mouse.move(1, 1);
  await expect.soft(window).toHaveScreenshot(name, {
    ...exact,
    clip: {
      x: circle.x - 8,
      y: circle.y - 8,
      width: label.x + label.width - circle.x + 16,
      height: circle.height + 16,
    },
  });
};

test.beforeEach(async () => {
  launched = undefined;
  home = await mkdtemp(join(tmpdir(), "fd-sh-"));
});

test.afterEach(async () => {
  try {
    await launched?.close();
  } finally {
    await endSessionsOfHome(home);
    await rm(home, { recursive: true, force: true });
  }
});

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`Every node type draws its own shape in the ${colorScheme} theme`, async () => {
    seedFlow(home, everyShape());
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    for (const id of nodeShots) {
      await expect(window.getByTestId(`node-${id}`)).toBeVisible();
    }
    await window.evaluate(() => document.fonts.ready);

    for (const id of nodeShots) {
      await expect
        .soft(window.getByTestId(`node-${id}`))
        .toHaveScreenshot(`${colorScheme}-${id}.png`, exact);
    }
    await expect
      .soft(window.getByTestId("loop-frame-loop"))
      .toHaveScreenshot(`${colorScheme}-loop.png`, exact);
    await circleShot(window, "output", `${colorScheme}-output.png`);
  });
}

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`Start draws as a circle with its label beside it in the ${colorScheme} theme`, async () => {
    seedFlow(home, bareFlow([at(trigger("trigger"), 10, 10)], []));
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    await expect(window.getByTestId("node-trigger")).toBeVisible();
    await window.evaluate(() => document.fonts.ready);

    await circleShot(window, "trigger", `${colorScheme}-trigger.png`);
  });
}

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`Parallel start and end draw as tall bars in the ${colorScheme} theme`, async () => {
    seedFlow(home, parallelShapes());
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    const bars = ["fork", "join"];
    for (const id of bars) {
      await expect(window.getByTestId(`node-${id}`)).toBeVisible();
    }
    await window.evaluate(() => document.fonts.ready);

    for (const id of bars) {
      await expect
        .soft(window.getByTestId(`node-${id}`))
        .toHaveScreenshot(`${colorScheme}-${id}.png`, exact);
    }
    for (const id of bars) {
      const box = await window.getByTestId(`node-${id}`).boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(200);
    }
  });
}

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`Branch draws as an IF hexagon in the ${colorScheme} theme`, async () => {
    seedFlow(home, branchShapes());
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    const node = window.getByTestId("node-branch");
    await expect(node).toBeVisible();
    for (const id of ["trigger", "yes", "no"]) {
      await expect(window.getByTestId(`node-${id}`)).toBeVisible();
    }
    await window.evaluate(() => document.fonts.ready);

    const box = await node.boundingBox();
    expect(box?.width).toBeCloseTo(116, 0);
    expect(box?.height).toBeCloseTo(48, 0);
    expect(await pointsOf(node.locator("polygon").first())).toEqual([
      12, 0, 104, 0, 116, 24, 104, 48, 12, 48, 0, 24,
    ]);
    await expect(node).toContainText("IF");
    await expect(node).toContainText("E2E?");
    await expect(node).toContainText("e2e");
    await expect(node).not.toContainText("--no-");

    const port = (name: string) => window.getByTestId(`port-branch-${name}`);
    for (const name of ["in", "true", "false"]) await expect(port(name)).toBeAttached();
    const [onTrue, onFalse] = await Promise.all([
      port("true").boundingBox(),
      port("false").boundingBox(),
    ]);
    expect([onTrue?.x, onTrue?.y]).not.toEqual([onFalse?.x, onFalse?.y]);
    const trueHandle = await boxOf(window.getByTestId(branchPortTestIds.port("branch", "true")));
    const trueLabel = await boxOf(window.getByTestId(branchPortTestIds.label("branch", "true")));
    expect(centreGap(trueLabel, trueHandle)).toBeLessThanOrEqual(2);

    await expect(window).toHaveScreenshot(`${colorScheme}-branch.png`, {
      ...exact,
      clip: branchClip(await boxOf(node), trueLabel.x + trueLabel.width),
    });
  });
}

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`An enum Branch grows to hold every exit in the ${colorScheme} theme`, async () => {
    seedFlow(home, enumBranchShapes());
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    const node = window.getByTestId("node-branch");
    await expect(node).toBeVisible();
    await expect(window.getByTestId("node-trigger")).toBeVisible();
    await window.evaluate(() => document.fonts.ready);

    const box = await boxOf(node);
    expect(box.height).toBeCloseTo(146, 0);
    const width = Math.round(box.width);
    expect(await pointsOf(node.locator("polygon").first())).toEqual([
      12,
      0,
      width - 12,
      0,
      width,
      73,
      width - 12,
      146,
      12,
      146,
      0,
      73,
    ]);
    const within = (inner: Box) => inner.y >= box.y && inner.y + inner.height <= box.y + box.height;
    let right = 0;
    for (const exit of kindOptions) {
      const handle = await boxOf(window.getByTestId(branchPortTestIds.port("branch", exit)));
      const label = await boxOf(window.getByTestId(branchPortTestIds.label("branch", exit)));
      expect({
        exit,
        handle: within(handle),
        label: within(label),
        centred: centreGap(label, handle) <= 2,
      }).toEqual({
        exit,
        handle: true,
        label: true,
        centred: true,
      });
      right = Math.max(right, label.x + label.width);
    }
    expect(within(await boxOf(window.getByTestId(branchPortTestIds.port("branch", "in"))))).toBe(
      true,
    );

    await window.mouse.move(1, 1);
    await expect(window).toHaveScreenshot(`${colorScheme}-branch-enum.png`, {
      ...exact,
      clip: branchClip(box, right),
    });
  });
}

const backdropShapes = () =>
  flow(
    [
      at(trigger("start"), 10, 10),
      at(trigger("trigger"), 220, 10),
      at(branch("inside", "e2e"), 430, 10),
      at(branch("loose", "e2e"), 430, 150),
      at(branch("stray", "e2e"), 430, 340),
      at(branch("outside", "e2e"), 430, 500),
    ],
    [wire("start", "out", "session-1", "flow-in"), thenWire("trigger", "inside")],
    flowSettings,
    {
      containers: [
        sessionContainer(["trigger", "inside", "loose"]),
        sessionContainer(["stray"], { id: "session-2", name: "stray" }),
      ],
    },
  );

type Paint = { color: string; alpha: number };

const pixelOf = (window: Page, layers: Paint[]) =>
  window.evaluate((paints) => {
    const context = document.createElement("canvas").getContext("2d");
    if (context === null) throw new Error("no 2d context");
    for (const { color, alpha } of paints) {
      context.globalAlpha = alpha;
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    }
    return [...context.getImageData(0, 0, 1, 1).data];
  }, layers);

const shownOpacity = (locator: Locator) =>
  locator.evaluate((element) => {
    let opacity = 1;
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      opacity *= Number(getComputedStyle(at).opacity);
    }
    return opacity;
  });

const canvasPaint = async (window: Page): Promise<Paint> => ({
  color: await window
    .locator(".react-flow__background")
    .first()
    .evaluate((element) => getComputedStyle(element).backgroundColor),
  alpha: 1,
});

const framePaint = async (window: Page, container: string): Promise<Paint> => {
  const frame = window.getByTestId(containerTestIds.frame(container));
  const { fill, fillOpacity } = await frame.locator("rect").evaluate((rect) => ({
    fill: getComputedStyle(rect).fill,
    fillOpacity: Number(getComputedStyle(rect).fillOpacity),
  }));
  return { color: fill, alpha: fillOpacity * (await shownOpacity(frame)) };
};

for (const colorScheme of ["light", "dark"] satisfies ColorScheme[]) {
  test(`A Branch exit label sits on what is behind it, solid even when faded, in the ${colorScheme} theme`, async () => {
    seedFlow(home, backdropShapes());
    launched = await launchOnCanvas({
      home,
      logPath: test.info().outputPath("app.log"),
      colorScheme,
    });
    const { window } = launched;
    for (const id of ["inside", "loose", "stray", "outside"]) {
      await expect(window.getByTestId(`node-${id}`)).toBeVisible();
    }
    await expect(window.getByTestId("node-inside")).not.toHaveAttribute("data-ignored");
    for (const id of ["loose", "stray", "outside"]) {
      await expect(window.getByTestId(`node-${id}`)).toHaveAttribute("data-ignored", "true");
    }

    const canvas = await canvasPaint(window);
    const behind = {
      inside: [canvas, await framePaint(window, "session-1")],
      loose: [canvas, await framePaint(window, "session-1")],
      stray: [canvas, await framePaint(window, "session-2")],
      outside: [canvas],
    };
    for (const [id, layers] of Object.entries(behind)) {
      const label = window.getByTestId(branchPortTestIds.label(id, "true"));
      const background = await label.evaluate(
        (element) => getComputedStyle(element).backgroundColor,
      );
      const shown = await pixelOf(window, [{ color: background, alpha: 1 }]);
      const expected = await pixelOf(window, layers);
      const drift = Math.max(
        ...shown.map((value, index) => Math.abs(value - (expected[index] ?? Number.NaN))),
      );
      expect.soft({ id, opacity: await shownOpacity(label) }).toEqual({ id, opacity: 1 });
      expect.soft(drift, `${id} background drift from what is behind it`).toBeLessThanOrEqual(1);
    }

    const textAlpha = async (id: string) => {
      const label = window.getByTestId(branchPortTestIds.label(id, "true"));
      const color = await label.evaluate((element) => getComputedStyle(element).color);
      const [, , , alpha = 0] = await pixelOf(window, [{ color, alpha: 1 }]);
      return (alpha / 255) * (await shownOpacity(label));
    };
    for (const id of ["inside", "loose", "stray", "outside"]) {
      const outline = window.getByTestId(`node-${id}`).locator("svg").first();
      expect.soft({ id, alpha: await textAlpha(id) }).toEqual({
        id,
        alpha: expect.closeTo(await shownOpacity(outline), 1),
      });
    }
  });
}

const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

type Box = { x: number; y: number; width: number; height: number };

const branchClip = (box: Box, right: number) => ({
  x: box.x - 8,
  y: box.y - 8,
  width: right - box.x + 8,
  height: box.height + 16,
});

const centreGap = (a: Box, b: Box) => Math.abs(a.y + a.height / 2 - (b.y + b.height / 2));

const boxOf = async (locator: Locator): Promise<Box> => {
  const box = await locator.boundingBox();
  if (box === null) throw new Error("element has no box");
  return box;
};

const intersects = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test("A parallel start and end show their full tag inside the bar and their label above it, clear of every node", async () => {
  seedFlow(
    home,
    bareFlow(
      [
        at(trigger("trigger"), 80, 120),
        { ...at(fork("fork"), 298, 40), label: "Split the review" },
        at(agent("b1"), 374, 40),
        at(agent("b2"), 374, 120),
        at(agent("b3"), 374, 200),
        { ...at(joinNode("join"), 592, 120), label: "Wait for all reviewers" },
        at(output("output"), 668, 120),
      ],
      [
        thenWire("trigger", "fork"),
        ...["b1", "b2", "b3"].flatMap((id) => [thenWire("fork", id), thenWire(id, "join")]),
        thenWire("join", "output"),
      ],
    ),
  );
  launched = await launchOnCanvas({ home, logPath: test.info().outputPath("app.log") });
  const { window } = launched;
  await expect(window.getByTestId("node-output")).toBeVisible();
  const nodes = await Promise.all(
    (await window.locator(".react-flow__node").all()).map((node) => boxOf(node)),
  );
  expect(nodes).toHaveLength(7);

  for (const [id, tag, label] of [
    ["fork", "PARALLEL START", "Split the review"],
    ["join", "PARALLEL END", "Wait for all reviewers"],
  ] as const) {
    const bar = window.getByTestId(`node-${id}`);
    const barBox = await boxOf(bar);
    const tagText = bar.locator("text", { hasText: tag });
    await expect(tagText).toHaveText(tag);
    expect(inside(await boxOf(tagText), barBox)).toBe(true);
    const labelText = bar.getByText(label, { exact: true });
    await expect(labelText).toBeVisible();
    const labelBox = await boxOf(labelText);
    expect(labelBox.y + labelBox.height).toBeLessThanOrEqual(barBox.y);
    expect(intersects(labelBox, barBox)).toBe(false);
    for (const node of nodes) expect(intersects(labelBox, node)).toBe(false);
  }
});

test("Hovering a node says what it is and what it does", async () => {
  seedFlow(home, parallelShapes());
  launched = await launchOnCanvas({ home, logPath: test.info().outputPath("app.log") });
  const { window } = launched;

  for (const [id, type] of [
    ["b1", "agent"],
    ["fork", "fork"],
  ] as const) {
    const node = window.getByTestId(`node-${id}`);
    await node.hover();
    await expect(node).toHaveAttribute("title", nodeTitle(type));
  }
});

const directParallel = () =>
  bareFlow([at(fork("fork"), 100, 60), at(joinNode("join"), 400, 60)], [thenWire("fork", "join")]);

const storedY = async (window: Page) => {
  const saved = JSON.parse((await window.getByTestId("canvas-flow").textContent()) ?? "") as {
    nodes: { id: string; position: { y: number } }[];
  };
  const y = (id: string) => saved.nodes.find((node) => node.id === id)?.position.y ?? NaN;
  return { fork: y("fork"), join: y("join") };
};

test("A Parallel start wired straight to a Parallel end keeps each bar where it is dragged", async () => {
  seedFlow(home, directParallel());
  launched = await launchOnCanvas({
    home,
    logPath: test.info().outputPath("app.log"),
    colorScheme: "light",
  });
  const { window } = launched;
  const bars = { fork: window.getByTestId("node-fork"), join: window.getByTestId("node-join") };
  await expect(bars.fork).toBeVisible();
  await expect(bars.join).toBeVisible();
  await expect(window.getByTestId("rf__edge-fork:out->join:in")).toBeAttached();
  await window.evaluate(() => document.fonts.ready);
  const start = { fork: await boxOf(bars.fork), join: await boxOf(bars.join) };
  const stored0 = await storedY(window);
  const drawnDy = async () => ({
    fork: Math.round((await boxOf(bars.fork)).y - start.fork.y),
    join: Math.round((await boxOf(bars.join)).y - start.join.y),
    heights: [(await boxOf(bars.fork)).height, (await boxOf(bars.join)).height],
  });
  const heights = [start.fork.height, start.join.height];

  const drag = async (id: "fork" | "join", dy: number) => {
    const other = id === "fork" ? "join" : "fork";
    const before = await drawnDy();
    const box = await boxOf(bars[id]);
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await window.mouse.move(x, y);
    await window.mouse.down();
    await window.mouse.move(x, y + Math.sign(dy) * 2);
    await window.mouse.move(x, y + dy / 2, { steps: 6 });
    await window.mouse.move(x, y + dy, { steps: 6 });
    await expect
      .poll(async () => {
        const now = await drawnDy();
        return {
          followsPointer: Math.abs(now[id] - before[id] - dy) <= 4,
          other: now[other],
          heights: now.heights,
        };
      })
      .toEqual({ followsPointer: true, other: before[other], heights });
    await window.mouse.up();

    const stored = await storedY(window);
    expect(stored[other] - stored0[other]).toBe(before[other]);
    await expect.poll(drawnDy).toEqual({
      ...before,
      [id]: Math.round(stored[id] - stored0[id]),
      heights,
    });
  };

  await drag("fork", -40);
  await drag("fork", 160);
  await drag("join", -40);
  await drag("join", 260);

  await window.mouse.move(1, 1);
  const forkBox = await boxOf(bars.fork);
  const joinBox = await boxOf(bars.join);
  const top = Math.min(forkBox.y, joinBox.y) - 32;
  const bottom = Math.max(forkBox.y + forkBox.height, joinBox.y + joinBox.height) + 32;
  await expect(window).toHaveScreenshot("direct-parallel-wire.png", {
    ...exact,
    clip: {
      x: forkBox.x - 24,
      y: top,
      width: joinBox.x + joinBox.width - forkBox.x + 200,
      height: bottom - top,
    },
  });
});
