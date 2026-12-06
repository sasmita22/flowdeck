import { _electron, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import type * as Electron from "electron";
import { createWriteStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { controlTestIds, pageTestIds } from "../src/app/renderer/test-ids.js";
import { makeTempClaudeConfig } from "./claude-config.js";
import { testDisplayFlags, withWindowMode } from "./window-mode.js";

const stepSchemas = {
  click: z.strictObject({ type: z.literal("click"), testid: z.string().min(1) }),
  "click-at": z.strictObject({
    type: z.literal("click-at"),
    testid: z.string().min(1),
    position: z.strictObject({ x: z.number().min(0), y: z.number().min(0) }),
  }),
  select: z
    .strictObject({
      type: z.literal("select"),
      testid: z.string().min(1),
      value: z.string().optional(),
      label: z.string().optional(),
    })
    .refine((step) => (step.value === undefined) !== (step.label === undefined), {
      error: "give exactly one of value or label",
    })
    .pipe(
      z.xor([
        z.strictObject({ type: z.literal("select"), testid: z.string().min(1), value: z.string() }),
        z.strictObject({ type: z.literal("select"), testid: z.string().min(1), label: z.string() }),
      ]),
    ),
  "right-click": z.strictObject({ type: z.literal("right-click"), testid: z.string().min(1) }),
  type: z.strictObject({ type: z.literal("type"), testid: z.string().min(1), text: z.string() }),
  "wait-for-text": z.strictObject({
    type: z.literal("wait-for-text"),
    text: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
  }),
  screenshot: z.strictObject({ type: z.literal("screenshot") }),
  drag: z.strictObject({
    type: z.literal("drag"),
    from: z.string().min(1),
    to: z.string().min(1),
    toPosition: z.strictObject({ x: z.number(), y: z.number() }).optional(),
  }),
  press: z.strictObject({ type: z.literal("press"), key: z.string().min(1) }),
  "close-window": z.strictObject({ type: z.literal("close-window") }),
  relaunch: z.strictObject({ type: z.literal("relaunch") }),
  "resize-window": z.strictObject({
    type: z.literal("resize-window"),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }),
  pause: z.strictObject({ type: z.literal("pause"), ms: z.number().int().positive().max(60_000) }),
};

type Point = { x: number; y: number };

export type Step = z.infer<(typeof stepSchemas)[keyof typeof stepSchemas]>;

export interface DrivePage {
  click(testid: string): Promise<void>;
  rightClick(testid: string): Promise<void>;
  clickAt(testid: string, position: Point): Promise<void>;
  select(testid: string, option: SelectOption): Promise<void>;
  waitFor(testid: string, timeoutMs: number): Promise<void>;
  type(testid: string, text: string): Promise<void>;
  waitForText(text: string, timeoutMs: number): Promise<void>;
  drag(from: string, to: string, toPosition?: Point): Promise<void>;
  press(key: string): Promise<void>;
  screenshot(path: string): Promise<void>;
  ariaSnapshot(): Promise<string>;
}

const defaultWaitMs = 10_000;
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const stepLabel = (index: number, type: unknown) => `step ${index + 1} (${String(type)})`;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isStepType = (type: unknown): type is keyof typeof stepSchemas =>
  typeof type === "string" && Object.hasOwn(stepSchemas, type);

export function parseSteps(text: string): Step[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("steps.json is not valid JSON");
  }
  if (!Array.isArray(json)) throw new Error("steps.json must be a JSON array of steps");
  return json.map((raw: unknown, index) => {
    const type = typeof raw === "object" && raw !== null ? (raw as { type?: unknown }).type : raw;
    if (!isStepType(type)) throw new Error(`${stepLabel(index, type)}: unknown step type`);
    const parsed = stepSchemas[type].safeParse(raw);
    if (!parsed.success) {
      throw new Error(`${stepLabel(index, type)}: ${z.prettifyError(parsed.error)}`);
    }
    return parsed.data;
  });
}

export interface DriveSession {
  closeWindow(): Promise<boolean>;
  relaunch(): Promise<DrivePage>;
  resizeWindow(width: number, height: number): Promise<void>;
}

type PageStep = Exclude<Step, { type: "close-window" | "relaunch" | "resize-window" | "pause" }>;

async function runPageStep(step: PageStep, index: number, page: DrivePage, outDir: string) {
  switch (step.type) {
    case "click":
      return page.click(step.testid);
    case "right-click":
      return page.rightClick(step.testid);
    case "click-at":
      return page.clickAt(step.testid, step.position);
    case "select":
      return page.select(
        step.testid,
        "value" in step ? { value: step.value } : { label: step.label },
      );
    case "type":
      return page.type(step.testid, step.text);
    case "wait-for-text":
      return page.waitForText(step.text, step.timeoutMs ?? defaultWaitMs);
    case "drag":
      return page.drag(step.from, step.to, step.toPosition);
    case "press":
      return page.press(step.key);
    case "screenshot": {
      const name = `step-${index + 1}`;
      await page.screenshot(join(outDir, `${name}.png`));
      await writeFile(join(outDir, `${name}.aria.yml`), await page.ariaSnapshot());
      return;
    }
  }
}

const noSession = (type: string) =>
  new Error(`a ${type} step needs an app to drive, and none was given`);

export async function runSteps(
  steps: readonly Step[],
  page: DrivePage,
  options: { outDir: string; app?: DriveSession },
): Promise<void> {
  let current: DrivePage | undefined = page;
  for (const [index, step] of steps.entries()) {
    try {
      if (step.type === "close-window") {
        if (options.app === undefined) throw noSession(step.type);
        if (await options.app.closeWindow()) current = undefined;
      } else if (step.type === "relaunch") {
        if (options.app === undefined) throw noSession(step.type);
        current = await options.app.relaunch();
      } else if (step.type === "resize-window") {
        if (options.app === undefined) throw noSession(step.type);
        await options.app.resizeWindow(step.width, step.height);
      } else if (step.type === "pause") {
        await sleep(step.ms);
      } else {
        if (current === undefined) {
          throw new Error("the window was closed; add a relaunch step before this one");
        }
        await runPageStep(step, index, current, options.outDir);
      }
    } catch (error) {
      throw new Error(`${stepLabel(index, step.type)}: ${messageOf(error)}`, { cause: error });
    }
  }
}

async function boxOf(page: Page, testid: string) {
  const box = await page.getByTestId(testid).boundingBox();
  if (box === null) throw new Error(`${testid} is not visible`);
  return box;
}

type SelectOption = { value: string } | { label: string };

const defaultOptionWaitMs = 3_000;

function readOptions(select: ReturnType<Page["getByTestId"]>) {
  return select.locator("option").evaluateAll((elements) =>
    elements.map((element) => {
      const { value, label } = element as unknown as { value: string; label: string };
      return { value, label };
    }),
  );
}

async function selectOption(
  page: Page,
  testid: string,
  option: SelectOption,
  optionWaitMs: number,
) {
  const select = page.getByTestId(testid);
  await select.waitFor();
  const [field, wanted] =
    "value" in option ? (["value", option.value] as const) : (["label", option.label] as const);
  const deadline = Date.now() + optionWaitMs;
  let options = await readOptions(select);
  while (!options.some((candidate) => candidate[field] === wanted) && Date.now() < deadline) {
    await sleep(pollMs);
    options = await readOptions(select);
  }
  if (options.length === 0) throw new Error(`${testid} has no options; is it a <select>?`);
  if (!options.some((candidate) => candidate[field] === wanted)) {
    const listed = options.map(({ value, label }) => `${value} "${label}"`).join(", ");
    throw new Error(`${testid} has no option with ${field} "${wanted}" (options: ${listed})`);
  }
  await select.selectOption(option);
}

export function playwrightPage(
  page: Page,
  { optionWaitMs = defaultOptionWaitMs }: { optionWaitMs?: number } = {},
): DrivePage {
  return {
    click: (testid) => page.getByTestId(testid).click(),
    rightClick: (testid) => page.getByTestId(testid).click({ button: "right" }),
    clickAt: (testid, position) => page.getByTestId(testid).click({ position }),
    select: (testid, option) => selectOption(page, testid, option, optionWaitMs),
    waitFor: (testid, timeoutMs) => page.getByTestId(testid).waitFor({ timeout: timeoutMs }),
    type: (testid, text) => page.getByTestId(testid).fill(text),
    waitForText: (text, timeoutMs) => page.getByText(text).first().waitFor({ timeout: timeoutMs }),
    drag: async (from, to, toPosition) => {
      await page.getByTestId(from).scrollIntoViewIfNeeded();
      await page.getByTestId(to).scrollIntoViewIfNeeded();
      const start = await boxOf(page, from);
      const end = await boxOf(page, to);
      const target =
        toPosition === undefined
          ? { x: end.x + end.width / 2, y: end.y + end.height / 2 }
          : { x: Math.round(end.x + toPosition.x), y: Math.round(end.y + toPosition.y) };
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
      await page.mouse.down();
      await page.mouse.move(target.x, target.y, { steps: 10 });
      await page.mouse.up();
    },
    press: (key) => page.keyboard.press(key),
    screenshot: async (path) => {
      await page.screenshot({ path });
    },
    ariaSnapshot: async () =>
      `# title: ${await page.title()}\n${await page.locator("body").ariaSnapshot()}\n`,
  };
}

const openCanvasWaitMs = 30_000;

export async function openCanvas(
  page: DrivePage,
  { flowId }: { flowId?: string | undefined },
): Promise<void> {
  const opener = flowId === undefined ? pageTestIds.create : pageTestIds.blueprintOpen(flowId);
  if (flowId === undefined) await page.waitForText("No blueprints yet", openCanvasWaitMs);
  else await page.waitFor(opener, openCanvasWaitMs);
  await page.click(opener);
  await page.waitFor(controlTestIds.save, openCanvasWaitMs);
}

export function latestFlowId(home: string): string | undefined {
  let db: Database.Database;
  try {
    db = new Database(join(home, "flowdeck.db"), { readonly: true, fileMustExist: true });
  } catch {
    return undefined;
  }
  try {
    const lastSaved = db
      .prepare(
        `SELECT flow_id FROM flow_versions
          WHERE flow_id IN (SELECT id FROM flows WHERE deleted_at IS NULL)
          ORDER BY rowid DESC LIMIT 1`,
      )
      .pluck()
      .get() as string | undefined;
    const lastCreated = () =>
      db
        .prepare(
          `SELECT id FROM flows WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .pluck()
        .get() as string | undefined;
    return lastSaved ?? lastCreated();
  } finally {
    db.close();
  }
}

export interface DriveProcess {
  readonly pid?: number | undefined;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  once(event: "exit", listener: () => void): unknown;
}

export interface DriveApp {
  process(): DriveProcess;
  firstWindow(): Promise<Page>;
  evaluate<R>(fn: (electron: typeof Electron) => R | Promise<R>): Promise<R>;
  evaluate<R, Arg>(
    fn: (electron: typeof Electron, arg: Arg) => R | Promise<R>,
    arg: Arg,
  ): Promise<R>;
}

export type ColorScheme = "light" | "dark";

export type Launch = (
  home: string,
  colorScheme?: ColorScheme,
  env?: Readonly<Record<string, string>>,
) => Promise<DriveApp>;

export interface LaunchedApp {
  app: DriveApp;
  window: Page;
  close(): Promise<void>;
}

const hasExited = (proc: DriveProcess) => proc.exitCode !== null || proc.signalCode !== null;

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
};

const pollMs = 25;
const defaultExitGraceMs = 10_000;

async function waitUntil(
  done: () => boolean | Promise<boolean>,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() >= deadline) return false;
    await sleep(pollMs);
  }
  return true;
}

const defaultEngineStopMs = 10_000;

const flushSentinelKey = "flowdeck.drive.flushed";

const storageHolds = async (userData: string, nonce: string): Promise<boolean> => {
  const dir = join(userData, "Local Storage", "leveldb");
  const logs = await readdir(dir).then(
    (names) => names.filter((name) => name.endsWith(".log")),
    () => [],
  );
  for (const name of logs) {
    const bytes = await readFile(join(dir, name)).catch(() => undefined);
    if (bytes?.includes(nonce, 0, "latin1")) return true;
  }
  return false;
};

export async function forceExit(app: DriveApp, options: { timeoutMs?: number } = {}) {
  const timeoutMs = options.timeoutMs ?? defaultEngineStopMs;
  const proc = app.process();
  if (hasExited(proc)) return;
  let exited = false;
  proc.once("exit", () => {
    exited = true;
  });
  const appExited = () => exited || hasExited(proc);
  const evaluateUnlessGone = async <R>(evaluate: () => Promise<R>): Promise<R | undefined> => {
    try {
      return await evaluate();
    } catch (error) {
      if (await waitUntil(appExited, Math.min(timeoutMs, 1000))) return undefined;
      throw error;
    }
  };
  const pids = await evaluateUnlessGone(() =>
    app.evaluate(({ app: electronApp }) => {
      const engines = electronApp
        .getAppMetrics()
        .filter(
          (metric) => metric.type === "Utility" && metric.serviceName === "node.mojom.NodeService",
        )
        .map((metric) => metric.pid);
      for (const pid of engines) {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") console.error(error);
        }
      }
      return engines;
    }),
  );
  if (pids === undefined) return;
  const survivors = () => pids.filter(isRunning);
  await waitUntil(() => survivors().length === 0, timeoutMs);
  const outlived = survivors();
  if (!appExited()) {
    const { pid } = proc;
    if (pid === undefined) throw new Error("the app has no pid");
    const nonce = randomUUID();
    const flushed = await evaluateUnlessGone(() =>
      app.evaluate(
        async ({ app: electronApp, BrowserWindow, session }, sentinel) => {
          const marked = await Promise.all(
            BrowserWindow.getAllWindows().map((window) =>
              Promise.race([
                window.webContents
                  .executeJavaScript(
                    `localStorage.setItem(${JSON.stringify(sentinel.key)}, ${JSON.stringify(sentinel.nonce)})`,
                  )
                  .then(
                    () => true,
                    () => false,
                  ),
                new Promise<boolean>((resolve) =>
                  setTimeout(() => resolve(false), sentinel.timeoutMs),
                ),
              ]),
            ),
          );
          session.defaultSession.flushStorageData();
          return { userData: electronApp.getPath("userData"), marked: marked.includes(true) };
        },
        { key: flushSentinelKey, nonce, timeoutMs },
      ),
    );
    if (flushed !== undefined) {
      const onDisk =
        !flushed.marked ||
        (await waitUntil(() => storageHolds(flushed.userData, nonce), timeoutMs));
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      if (!(await waitUntil(appExited, timeoutMs))) {
        throw new Error(`the app did not exit within ${timeoutMs} ms`);
      }
      if (!onDisk) throw new Error(`storage did not reach disk within ${timeoutMs} ms`);
    }
  }
  if (outlived.length > 0) {
    throw new Error(`engine process ${outlived.join(", ")} outlived the app`);
  }
}

export const userDataFlag = (home: string) => `--user-data-dir=${join(home, "user-data")}`;

const launchElectron: Launch = (home, colorScheme, env = {}) =>
  _electron.launch({
    args: [...testDisplayFlags, userDataFlag(home), "."],
    cwd: repoRoot,
    env: { ...withWindowMode(process.env), ...env, FLOWDECK_HOME: home },
    ...(colorScheme && { colorScheme }),
  });

export type LaunchOptions = {
  home: string;
  logPath: string;
  launch?: Launch;
  colorScheme?: ColorScheme;
  env?: Readonly<Record<string, string>>;
};

export async function launchApp(options: LaunchOptions): Promise<LaunchedApp> {
  const launched = await (options.launch ?? launchElectron)(
    options.home,
    options.colorScheme,
    options.env,
  );
  const proc = launched.process();
  const app: DriveApp = {
    process: () => proc,
    firstWindow: () => launched.firstWindow(),
    evaluate: <R, Arg>(fn: (electron: typeof Electron, arg: Arg) => R | Promise<R>, arg?: Arg) =>
      launched.evaluate(fn, arg as Arg),
  };
  const log = createWriteStream(options.logPath, { flags: "a" });
  proc.stdout?.pipe(log, { end: false });
  proc.stderr?.pipe(log, { end: false });
  let closing = false;
  proc.once("exit", () => {
    if (closing) return;
    log.write(
      `exit code=${proc.exitCode} signal=${proc.signalCode} at=${new Date().toISOString()}\n`,
    );
  });
  const close = async () => {
    closing = true;
    try {
      await forceExit(app);
    } finally {
      log.end();
      await finished(log);
    }
  };
  try {
    return { app, window: await app.firstWindow(), close };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

export async function launchOnCanvas(options: LaunchOptions): Promise<LaunchedApp> {
  const flowId = latestFlowId(options.home);
  const launched = await launchApp(options);
  try {
    await openCanvas(playwrightPage(launched.window), { flowId });
  } catch (error) {
    await launched.close().catch(() => undefined);
    throw error;
  }
  return launched;
}

async function windowClosed(
  window: Page,
  requestClose: () => Promise<unknown>,
  timeoutMs = defaultWaitMs,
): Promise<boolean> {
  if (window.isClosed()) return true;
  const closed = window.waitForEvent("close", { timeout: timeoutMs }).then(() => true);
  const prompted = window
    .getByTestId("close-save")
    .or(window.getByTestId(pageTestIds.runQuitDialog))
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(() => false);
  const settled = Promise.any([closed, prompted]).catch(() => {
    throw new Error(`the window neither closed nor showed a close prompt within ${timeoutMs} ms`);
  });
  const [, isClosed] = await Promise.all([requestClose(), settled]);
  return isClosed;
}

export async function resolveHome(
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ home: string; keep: boolean }> {
  const own = env.FLOWDECK_HOME;
  if (own !== undefined && own !== "") return { home: own, keep: true };
  return { home: await mkdtemp(join(tmpdir(), "fd-drive-home-")), keep: false };
}

export async function drive(
  steps: readonly Step[],
  options: {
    outDir: string;
    home: string;
    launch?: Launch;
    keepHome?: boolean;
    exitGraceMs?: number;
    onCanvas?: boolean;
  },
): Promise<void> {
  let launched: LaunchedApp | undefined;
  let claudeEnv: Readonly<Record<string, string>> = {};
  let closeRequested = false;
  const shutDown = async (app: LaunchedApp | undefined) => {
    if (app === undefined) return;
    if (closeRequested) {
      const proc = app.app.process();
      await waitUntil(() => hasExited(proc), options.exitGraceMs ?? defaultExitGraceMs);
    }
    await app.close();
  };
  const launch = async () => {
    closeRequested = false;
    launched = await (options.onCanvas === true ? launchOnCanvas : launchApp)({
      home: options.home,
      logPath: join(options.outDir, "app.log"),
      env: claudeEnv,
      ...(options.launch && { launch: options.launch }),
    });
    process.stdout.write(`app pid: ${launched.app.process().pid}\n`);
    return launched;
  };
  const session: DriveSession = {
    closeWindow: async () => {
      closeRequested = true;
      if (launched === undefined) return true;
      const { app } = launched;
      return windowClosed(launched.window, () =>
        app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0]?.close();
        }),
      );
    },
    relaunch: async () => {
      const previous = launched;
      launched = undefined;
      await shutDown(previous);
      return playwrightPage((await launch()).window);
    },
    resizeWindow: async (width, height) => {
      await launched?.app.evaluate(
        ({ BrowserWindow }, size) => {
          BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height);
        },
        { width, height },
      );
    },
  };
  const cleanUp = async () => {
    try {
      await shutDown(launched);
    } finally {
      if (options.keepHome !== true) await rm(options.home, { recursive: true, force: true });
    }
  };
  try {
    claudeEnv = (await makeTempClaudeConfig({ root: options.home })).env;
    const first = await launch();
    await runSteps(steps, playwrightPage(first.window), { outDir: options.outDir, app: session });
  } catch (error) {
    await cleanUp().catch(() => undefined);
    throw error;
  }
  await cleanUp();
}

function parseArgs(argv: readonly string[]): { stepsPath: string; outDir: string | undefined } {
  const [stepsPath, ...rest] = argv;
  if (stepsPath === undefined) throw new Error("usage: drive <steps.json> [--out <dir>]");
  const outFlag = rest.indexOf("--out");
  return { stepsPath, outDir: outFlag === -1 ? undefined : rest[outFlag + 1] };
}

async function main(): Promise<void> {
  const { stepsPath, outDir: outArg } = parseArgs(process.argv.slice(2));
  const steps = parseSteps(await readFile(stepsPath, "utf8"));
  const outDir = outArg ?? (await mkdtemp(join(tmpdir(), "fd-drive-")));
  await mkdir(outDir, { recursive: true });
  const { home, keep } = await resolveHome(process.env);
  process.stdout.write(`evidence: ${outDir}\nhome: ${home}\n`);
  await drive(steps, { outDir, home, keepHome: keep, onCanvas: true });
}

export function reportFailure(
  error: unknown,
  io: { write(text: string): unknown; exit(code: number): unknown } = {
    write: (text) => process.stderr.write(text),
    exit: (code) => process.exit(code),
  },
): void {
  io.write(`drive failed: ${messageOf(error)}\n`);
  io.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => reportFailure(error));
}
