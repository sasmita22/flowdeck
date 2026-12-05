import { describe, expect, it } from "vitest";
import { buildIdentityFile } from "../../../src/core/compiler/build-identity.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import { flowDataPath, type FlowData } from "../../../src/core/compiler/flow-data.js";
import { nodeMarker } from "../../../src/core/run/agent-calls.js";
import {
  eventLine,
  loopRoundLine,
  resumeCommand,
  runFolder,
  type RunState,
} from "../../../src/core/run/run-folder.js";
import {
  isOldWorkspace,
  listBuildSummaries,
  listRunSummaries,
  parseRunId,
  readRunDetail,
  runningRunOf,
} from "../../../src/core/run/workspace-reader.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";

const home = "/fd-home";
const firstId = "0f3a9c2e-1111-2222-3333-444455556666";
const secondId = "7b1d44aa-1111-2222-3333-444455556666";
const oldId = "9c2e0f3a-1111-2222-3333-444455556666";
const ws = (id: string) => `${home}/workspaces/${id}`;

const containers = (id: string) => [
  {
    container: "main",
    repo: "/work/carousell-web",
    base: "main",
    branch: "flowdeck/fix-login",
    branchCreated: true,
    worktree: `${ws(id)}/main`,
  },
];

const identity = (id: string, name: string, createdAt: number) =>
  canonicalJson({ name, createdAt, containers: containers(id) });

const agentStep = (node: string) => ({
  node,
  type: "agent",
  label: `Step ${node}`,
  container: "main",
  parent: null,
  next: [],
});

const flowData: FlowData = {
  start: ["main"],
  containers: [{ slug: "main", kind: "session", worktree: "main", next: ["stop"] }],
  steps: [
    agentStep("a-failed"),
    agentStep("a-done"),
    agentStep("a-next"),
    agentStep("a-waiting"),
    agentStep("a-retry"),
    { ...agentStep("g1"), type: "gate" },
  ],
  loops: [],
  retries: 2,
};

const runState = (overrides: Partial<RunState> = {}): RunState => ({
  ticket: "FD-1",
  brief: "Fix FD-1 login",
  repo: "/work/carousell-web",
  branch: "flowdeck/fix-login",
  worktree: `${ws(firstId)}/main`,
  step: "a-done",
  sessionName: "fd-run-1",
  sessionId: "claude-session-1",
  status: "running",
  frontier: ["a-next", "a-retry", "a-failed"],
  branches: { main: "flowdeck/fix-login" },
  retries: {},
  failed: "a-failed",
  ...overrides,
});

const agentCall = (event: string, node: string) => ({
  hook_event_name: event,
  session_id: "claude-session-1",
  tool_name: "Agent",
  tool_input: { prompt: `${nodeMarker(node)}\nDo the step.` },
});

const goodEvents = [
  { payload: agentCall("PostToolUse", "a-failed"), at: "2026-12-03T10:00:00.000Z" },
  { payload: agentCall("PreToolUse", "a-done"), at: "2026-12-03T10:00:01.000Z" },
  { payload: agentCall("PostToolUse", "a-done"), at: "2026-12-03T10:00:02.000Z" },
  { payload: agentCall("PostToolUse", "a-retry"), at: "2026-12-03T10:00:03.000Z" },
  { payload: agentCall("PostToolUseFailure", "a-retry"), at: "2026-12-03T10:00:04.000Z" },
  { payload: agentCall("PreToolUse", "a-next"), at: "2026-12-03T10:00:05.000Z" },
];

const tornLine = eventLine(
  agentCall("PostToolUse", "a-waiting"),
  "2026-12-03T10:00:06.000Z",
).trimEnd();

const eventsFile = [
  eventLine(goodEvents[0]?.payload ?? {}, goodEvents[0]?.at ?? ""),
  "this is not json\n",
  ...goodEvents.slice(1).map(({ payload, at }) => eventLine(payload, at)),
  tornLine,
].join("");

const state = (id: string, name: string) => `${runFolder(ws(id), name)}/state.json`;

const seeded = () =>
  new FakeFileSystem({
    [`${ws(firstId)}/${buildIdentityFile}`]: identity(firstId, "fix-login", 1700),
    [`${ws(firstId)}/${flowDataPath}`]: canonicalJson(flowData),
    [`${ws(firstId)}/manifest.json`]: "{}",
    [state(firstId, "FD-1")]: canonicalJson(runState()),
    [`${runFolder(ws(firstId), "FD-1")}/events.jsonl`]: eventsFile,
    [state(firstId, "FD-2")]: canonicalJson(
      runState({
        ticket: "FD-2",
        brief: "Fix FD-2",
        status: "done",
        step: "a-next",
        sessionId: null,
        frontier: [],
        failed: null,
      }),
    ),
    [`${runFolder(ws(firstId), "FD-2")}/events.jsonl`]: "",
    [state(firstId, "broken")]: "{ not a state",
    [`${ws(firstId)}/runs/app-handoff/handoff.md`]: "hand over",
    [`${ws(firstId)}/runs/active`]: "FD-1",
    [`${ws(secondId)}/${buildIdentityFile}`]: identity(secondId, "add-search", 1800),
    [`${ws(secondId)}/${flowDataPath}`]: canonicalJson(flowData),
    [state(secondId, "search-1")]: canonicalJson(
      runState({ ticket: "search-1", brief: "add search", status: "stopped", step: null }),
    ),
    [`${ws(oldId)}/manifest.json`]: "{}",
    [`${ws("no-flow")}/${buildIdentityFile}`]: identity("no-flow", "no-flow", 1900),
    [`${ws("bad-identity")}/${buildIdentityFile}`]: "{ not json",
    [`${ws("bad-identity")}/${flowDataPath}`]: canonicalJson(flowData),
    [`${ws("wrong-identity")}/${buildIdentityFile}`]: canonicalJson({ name: "x" }),
    [`${ws("wrong-identity")}/${flowDataPath}`]: canonicalJson(flowData),
  });

const byId = <T extends { id: string }>(items: readonly T[]) =>
  [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

describe("listBuildSummaries", () => {
  it("lists one build per workspace holding a valid build.json and flow.json, skipping the rest", async () => {
    const builds = await listBuildSummaries(seeded(), home);

    expect(byId(builds)).toEqual([
      expect.objectContaining({
        id: firstId,
        name: "fix-login",
        createdAt: 1700,
        containers: containers(firstId),
      }),
      expect.objectContaining({
        id: secondId,
        name: "add-search",
        createdAt: 1800,
        containers: containers(secondId),
      }),
    ]);
  });

  it("lists nothing, without throwing, when there is no workspaces folder", async () => {
    expect(await listBuildSummaries(new FakeFileSystem(), home)).toEqual([]);
  });
});

describe("listRunSummaries", () => {
  it("lists one run per parsable runs/<name>/state.json under its workspace's build", async () => {
    const runs = await listRunSummaries(seeded(), home);

    expect(byId(runs)).toEqual([
      expect.objectContaining({
        id: `${firstId}/FD-1`,
        buildName: "fix-login",
        ticket: "FD-1",
        status: "running",
        step: "a-done",
      }),
      expect.objectContaining({
        id: `${firstId}/FD-2`,
        buildName: "fix-login",
        ticket: "FD-2",
        status: "done",
        step: "a-next",
      }),
      expect.objectContaining({
        id: `${secondId}/search-1`,
        buildName: "add-search",
        ticket: "search-1",
        status: "stopped",
        step: null,
      }),
    ]);
  });

  it("lists nothing, without throwing, when there is no workspaces folder", async () => {
    expect(await listRunSummaries(new FakeFileSystem(), home)).toEqual([]);
  });
});

describe("readRunDetail", () => {
  it("reads status, brief, session, resume command and the parsed full event lines", async () => {
    const detail = await readRunDetail(seeded(), home, `${firstId}/FD-1`);

    expect(detail).toEqual(
      expect.objectContaining({
        status: "running",
        brief: "Fix FD-1 login",
        sessionId: "claude-session-1",
        resumeCommand: resumeCommand(ws(firstId), "claude-session-1"),
        events: goodEvents.map(({ payload, at }) => ({
          at,
          event: payload.hook_event_name,
          sessionId: "claude-session-1",
          payload,
        })),
      }),
    );
  });

  it("gives each Agent step of flow.json its state: failed, done, next or waiting", async () => {
    const detail = await readRunDetail(seeded(), home, `${firstId}/FD-1`);

    expect(detail?.steps.map(({ node, state }) => ({ node, state }))).toEqual([
      { node: "a-failed", state: "failed" },
      { node: "a-done", state: "done" },
      { node: "a-next", state: "next" },
      { node: "a-waiting", state: "waiting" },
      { node: "a-retry", state: "next" },
    ]);
  });

  it.each(["stopped", "failed"] as const)(
    "shows a %s run's frontier steps as waiting, never next",
    async (status) => {
      const fs = seeded();
      await fs.writeFile(state(firstId, "FD-1"), canonicalJson(runState({ status })));

      const detail = await readRunDetail(fs, home, `${firstId}/FD-1`);

      expect(detail?.steps.map(({ node, state }) => ({ node, state }))).toEqual([
        { node: "a-failed", state: "failed" },
        { node: "a-done", state: "done" },
        { node: "a-next", state: "waiting" },
        { node: "a-waiting", state: "waiting" },
        { node: "a-retry", state: "waiting" },
      ]);
    },
  );

  it("has no resume command for a run with no session yet", async () => {
    const detail = await readRunDetail(seeded(), home, `${firstId}/FD-2`);

    expect(detail).toEqual(
      expect.objectContaining({
        status: "done",
        sessionId: null,
        resumeCommand: null,
        events: [],
      }),
    );
  });

  describe("the run's container sessions", () => {
    const statesPath = `${runFolder(ws(firstId), "FD-1")}/session-states`;

    it("lists each session of runs/<ticket>/session-states in file order", async () => {
      const fs = seeded();
      await fs.writeFile(
        statesPath,
        "fd-b1-web running\nfd-b1-ios not-started\nfd-b1-android done\n",
      );

      const detail = await readRunDetail(fs, home, `${firstId}/FD-1`);

      expect(detail?.sessions).toEqual([
        { name: "fd-b1-web", state: "running" },
        { name: "fd-b1-ios", state: "not-started" },
        { name: "fd-b1-android", state: "done" },
      ]);
    });

    it("skips a malformed line and keeps the rest", async () => {
      const fs = seeded();
      await fs.writeFile(
        statesPath,
        "fd-b1-web running\nweb running\nfd-b1-ios sleeping\nfd-b1-android failed extra\n\nfd-b1-mac failed\n",
      );

      const detail = await readRunDetail(fs, home, `${firstId}/FD-1`);

      expect(detail?.sessions).toEqual([
        { name: "fd-b1-web", state: "running" },
        { name: "fd-b1-mac", state: "failed" },
      ]);
    });

    it("lists no session for a run without the file and a state.json without sessions, and reads the rest as before", async () => {
      const fs = seeded();
      const before = await readRunDetail(fs, home, `${firstId}/FD-1`);

      expect(before?.sessions).toEqual([]);
      expect(before?.status).toBe("running");
      expect(before?.steps).toHaveLength(5);
      expect(before?.events).toHaveLength(goodEvents.length);
    });
  });
});

describe("readRunDetail of runs written before Loop rounds and Gate-only container sessions", () => {
  const runDir = runFolder(ws(firstId), "FD-1");
  const fiveSteps = [
    { node: "a-failed", state: "failed" },
    { node: "a-done", state: "done" },
    { node: "a-next", state: "next" },
    { node: "a-waiting", state: "waiting" },
    { node: "a-retry", state: "next" },
  ];
  const stepsOf = (detail: Awaited<ReturnType<typeof readRunDetail>>) =>
    detail?.steps.map(({ node, state }) => ({ node, state }));

  it("reads a run whose frontier holds Agent ids only and whose Gate-only container shows done, as before", async () => {
    const fs = seeded();
    await fs.writeFile(
      `${ws(firstId)}/${flowDataPath}`,
      canonicalJson({
        ...flowData,
        containers: [
          ...flowData.containers,
          { slug: "gates", kind: "session", worktree: "gates", next: ["stop"] },
        ],
        steps: [...flowData.steps, { ...agentStep("gates-ask"), type: "gate", container: "gates" }],
      }),
    );
    await fs.writeFile(`${runDir}/session-states`, "fd-b1-main running\nfd-b1-gates done\n");

    const detail = await readRunDetail(fs, home, `${firstId}/FD-1`);

    expect(stepsOf(detail)).toEqual(fiveSteps);
    expect(detail?.sessions).toEqual([
      { name: "fd-b1-main", state: "running" },
      { name: "fd-b1-gates", state: "done" },
    ]);
    expect(detail?.events).toHaveLength(goodEvents.length);
  });

  it("lists a LoopRound line among the events and leaves the steps as they were", async () => {
    const fs = seeded();
    const round = loopRoundLine("2026-12-03T10:00:07.000Z", "claude-session-1", "l", "continue");
    await fs.writeFile(
      `${runDir}/events.jsonl`,
      `${eventsFile.slice(0, -tornLine.length)}${JSON.stringify(round)}\n${tornLine}`,
    );

    const detail = await readRunDetail(fs, home, `${firstId}/FD-1`);

    expect(detail?.events.at(-1)).toEqual(round);
    expect(detail?.events.at(-1)?.event).toBe("LoopRound");
    expect(stepsOf(detail)).toEqual(fiveSteps);
  });
});

describe("parseRunId", () => {
  it("splits a run id at its first slash into workspace id and run name", () => {
    expect(parseRunId(`${firstId}/FD-12`)).toEqual({ workspaceId: firstId, name: "FD-12" });
  });

  it.each([
    [`${firstId}/../x`, "a run name that climbs out"],
    [`${firstId}/a/b`, "a run name with a slash"],
    [`${firstId}/active`, "a reserved run name"],
    [`/FD-12`, "an empty workspace id"],
    [`${firstId}/`, "an empty run name"],
    [`${firstId}`, "no slash"],
    [`../FD-12`, "a workspace id that climbs out"],
    [`./FD-12`, "a workspace id that is the workspaces folder"],
  ])("refuses %s (%s)", (runId) => {
    expect(parseRunId(runId)).toBeUndefined();
  });
});

describe("runningRunOf", () => {
  it("names the workspace's running run", async () => {
    expect(await runningRunOf(seeded(), home, firstId)).toBe("FD-1");
  });

  it("is undefined when no run of the workspace is running, or it has no runs", async () => {
    expect(await runningRunOf(seeded(), home, secondId)).toBeUndefined();
    expect(await runningRunOf(seeded(), home, oldId)).toBeUndefined();
  });
});

describe("isOldWorkspace", () => {
  it("is true for a workspace without flow.json and false for one with it", async () => {
    expect(await isOldWorkspace(seeded(), home, oldId)).toBe(true);
    expect(await isOldWorkspace(seeded(), home, firstId)).toBe(false);
  });
});
