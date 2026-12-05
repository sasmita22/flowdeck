import { expect, type Page } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceDir } from "../src/core/compiler/build.js";
import {
  buildIdentityFile,
  buildIdentitySchema,
  type BuildIdentity,
} from "../src/core/compiler/build-identity.js";
import { flowDataPath, flowDataSchema } from "../src/core/compiler/flow-data.js";
import {
  activeRunPath,
  runFolder,
  sessionStatesFile,
  type RunState,
} from "../src/core/run/run-folder.js";
import { buildDialogTestIds, controlTestIds, pageTestIds } from "../src/app/renderer/test-ids.js";

export type BuildValues = Record<string, string | boolean>;

export const buildIdentityOf = (home: string, id: string): BuildIdentity | undefined => {
  const path = join(workspaceDir(home, id), buildIdentityFile);
  return existsSync(path)
    ? buildIdentitySchema.parse(JSON.parse(readFileSync(path, "utf8")))
    : undefined;
};

export const builtIdsNamed = (home: string, name: string): string[] => {
  const workspaces = join(home, "workspaces");
  if (!existsSync(workspaces)) return [];
  return readdirSync(workspaces).filter(
    (id) =>
      buildIdentityOf(home, id)?.name === name &&
      existsSync(join(workspaceDir(home, id), flowDataPath)),
  );
};

export const builtIdNamed = (home: string, name: string): string | undefined =>
  builtIdsNamed(home, name)[0];

export const buildIdNamed = (home: string, name: string): string => {
  const id = builtIdNamed(home, name);
  if (id === undefined) throw new Error(`no build named ${name} was recorded`);
  return id;
};

export const workspaceRunId = (workspaceId: string, name: string): string =>
  `${workspaceId}/${name}`;

export const agentStepsOf = (home: string, workspaceId: string): string[] =>
  flowDataSchema
    .parse(JSON.parse(readFileSync(join(workspaceDir(home, workspaceId), flowDataPath), "utf8")))
    .steps.filter((step) => step.type === "agent")
    .map((step) => step.node);

export const agentOutcome = (node: string, at: string): Record<string, unknown> => ({
  at,
  event: "PostToolUse",
  sessionId: "s-e2e",
  payload: {
    hook_event_name: "PostToolUse",
    tool_name: "Agent",
    tool_input: { prompt: `NODE ${node}\nGo` },
  },
});

export function writeRunFolder(
  home: string,
  workspaceId: string,
  name: string,
  {
    state,
    events = [],
    sessionStates,
  }: { state: Partial<RunState>; events?: readonly object[]; sessionStates?: string },
): string {
  const ws = workspaceDir(home, workspaceId);
  const folder = runFolder(ws, name);
  mkdirSync(folder, { recursive: true });
  const full: RunState = {
    ticket: name,
    brief: `${name} brief`,
    repo: "",
    branch: "",
    worktree: ws,
    step: null,
    sessionName: null,
    sessionId: null,
    status: "running",
    frontier: [],
    branches: {},
    retries: {},
    failed: null,
    ...state,
  };
  writeFileSync(join(folder, "state.json"), `${JSON.stringify(full, null, 2)}\n`);
  writeFileSync(
    join(folder, "events.jsonl"),
    events.map((event) => `${JSON.stringify(event)}\n`).join(""),
  );
  if (sessionStates !== undefined) writeFileSync(join(folder, sessionStatesFile), sessionStates);
  if (full.status === "running") writeFileSync(activeRunPath(ws), name);
  return workspaceRunId(workspaceId, name);
}

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export async function buildOnCanvas(
  window: Page,
  home: string,
  name: string,
  values: BuildValues = {},
): Promise<string> {
  await window.getByTestId(controlTestIds.build).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeVisible();
  await window.getByTestId(buildDialogTestIds.name).fill(name);
  const branchNew = window.getByTestId(buildDialogTestIds.branchNew);
  if ((await branchNew.count()) > 0) await branchNew.click();
  await expect(window.getByTestId(buildDialogTestIds.branchName)).toHaveValue(
    new RegExp(`^flowdeck/${escaped(name)}(-\\d+)?$`),
  );
  for (const [variable, value] of Object.entries(values)) {
    const field = window.getByTestId(buildDialogTestIds.variable(variable));
    if (typeof value === "boolean") await field.setChecked(value);
    else await field.fill(value);
  }
  await window.getByTestId(buildDialogTestIds.confirm).click();
  await expect(window.getByTestId(buildDialogTestIds.dialog)).toBeHidden();
  return waitForBuilt(window, home, name);
}

export const buildWorktreePaths = (home: string, buildId: string): string[] =>
  (buildIdentityOf(home, buildId)?.containers ?? []).map(({ worktree }) => worktree);

export async function waitForBuilt(window: Page, home: string, name: string): Promise<string> {
  await expect.poll(() => builtIdNamed(home, name), { timeout: 20_000 }).toBeDefined();
  const buildId = buildIdNamed(home, name);
  await window.getByTestId("menu-builds").click();
  await expect(window.getByTestId(pageTestIds.buildCard(buildId))).toBeVisible({
    timeout: 20_000,
  });
  await window.getByTestId(pageTestIds.buildOpen(buildId)).click();
  await expect(window.getByTestId(pageTestIds.buildRuns)).toBeVisible();
  return buildId;
}
