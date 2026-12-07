import { randomUUID } from "node:crypto";
import { dirname, join, normalize, relative, sep } from "node:path";
import { z } from "zod";
import { writeSessionMcpConfig } from "../../adapters/claude/claude-connectors.js";
import { workspaceDir, type BuildResult } from "../../core/compiler/build.js";
import { newBuildSessionName } from "../../core/compiler/build-session.js";
import {
  blueprintSessionFolder,
  blueprintSessionName,
  blueprintSessionSettings,
  blueprintSocketPath,
  githubMcpServer,
} from "../../core/compiler/blueprint-session.js";
import { buildAnswerSchema, type BuildAnswer } from "../../core/compiler/build-report.js";
import {
  buildInputsSchema,
  buildResumeOf,
  questionRule,
  resumeRequest,
  runBuild as runStagedBuild,
  startBuild,
  type BuildFlowDeps,
  type BuildOrigin,
  type BuildRequest,
  type BuildResume,
} from "../../core/compiler/build-version.js";
import { hookCommand, shellQuote } from "../../core/compiler/hook-settings.js";
import { flowDataPath, flowDataSchema, type FlowData } from "../../core/compiler/flow-data.js";
import { manifestFiles } from "../../core/compiler/record.js";
import { plainProblems, type Problem } from "../../core/compiler/problems.js";
import { diagnoseConnectors, type DoctorReport } from "../../core/doctor/connectors.js";
import { latestLibraries, type LoadedFlow, type OpenedFlow } from "../../core/flow/flow-store.js";
import { expandLibraries, LibraryError } from "../../core/flow/libraries.js";
import { BuildConfig, parseFlow, type Flow } from "../../core/flow/schema.js";
import {
  progressOf,
  type BuildEvent,
  type BuildOutcome,
  type BuildSessionEvent,
  type PendingBuild,
  type StoredBuildEvent,
} from "../../core/run/build-progress.js";
import { costOf, type UsageReader } from "../../core/run/budget.js";
import {
  buildSessionGoneReason,
  defaultAlivePollMs,
  whenSessionGone,
} from "../../adapters/claude/claude-build-agents.js";
import { runSocketPath } from "../../core/run/session-types.js";
import {
  deleteWorkspace,
  isInside,
  teardownWorkspace,
  worktreePreview,
  type DeleteBuildResult,
} from "../../core/run/delete-build.js";
import { type TranscriptTurn } from "../../core/run/resume.js";
import { turnFailure, type TurnEvents } from "../../core/run/turns.js";
import type { StepText } from "../../core/run/build-progress.js";
import {
  buildEntriesSchema,
  buildProjectSchema,
  buildTreeSchema,
  pendingBuildTreeSchema,
  snapshotKeySchema,
  type BuildEntry,
  type BuildFileContent,
  type BuildProject,
  type BuildTree,
  type PendingBuildTree,
  type BuildVersionResult,
  type WorkspaceBuildSummary,
} from "../../core/run/listing.js";
import { repoFolder, type RunWorktree } from "../../core/run/workspace.js";
import {
  activeRun as activeWorkspaceRun,
  activeRunPath,
  runFolder as workspaceRunFolder,
  runStateSchema,
  stopRun as stopWorkspaceRun,
} from "../../core/run/run-folder.js";
import {
  listBuildSummaries,
  listRunSummaries,
  parseRunId,
  readRunDetail,
  runningRunOf,
} from "../../core/run/workspace-reader.js";
import type { BlueprintSessions } from "../../ports/blueprint-sessions.js";
import type { BuildProgressStore } from "../../ports/build-progress-store.js";
import type { GithubTokenSource } from "../../ports/github-token.js";
import type {
  BuildAgents,
  BuildAgentsOpenSpec,
  BuildTurnResult,
} from "../../ports/build-agents.js";
import type { ConnectorSource } from "../../ports/connector-source.js";
import type { FileSystem } from "../../ports/file-system.js";
import type { FlowStore, SaveFlowResult, SavedFlowRef } from "../../ports/flow-store.js";
import type { GitState } from "../../ports/git-state.js";
import type { PullRequests } from "../../ports/pull-requests.js";
import type { RunFollower } from "../../ports/run-follower.js";
import type { RunLock } from "../../ports/run-lock.js";
import { sweepOldWorkspaces, sweepsOldWorkspaces } from "./old-workspace-sweep.js";
import type { Worktree, WorktreeCheckout } from "../../ports/worktree.js";
import { createBuildActivity } from "./activity-tracker.js";
import type { PreparedHooks } from "./hooks.js";
import type {
  AssistantReadBuild,
  BlueprintSessionStarted,
  BuildVersionStarted,
  EnginePush,
  EngineRequest,
  EngineResponse,
  StepFullText,
  StoreOpenResult,
} from "./protocol.js";

export type EngineStores = {
  flows: FlowStore;
  migrations?: { applied: readonly string[]; existedBefore: boolean };
};

const isCleanStart = (migration: string): boolean => migration.endsWith("clean_start");

const cleanStartFolders = ["workspaces", "runs", "build-sessions", "worktrees"];

export type EngineHandlerOptions = {
  version: string;
  openStores: () => EngineStores;
  buildProgress: BuildProgressStore;
  home: string;
  publish: (push: EnginePush) => void;
  prepareHooks: () => PreparedHooks;
  buildAgents: BuildAgents;
  kit: () => Promise<{ dir: string; version: string }>;
  runLogScript: string;
  workspaceRunScript: string;
  fs: FileSystem;
  connectors: ConnectorSource;
  run: {
    now: () => number;
    startEvents(socketPath: string): Promise<{ events: TurnEvents; stop(): Promise<void> }>;
    usage?: UsageReader;
  };
  worktree: Worktree;
  gitState: GitState;
  pullRequests: PullRequests;
  claudeConfig: { projectsDir: string; claudeJson: string };
  runLock: RunLock;
  runFollower: RunFollower;
  transcriptTurns: (claudeSessionId: string) => Promise<TranscriptTurn[]>;
  buildSessionPollMs?: number;
  endSession?: (sessionName: string) => Promise<void>;
  flowdeckSessions?: () => Promise<string[]>;
  sessionSocketPath?: (sessionName: string) => Promise<string | undefined>;
  homeLock?: { acquire(): Promise<boolean> };
  blueprint?:
    | {
        sessions: BlueprintSessions;
        kitDir: string;
        mcpScript: { nodePath: string; scriptPath: string };
        githubToken: GithubTokenSource;
      }
    | undefined;
};

export type EngineHandler = {
  handle(request: EngineRequest): Promise<EngineResponse>;
  reattach(): Promise<void>;
  sweepBlueprintSessions(): Promise<void>;
  startUp(): Promise<void>;
  shutDown(): Promise<void>;
};

type Opened = { kind: "ready"; stores: EngineStores } | { kind: "error"; message: string };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const workspaceInfoPayload = z.object({ buildConfig: BuildConfig });

const buildVersionPayload = buildInputsSchema.omit({ answers: true }).extend({
  flowId: z.string(),
  version: z.number().int(),
  name: z.string(),
});

const rebuildPayload = z.object({
  pendingId: z.string(),
  answers: z.array(buildAnswerSchema).min(1),
});

const keptInputs = z.object({ request: buildInputsSchema });

const buildIdPayload = z.object({ buildId: z.string() });

const buildEntriesPayload = z.object({ buildId: z.string(), path: z.string() });

const assistantReadBuildPayload = z.object({ id: z.string() });

const pendingIdPayload = z.object({ pendingId: z.string() });

const pendingRowPayload = z.object({ id: z.string() });

const repoPayload = z.object({ repo: z.string() });

const savePayload = z.object({
  flowId: z.string().nullable(),
  name: z.string().optional(),
  flow: z.unknown(),
});

const renameFlowPayload = z.object({ flowId: z.string(), name: z.string() });

const pinFlowPayload = z.object({ flowId: z.string(), pinned: z.boolean() });

const openFlowPayload = z.object({ flowId: z.string().optional() });

const expandFlowPayload = z.object({ flow: z.unknown() });

const runIdPayload = z.object({ runId: z.string() });

const buildStepFullTextPayload = z.object({ pendingId: z.string(), entryId: z.number().int() });

const flowIdPayload = z.object({ flowId: z.string() });

type BuiltVersion = BuildVersionStarted | Extract<BuildVersionResult, { kind: "error" }>;

type BuildProgressEntry = Omit<Extract<EnginePush, { push: "build-progress" }>, "push">;

export type { BuildFileContent };

const saveTo = (
  flows: FlowStore,
  flowId: string | null,
  name: string | undefined,
  flow: Flow,
): SavedFlowRef => flows.save(flow, flowId ?? { name: name ?? "Untitled" });

const fullTextOf = (kept: readonly StepText[]): StepFullText =>
  kept.length === 0
    ? { kept: false }
    : { kept: true, texts: Object.fromEntries(kept.map(({ field, text }) => [field, text])) };

const problemText = ({ node, text }: Problem) => (node === undefined ? text : `${node}: ${text}`);

const refusedBuild = (result: Extract<BuildResult, { ok: false }>): BuiltVersion => {
  const problems = plainProblems(result.errors);
  return { kind: "error", message: problems.map(problemText).join("\n"), problems };
};

const keptAnswersOf = (pending: PendingBuild): { answers?: BuildAnswer[] } => {
  const answers = keptInputs.safeParse(pending.origin).data?.request.answers;
  return answers === undefined ? {} : { answers };
};

const progressEntry = (
  pending: PendingBuild,
  progress: Pick<BuildProgressStore, "buildEvents" | "buildSnapshot">,
  buildId?: string,
): BuildProgressEntry => {
  const events = progress.buildEvents(pending.id);
  const snapshot = progress.buildSnapshot({ pendingId: pending.id });
  return {
    pendingId: pending.id,
    name: pending.name,
    flowId: pending.flowId,
    startedAt: pending.startedAt,
    ...(pending.endedAt === undefined ? {} : { endedAt: pending.endedAt }),
    ...(pending.outcome === undefined ? {} : { outcome: pending.outcome }),
    ...(snapshot === null
      ? {}
      : { blueprintName: snapshot.blueprintName, blueprintVersion: snapshot.version }),
    events,
    progress: progressOf(pending, events),
    ...(buildId === undefined ? {} : { buildId }),
  };
};

type BuildContainer = WorkspaceBuildSummary["containers"][number];

const containerWorktree = ({
  repo,
  base,
  branch,
  branchCreated,
  worktree,
}: BuildContainer): RunWorktree => ({ repo, base, branch, create: branchCreated, path: worktree });

const isRepo = (state: { kind: string }) => state.kind === "branch" || state.kind === "detached";

export function createEngineHandler(options: EngineHandlerOptions): EngineHandler {
  const progress = options.buildProgress;
  let opened: Opened | undefined;

  const openStoresOnce = (): Opened => {
    if (opened !== undefined) return opened;
    try {
      opened = { kind: "ready", stores: options.openStores() };
    } catch (error) {
      opened = { kind: "error", message: messageOf(error) };
    }
    return opened;
  };

  const storeStatus = (): StoreOpenResult => {
    const result = openStoresOnce();
    return result.kind === "ready" ? { kind: "ready" } : result;
  };

  const saveFlow = (payload: unknown): SaveFlowResult => {
    const result = openStoresOnce();
    if (result.kind === "error") return result;
    try {
      const { flowId, name, flow } = savePayload.parse(payload);
      const saved = saveTo(result.stores.flows, flowId, name, parseFlow(flow));
      return { kind: "saved", flowId: saved.flowId, version: saved.version };
    } catch (error) {
      return { kind: "error", message: messageOf(error) };
    }
  };

  const buildStops = new Map<string, () => Promise<void>>();

  const buildSessionFolder = (sessionName: string) =>
    join(options.home, "build-sessions", sessionName);

  const buildDeps = async (
    stores: EngineStores,
    hooks: Extract<PreparedHooks, { kind: "ok" }>,
    sessionName: string,
  ): Promise<BuildFlowDeps> => ({
    buildProgress: progress,
    flows: stores.flows,
    fs: options.fs,
    home: options.home,
    gitState: options.gitState,
    worktree: options.worktree,
    newId: randomUUID,
    now: options.run.now,
    agents: options.buildAgents,
    kit: await options.kit(),
    sessionName: () => sessionName,
    newSessionId: randomUUID,
    settingsPath: join(buildSessionFolder(sessionName), "settings.json"),
    guardCommand: [hooks.nodePath, hooks.guardScriptPath].map(shellQuote).join(" "),
    hookCommand: hookCommand(hooks),
    runLogScript: options.runLogScript,
    workspaceRunScript: options.workspaceRunScript,
  });

  const finishBuild = (pending: PendingBuild, outcome: BuildOutcome, built?: string) => {
    buildStops.delete(pending.id);
    const endedAt = progress.pendingBuild(pending.id)?.endedAt;
    options.publish({
      push: "build-progress",
      ...progressEntry(
        { ...pending, ...(endedAt === undefined ? {} : { endedAt }), outcome },
        progress,
        built,
      ),
    });
  };

  const turnStopped = async (
    { sessionName, claudeSessionId }: BuildAgentsOpenSpec,
    turnsSent: number,
  ) => {
    const socket = runSocketPath(options.home, sessionName);
    if (socket.kind === "error") throw new Error(socket.message);
    const started = await options.run.startEvents(socket.path);
    try {
      await new Promise<void>((resolve, reject) => {
        const watch = whenSessionGone(
          () => options.buildAgents.alive(sessionName),
          options.buildSessionPollMs ?? defaultAlivePollMs,
        );
        const unsubscribe = () => {
          unsubscribeStop();
          unsubscribeFailure();
          watch.cancel();
        };
        void watch.gone.then(() => {
          unsubscribe();
          reject(new Error(buildSessionGoneReason));
        });
        const unsubscribeStop = started.events.subscribe("Stop", claudeSessionId, () => {
          unsubscribe();
          resolve();
        });
        const unsubscribeFailure = started.events.subscribe(
          "StopFailure",
          claudeSessionId,
          (event) => {
            unsubscribe();
            reject(turnFailure(event));
          },
        );
        void options.transcriptTurns(claudeSessionId).then(
          (turns) => {
            if (turns.length !== turnsSent || turns.at(-1)?.ended !== true) return;
            unsubscribe();
            resolve();
          },
          () => undefined,
        );
      });
    } finally {
      await started.stop();
    }
  };

  type PendingBuildRun = {
    pending: PendingBuild;
    flow: Flow;
    request: BuildRequest;
    origin: BuildOrigin;
    deps: BuildFlowDeps;
    resume?: BuildResume;
  };

  const runPendingBuild = ({ pending, flow, request, origin, deps, resume }: PendingBuildRun) => {
    const stopping = new AbortController();
    const stopped = () => stopping.signal.aborted;
    let recorded: string | undefined;
    let opened: { sessionName: string; claudeSessionId: string } | undefined;
    let report: unknown;
    let buildId = resume?.session.buildId;
    const buildProgress: BuildFlowDeps["buildProgress"] = {
      startPendingBuild: (build) => deps.buildProgress.startPendingBuild(build),
      appendBuildEvent: (pendingId, event) => deps.buildProgress.appendBuildEvent(pendingId, event),
      findPendingBuildByName: (name) => deps.buildProgress.findPendingBuildByName(name),
      endPendingBuild: (pendingId, end) => {
        report = end.report;
        deps.buildProgress.endPendingBuild(pendingId, end);
      },
    };
    const finish = (outcome: BuildOutcome, built?: string) =>
      finishBuild(report === undefined ? pending : { ...pending, report }, outcome, built);
    const publishProgress = () =>
      options.publish({ push: "build-progress", ...progressEntry(pending, progress) });
    const onEvent = (pendingId: string, event: BuildEvent) => {
      if (event.type === "session") buildId = event.buildId;
      if (event.type === "step" && event.step === 5 && event.status === "done") recorded = buildId;
      if (event.type === "session") {
        options.publish({ push: "session", runId: pendingId, value: event.name });
      }
      publishProgress();
    };
    const recordCost = async (claudeSessionId: string) => {
      const entries = await options.run.usage?.entries(claudeSessionId);
      if (entries === undefined || stopped()) return;
      progress.appendBuildEvent(pending.id, {
        type: "cost",
        inputTokens: entries.reduce((sum, entry) => sum + entry.inputTokens, 0),
        outputTokens: entries.reduce((sum, entry) => sum + entry.outputTokens, 0),
        usd: costOf(entries),
      });
      publishProgress();
    };
    const recordCall = createBuildActivity({
      pendingId: pending.id,
      now: options.run.now,
      activity: progress,
      publish: options.publish,
    });
    const agents: BuildFlowDeps["agents"] = {
      async open(spec) {
        opened = spec;
        await options.buildAgents.open(spec);
        if (spec.attach === true) await turnStopped(spec, resume?.turnsSent ?? 0);
      },
      async turn(name, text, onCall): Promise<BuildTurnResult> {
        const result = await options.buildAgents.turn(
          name,
          text,
          (call, report) => {
            if (stopped()) return;
            recordCall(call, report);
            onCall(call);
          },
          (event) => {
            if (!stopped()) recordCall.step(event);
          },
        );
        if (opened !== undefined) await recordCost(opened.claudeSessionId);
        return result;
      },
      close: (name) => options.buildAgents.close(name),
    };
    const started = { kind: "started" as const, pendingId: pending.id };
    const ended = runStagedBuild(
      started,
      flow,
      request,
      { ...deps, buildProgress, agents, onEvent, signal: stopping.signal },
      origin,
      resume,
    ).then(
      (result) => {
        if (result.ok) return finish("built", result.record.id);
        if (stopped()) return finish("stopped");
        const asked = result.errors.some((error) => error.rule === questionRule);
        return finish(asked ? "needs-you" : "failed");
      },
      (error: unknown) => {
        console.log(`engine: build ${pending.id} error ${messageOf(error)}`);
        if (recorded !== undefined) return finish("built", recorded);
        if (stopped()) {
          finish("stopped");
          throw error;
        }
        if (progress.listPendingBuilds().some((open) => open.id === pending.id)) {
          progress.endPendingBuild(pending.id, { outcome: "failed", endedAt: options.run.now() });
        }
        finish("failed");
      },
    );
    ended.catch((error: unknown) => {
      console.log(`engine: build ${pending.id} finish error ${messageOf(error)}`);
    });
    buildStops.set(pending.id, async () => {
      if (recorded !== undefined) return;
      stopping.abort();
      await ended;
    });
  };

  const startFromSaved = async (
    stores: EngineStores,
    saved: Omit<LoadedFlow, "flowId">,
    { flowId, version, buildModel, ...request }: z.infer<typeof buildVersionPayload>,
    answers?: readonly BuildAnswer[],
    frozen?: Flow,
  ): Promise<BuiltVersion> => {
    const buildRequest = {
      name: request.name,
      ...(request.repo === undefined ? {} : { repo: request.repo }),
      ...(request.base === undefined ? {} : { base: request.base }),
      ...(request.branch === undefined ? {} : { branch: request.branch }),
      ...(buildModel === undefined ? {} : { buildModel }),
      ...(answers === undefined ? {} : { answers }),
    };
    const origin = {
      source: { flowId, version },
      blueprint: { name: saved.name, version: saved.version },
      request: {
        ...(request.repo === undefined ? {} : { repo: request.repo }),
        ...(request.base === undefined ? {} : { base: request.base }),
        ...(request.branch === undefined ? {} : { branch: request.branch }),
        ...(buildModel === undefined ? {} : { buildModel }),
        ...(answers === undefined ? {} : { answers: [...answers] }),
      },
    };
    const builds = await listBuildSummaries(options.fs, options.home);
    if (builds.some((build) => build.name === request.name)) {
      const message = `A build named ${request.name} already exists.`;
      return refusedBuild({ ok: false, errors: [{ rule: "build-name", message }] });
    }
    const hooks = options.prepareHooks();
    if (hooks.kind === "error") {
      return refusedBuild({ ok: false, errors: [{ rule: "hooks", message: hooks.message }] });
    }
    const deps = await buildDeps(stores, hooks, newBuildSessionName(randomUUID));
    const started = await startBuild(saved.flow, buildRequest, deps, origin, frozen);
    if ("errors" in started) return refusedBuild(started);
    const pending = progress.listPendingBuilds().find((open) => open.id === started.pendingId);
    if (pending === undefined) throw new Error(`No pending build ${started.pendingId}`);
    runPendingBuild({
      pending,
      flow: started.flow,
      request: buildRequest,
      origin,
      deps,
    });
    return { kind: "started", pendingId: started.pendingId };
  };

  const buildFlowVersion = async (
    stores: EngineStores,
    payload: z.infer<typeof buildVersionPayload>,
  ): Promise<BuiltVersion> => {
    const { flowId, version } = payload;
    const saved = stores.flows.load({ flowId, version });
    if (saved === null) {
      return refusedBuild({
        ok: false,
        errors: [{ rule: "version", message: `${flowId} has no saved version ${version}` }],
      });
    }
    return startFromSaved(stores, saved, payload);
  };

  const rebuildBuild = async (
    stores: EngineStores,
    pendingId: string,
    answers: readonly BuildAnswer[],
  ): Promise<BuiltVersion> => {
    const asked = progress.pendingBuild(pendingId);
    if (asked === null) throw new Error(`No build ${pendingId}`);
    if (asked.endedAt === undefined) throw new Error(`Build ${asked.name} is still going`);
    if (asked.outcome !== "needs-you")
      throw new Error(`Build ${asked.name} did not end needing answers`);
    const kept = keptInputs.safeParse(asked.origin);
    if (!kept.success) {
      throw new Error(`Build ${asked.name} did not keep its inputs; build the blueprint again`);
    }
    const snapshot = progress.buildSnapshot({ pendingId });
    if (snapshot === null) {
      throw new Error(
        `Build ${asked.name} has no snapshot of its blueprint; build the blueprint again`,
      );
    }
    if (snapshot.flow !== undefined && snapshot.flow.settings.variables === undefined) {
      throw new Error(
        `Build ${asked.name} was started before this version; build the blueprint again`,
      );
    }
    const saved = stores.flows.load({ flowId: asked.flowId, version: asked.version });
    if (saved === null) {
      throw new Error(`${asked.flowId} has no saved version ${asked.version}`);
    }
    const { answers: answeredBefore = [], ...inputs } = kept.data.request;
    return startFromSaved(
      stores,
      { name: snapshot.blueprintName, version: snapshot.version, flow: saved.flow },
      { flowId: asked.flowId, version: asked.version, name: asked.name, ...inputs },
      [...answeredBefore, ...answers],
      snapshot.flow,
    );
  };

  const lastSession = (pendingId: string) =>
    progress
      .buildEvents(pendingId)
      .findLast((event): event is BuildSessionEvent & StoredBuildEvent => event.type === "session");

  const sessionWorkspace = async (pendingId: string, session: BuildSessionEvent) => {
    const worktrees: RunWorktree[] = [];
    for (const event of progress.buildEvents(pendingId)) {
      if (event.type !== "worktree" || event.status !== "done") continue;
      if (!(await options.fs.exists(event.path))) continue;
      worktrees.push({
        repo: event.repo ?? session.repo,
        base: event.base,
        branch: event.branch,
        create: event.branchCreated ?? false,
        path: event.path,
      });
    }
    return { dir: workspaceDir(options.home, session.buildId), worktrees };
  };

  const endLeftBuild = async (
    pending: PendingBuild,
    outcome: "failed" | "stopped",
  ): Promise<void> => {
    const session = lastSession(pending.id);
    if (session !== undefined) {
      if (await options.buildAgents.alive(session.name))
        await options.buildAgents.close(session.name);
      await options.fs.removeTree(buildSessionFolder(session.name));
      await teardownWorkspace(
        { fs: options.fs, worktree: options.worktree },
        await sessionWorkspace(pending.id, session),
      );
    }
    progress.endPendingBuild(pending.id, { outcome, endedAt: options.run.now() });
    finishBuild(pending, outcome);
  };

  const failLeftBuild = async (pending: PendingBuild, why: string) => {
    console.log(`engine: build ${pending.id} not reattached (${why})`);
    await endLeftBuild(pending, "failed");
  };

  const reattachBuild = async (stores: EngineStores, pending: PendingBuild): Promise<void> => {
    const resume = buildResumeOf(progress.buildEvents(pending.id));
    if (resume === undefined) return failLeftBuild(pending, "not mid turn");
    const { session } = resume;
    if (!(await options.buildAgents.alive(session.name))) {
      return failLeftBuild(pending, "its session has ended");
    }
    const snapshot = progress.buildSnapshot({ pendingId: pending.id });
    if (snapshot === null) return failLeftBuild(pending, "it has no snapshot of its blueprint");
    if (snapshot.flow !== undefined && snapshot.flow.settings.variables === undefined) {
      return failLeftBuild(
        pending,
        "it was started before this version; build the blueprint again",
      );
    }
    let saved: LoadedFlow | null;
    try {
      saved = stores.flows.load({ flowId: pending.flowId, version: pending.version });
    } catch (error) {
      return failLeftBuild(pending, `its blueprint cannot be read: ${messageOf(error)}`);
    }
    if (saved === null) {
      return failLeftBuild(pending, `its blueprint has no version ${pending.version}`);
    }
    const hooks = options.prepareHooks();
    if (hooks.kind === "error") return failLeftBuild(pending, hooks.message);
    options.publish({ push: "session", runId: pending.id, value: session.name });
    runPendingBuild({
      pending,
      flow: snapshot.flow ?? saved.flow,
      request: {
        ...resumeRequest(pending.name, session),
        ...keptAnswersOf(pending),
      },
      origin: {
        source: { flowId: pending.flowId, version: pending.version },
        blueprint: { name: snapshot.blueprintName, version: snapshot.version },
      },
      deps: await buildDeps(stores, hooks, session.name),
      resume,
    });
    console.log(`engine: build ${pending.id} reattached`);
  };

  const stopBuild = async (pendingId: string) => {
    const stop = buildStops.get(pendingId);
    if (stop === undefined) throw new Error(`No build ${pendingId} is going`);
    await stop();
  };

  const buildProgressList = (): BuildProgressEntry[] => [
    ...progress.listPendingBuilds().map((pending) => progressEntry(pending, progress)),
    ...progress
      .listLatestEndedPendingBuildsByName()
      .map((ended) => progressEntry(ended, progress, ended.buildId)),
  ];

  const withStores = async <T extends { kind: string }>(
    use: (stores: EngineStores) => Promise<T | { kind: "error"; message: string }>,
  ): Promise<T | { kind: "error"; message: string }> => {
    const result = openStoresOnce();
    if (result.kind === "error") return result;
    try {
      return await use(result.stores);
    } catch (error) {
      return { kind: "error", message: messageOf(error) };
    }
  };

  const holdsHome = async () => options.homeLock === undefined || options.homeLock.acquire();

  const sweepAfterCleanStart = async (sessionsAtStart: Promise<string[]>): Promise<void> => {
    const result = openStoresOnce();
    if (result.kind === "error") return;
    const { migrations } = result.stores;
    if (migrations?.existedBefore !== true) return;
    if (!migrations.applied.some(isCleanStart)) return;
    if (!(await holdsHome())) return;
    const found = await worktreesOfHome().catch((error: unknown) => {
      console.log(`engine: clean start worktrees not read (${messageOf(error)})`);
      return [];
    });
    await Promise.all(
      cleanStartFolders.map((folder) => options.fs.removeTree(join(options.home, folder))),
    );
    await clearWorktreesOfHome(found);
    await endSessionsOfHome(await sessionsAtStart);
  };

  const sweepOldWorkspacesOnce = async (sessionsAtStart: Promise<string[]>): Promise<void> => {
    const result = openStoresOnce();
    if (result.kind === "error") return;
    const { migrations } = result.stores;
    if (migrations === undefined || !sweepsOldWorkspaces(migrations)) return;
    if (!(await holdsHome())) return;
    await sweepOldWorkspaces({
      home: options.home,
      fs: options.fs,
      worktree: options.worktree,
      migrations,
      sessionsAtStart: await sessionsAtStart,
      sessionSocketPath: async (name) => options.sessionSocketPath?.(name),
      endSession: async (name) => options.endSession?.(name),
      log: (line) => console.log(line),
    });
  };

  const worktreesOfHome = async (): Promise<WorktreeCheckout[]> => {
    const under = async (dir: string) =>
      (await options.fs.folders(dir)).map((name) => join(dir, name));
    const workspaces = await under(join(options.home, "workspaces"));
    const inWorkspaces = (await Promise.all(workspaces.map(under))).flat();
    const sessions = (
      await Promise.all(workspaces.map((workspace) => under(join(workspace, "sessions"))))
    ).flat();
    const inSessions = (await Promise.all(sessions.map(under))).flat();
    const candidates = [
      ...(await under(join(options.home, "worktrees"))),
      ...inWorkspaces,
      ...inSessions,
    ];
    const realHome = `${await options.fs.realPath(options.home)}/`;
    const read = await Promise.all(
      candidates.map(async (path) => {
        const checkout = await options.worktree.checkoutAt(path).catch(() => undefined);
        return checkout?.path.startsWith(realHome) === true ? [checkout] : [];
      }),
    );
    return read.flat();
  };

  const clearWorktreesOfHome = async (found: WorktreeCheckout[]): Promise<void> => {
    const byRepo = new Map<string, WorktreeCheckout[]>();
    for (const worktree of found) {
      byRepo.set(worktree.repo, [...(byRepo.get(worktree.repo) ?? []), worktree]);
    }
    for (const [repo, worktrees] of byRepo) {
      try {
        const removed: WorktreeCheckout[] = [];
        for (const checkout of worktrees) {
          const { path, branch } = checkout;
          if (await options.fs.exists(path)) {
            console.log(`engine: clean start kept worktree ${path} of ${repo}`);
            continue;
          }
          await options.worktree.remove({
            repo,
            path,
            branch: branch ?? "",
            base: "",
            create: false,
            force: true,
          });
          removed.push(checkout);
        }
        const held = new Set(removed.flatMap(({ branch }) => branch ?? []));
        const ours = [...held].filter((branch) => branch.startsWith("flowdeck/"));
        if (ours.length === 0) continue;
        const checkedOut = await options.gitState.checkedOutBranches(repo);
        const base = await options.gitState.defaultBranch(repo);
        for (const branch of ours) {
          if (branch in checkedOut || (await options.worktree.hasUnpushed(repo, branch, base))) {
            console.log(`engine: clean start kept branch ${branch} in ${repo}`);
            continue;
          }
          await options.worktree.deleteBranch(repo, branch);
        }
      } catch (error) {
        console.log(`engine: clean start worktrees of ${repo} not cleared (${messageOf(error)})`);
      }
    }
  };

  const listSessionsAtStart = async (): Promise<string[]> =>
    (await options.flowdeckSessions?.().catch((error: unknown) => {
      console.log(`engine: session list error ${messageOf(error)}`);
      return [];
    })) ?? [];

  const endSessionsOfHome = async (names: string[]): Promise<void> => {
    const { sessionSocketPath } = options;
    if (sessionSocketPath === undefined) return;
    const homeSockets = `${await options.fs.realPath(join(options.home, "sockets"))}/`;
    for (const name of names) {
      try {
        const socket = await sessionSocketPath(name);
        if (socket === undefined) continue;
        if (!`${await options.fs.realPath(dirname(socket))}/`.startsWith(homeSockets)) continue;
        await options.endSession?.(name);
      } catch (error) {
        console.log(`engine: clean start session ${name} not ended (${messageOf(error)})`);
      }
    }
  };

  const reattach = async (): Promise<void> => {
    if (!(await holdsHome())) {
      console.log(`engine: another Flowdeck holds ${options.home}; not reattaching`);
      return;
    }
    const result = openStoresOnce();
    if (result.kind === "error") return;
    for (const pending of progress.listPendingBuilds()) {
      try {
        await reattachBuild(result.stores, pending);
      } catch (error) {
        console.log(`engine: build ${pending.id} not reattached (${messageOf(error)})`);
      }
    }
  };

  let startingUp: Promise<void> = Promise.resolve();

  const goingBuilds = async (): Promise<string[]> => {
    storesOrThrow();
    const leftAlive: string[] = [];
    for (const pending of progress.listPendingBuilds()) {
      if (buildStops.has(pending.id)) continue;
      const session = lastSession(pending.id);
      if (session !== undefined && (await options.buildAgents.alive(session.name)))
        leftAlive.push(pending.id);
    }
    return [...buildStops.keys(), ...leftAlive];
  };

  const going = async () => ({ pendingIds: await goingBuilds() });

  const stopGoingBuild = async (pendingId: string): Promise<void> => {
    if (buildStops.has(pendingId)) return stopBuild(pendingId);
    const pending = progress.pendingBuild(pendingId);
    if (pending !== null) await endLeftBuild(pending, "stopped");
  };

  const stopGoingRuns = async (): Promise<{ pendingIds: string[] }> => {
    await startingUp.catch(() => undefined);
    const { pendingIds } = await going();
    await Promise.allSettled(pendingIds.map(stopGoingBuild));
    return { pendingIds };
  };

  const diskBuild = async (buildId: string): Promise<WorkspaceBuildSummary> => {
    const builds = await listBuildSummaries(options.fs, options.home);
    const build = builds.find((known) => known.id === buildId);
    if (build === undefined) throw new Error(`No build ${buildId}`);
    return build;
  };

  const recordedFiles = async (buildId: string) => {
    const dir = workspaceDir(options.home, (await diskBuild(buildId)).id);
    return { dir, files: manifestFiles(await options.fs.readFile(`${dir}/manifest.json`)) };
  };

  const buildFiles = async (buildId: string): Promise<BuildFileContent[]> => {
    const { dir, files } = await recordedFiles(buildId);
    return Promise.all(
      files.map(async (file) => ({
        ...file,
        content: await options.fs.readFile(`${dir}/${file.path}`),
      })),
    );
  };

  const refuseWhileRunning = async (buildId: string): Promise<void> => {
    const running = await runningRunOf(options.fs, options.home, buildId);
    if (running !== undefined) {
      throw new Error(`Run ${running} is in progress; stop it before deleting`);
    }
  };

  type WorkspaceRun = { ws: string; name: string; dir: string };

  const workspaceRunOrRefuse = async (runId: string): Promise<WorkspaceRun> => {
    const parts = parseRunId(runId);
    const ws = parts === undefined ? undefined : workspaceDir(options.home, parts.workspaceId);
    if (parts === undefined || ws === undefined || !(await options.fs.exists(ws))) {
      throw new Error(`No run ${runId}`);
    }
    return { ws, name: parts.name, dir: workspaceRunFolder(ws, parts.name) };
  };

  const loadRun = async (runId: string) => {
    await workspaceRunOrRefuse(runId);
    const detail = await readRunDetail(options.fs, options.home, runId);
    if (detail === undefined) throw new Error(`No run ${runId}`);
    return detail;
  };

  const stateOfRun = async (run: WorkspaceRun) => {
    const path = `${run.dir}/state.json`;
    if (!(await options.fs.exists(path))) throw new Error(`No run ${run.name}`);
    return runStateSchema.parse(JSON.parse(await options.fs.readFile(path)));
  };

  const stopRun = async (runId: string) => {
    const run = await workspaceRunOrRefuse(runId);
    const stopped = await options.runLock.withLock(run.dir, async () => {
      const active = await activeWorkspaceRun(options.fs, run.ws).catch(() => undefined);
      if (active?.ticket !== run.name || active.status !== "running") {
        throw new Error(`Run ${run.name} is not in progress`);
      }
      const result = await stopWorkspaceRun(options.fs, run.ws);
      if (result.kind === "refused") throw new Error(result.reason);
      return result.state;
    });
    for (const { name } of Object.values(stopped.sessions ?? {})) {
      try {
        await options.endSession?.(name);
      } catch (error) {
        console.log(`engine: run ${run.name} session ${name} not ended (${messageOf(error)})`);
      }
    }
    return { stopped: true };
  };

  const removeRun = async (runId: string): Promise<void> => {
    const run = await workspaceRunOrRefuse(runId);
    await options.runLock.withLock(run.dir, async () => {
      if ((await stateOfRun(run)).status === "running") {
        throw new Error(`Run ${run.name} is in progress; stop it before deleting`);
      }
      await options.fs.removeTree(run.dir);
      const active = activeRunPath(run.ws);
      if (
        (await options.fs.exists(active)) &&
        (await options.fs.readFile(active)).trim() === run.name
      ) {
        await options.fs.remove(active);
      }
    });
  };

  const followedRuns = new Map<string, () => void>();
  let unfollowRunList: (() => void) | undefined;

  const pushRunDetail = async (runId: string): Promise<void> => {
    const detail = await readRunDetail(options.fs, options.home, runId).catch(() => undefined);
    if (detail !== undefined && followedRuns.has(runId)) {
      options.publish({ push: "run-state", value: { runId, ...detail } });
    }
  };

  const latestFollow = new Map<string, symbol>();

  const stopFollowing = (runId: string): void => {
    followedRuns.get(runId)?.();
    followedRuns.delete(runId);
  };

  const unfollowRun = (runId: string): void => {
    latestFollow.delete(runId);
    stopFollowing(runId);
  };

  const followRun = async (runId: string): Promise<void> => {
    const follow = Symbol(runId);
    latestFollow.set(runId, follow);
    const run = await workspaceRunOrRefuse(runId);
    if (latestFollow.get(runId) !== follow) return;
    stopFollowing(runId);
    let pushing = Promise.resolve();
    followedRuns.set(
      runId,
      options.runFollower.followRun(run.dir, () => {
        pushing = pushing.then(() => pushRunDetail(runId));
      }),
    );
  };

  const unfollowRuns = (): void => {
    unfollowRunList?.();
    unfollowRunList = undefined;
  };

  const followRuns = (): void => {
    unfollowRuns();
    unfollowRunList = options.runFollower.followRuns(options.home, () =>
      options.publish({ push: "runs-changed" }),
    );
  };

  const storesOrThrow = (): EngineStores => {
    const result = openStoresOnce();
    if (result.kind === "error") throw new Error(result.message);
    return result.stores;
  };

  const openFlow = ({ flows }: EngineStores, flowId: string | undefined): OpenedFlow | null => {
    const latest = flows.loadLatest(flowId);
    if (latest !== null) {
      const { name, version, flow } = latest;
      return { flowId: latest.flowId, name, version, flow };
    }
    if (flowId === undefined) return null;
    const found = flows.list().find((summary) => summary.flowId === flowId);
    if (found === undefined) {
      if (flows.isDeleted(flowId)) throw new Error(`Blueprint ${flowId} was deleted`);
      throw new Error(`No blueprint ${flowId}`);
    }
    return { flowId, name: found.name, version: null, flow: null };
  };

  const expandFlow = ({ flows }: EngineStores, flow: Flow) => {
    try {
      return expandLibraries(flow, latestLibraries(flows));
    } catch (error) {
      if (!(error instanceof LibraryError)) throw error;
      return { problem: error.message };
    }
  };

  const readWorktree = async ({
    worktree: path,
    repo,
    branch,
    base,
  }: BuildContainer): Promise<NonNullable<AssistantReadBuild["worktree"]>> => {
    if (!(await options.fs.exists(path)))
      return { path, exists: false, dirty: null, unpushed: null };
    return {
      path,
      exists: true,
      dirty: await options.worktree.isDirty(path),
      unpushed: await options.worktree.hasUnpushed(repo, branch, base),
    };
  };

  const buildTree = async (buildId: string): Promise<BuildTree> => {
    const { files } = await recordedFiles(buildId);
    return buildTreeSchema.parse({ paths: files.map(({ path }) => path) });
  };

  const buildProject = async (buildId: string): Promise<BuildProject | null> => {
    const [first] = (await diskBuild(buildId)).containers;
    if (first === undefined) return null;
    return buildProjectSchema.parse({
      repoFolder: repoFolder(first.repo),
      branch: first.branch,
      branchCreated: first.branchCreated,
      base: first.base,
      ...(await readWorktree(first)),
    });
  };

  const buildVariables = async (buildId: string): Promise<NonNullable<FlowData["variables"]>> => {
    const dir = workspaceDir(options.home, (await diskBuild(buildId)).id);
    const flow = flowDataSchema.parse(
      JSON.parse(await options.fs.readFile(`${dir}/${flowDataPath}`)),
    );
    return flow.variables ?? [];
  };

  const buildEntries = async ({
    buildId,
    path,
  }: {
    buildId: string;
    path: string;
  }): Promise<BuildEntry[]> => {
    const build = await diskBuild(buildId);
    const dir = workspaceDir(options.home, build.id);
    const target = join(dir, path);
    const underCheckout = build.containers.some(
      ({ worktree }) => target === normalize(worktree) || isInside(worktree, target),
    );
    if (!isInside(dir, target) || !underCheckout)
      throw new Error(`${path} is outside the build's project`);
    return buildEntriesSchema.parse(await options.fs.entries(target, { inside: dir }));
  };

  const pendingBuildTree = async (pendingId: string): Promise<PendingBuildTree | null> => {
    const laidDown = progress
      .buildEvents(pendingId)
      .flatMap((event) => (event.type === "worktree" ? [normalize(event.path)] : []));
    const latest = laidDown.at(-1);
    if (latest === undefined) return null;
    const workspaces = normalize(join(options.home, "workspaces"));
    const [buildId = ".."] = relative(workspaces, latest).split(sep);
    if (buildId === ".." || buildId === "") return null;
    const dir = workspaceDir(options.home, buildId);
    const checkouts = laidDown.filter((path) => isInside(dir, path));
    if (!(await options.fs.exists(dir))) return null;
    return pendingBuildTreeSchema.parse({
      paths: await options.fs.list(dir, { skip: checkouts }),
    });
  };

  const readBuild = async (id: string): Promise<AssistantReadBuild> => {
    const build = await diskBuild(id);
    const dir = workspaceDir(options.home, build.id);
    const [first] = build.containers;
    const exists = await options.fs.exists(dir);
    const checkouts = build.containers.map(({ worktree }) => worktree);
    return {
      repo: first?.repo ?? null,
      base: first?.base ?? null,
      workspace: {
        path: dir,
        exists,
        tree: exists
          ? await options.fs.list(dir, checkouts.length === 0 ? {} : { skip: checkouts })
          : [],
      },
      worktree: first === undefined ? null : await readWorktree(first),
    };
  };

  const sessionFolderOf = (buildId: string): { sessionFolder?: string } => {
    const pendingId = progress.buildSnapshot({ buildId })?.pendingId;
    if (pendingId == null) return {};
    const session = progress
      .buildEvents(pendingId)
      .findLast((event): event is BuildSessionEvent & StoredBuildEvent => event.type === "session");
    return session === undefined ? {} : { sessionFolder: buildSessionFolder(session.name) };
  };

  const removeBuild = async (buildId: string): Promise<DeleteBuildResult> => {
    const build = await diskBuild(buildId);
    await refuseWhileRunning(build.id);
    const session = sessionFolderOf(build.id);
    const kept = await deleteWorkspace(
      {
        worktree: options.worktree,
        fs: options.fs,
        pullRequests: options.pullRequests,
        claudeConfig: options.claudeConfig,
        ...session,
      },
      workspaceDir(options.home, build.id),
      build.containers.map(containerWorktree),
    );
    const pendingId = progress.buildSnapshot({ buildId: build.id })?.pendingId;
    if (pendingId != null) progress.deletePendingBuild(pendingId);
    return kept.length === 0 ? { ok: true } : { ok: true, kept };
  };

  const previewDelete = async (buildId: string) => {
    const build = await diskBuild(buildId);
    await refuseWhileRunning(build.id);
    return worktreePreview(
      { worktree: options.worktree, fs: options.fs },
      build.containers.map(containerWorktree),
    );
  };

  const previewPendingDelete = async (id: string) => {
    const pending = progress.pendingBuild(id);
    if (pending === null) throw new Error(`No pending build ${id}`);
    const session = lastSession(id);
    const left = session === undefined ? undefined : await sessionWorkspace(id, session);
    return worktreePreview({ worktree: options.worktree, fs: options.fs }, left?.worktrees ?? []);
  };

  const removePendingBuild = async (id: string): Promise<void> => {
    if (progress.pendingBuild(id) === null) throw new Error(`No pending build ${id}`);
    if (buildStops.has(id)) await stopBuild(id);
    const pending = progress.pendingBuild(id);
    const session = lastSession(id);
    if (pending !== null && session !== undefined) {
      await options.fs.removeTree(buildSessionFolder(session.name));
      const left = await sessionWorkspace(id, session);
      if (await options.fs.exists(left.dir))
        await teardownWorkspace(
          { fs: options.fs, worktree: options.worktree },
          { ...left, force: true },
        );
    }
    progress.deletePendingBuild(id);
  };

  const leftWorktrees = async (): Promise<string[]> => {
    const folder = join(options.home, "worktrees");
    return (await options.fs.folders(folder)).map((name) => join(folder, name));
  };

  const workspaceInfo = async ({ repo, base }: BuildConfig) => {
    if (!repo) return null;
    const state = await options.gitState.read(repo);
    return {
      state,
      base: base ?? (isRepo(state) ? await options.gitState.defaultBranch(repo) : null),
    };
  };

  const buildStepFullText = (pendingId: string, entryId: number): StepFullText => {
    if (progress.pendingBuild(pendingId) === null) throw new Error(`No pending build ${pendingId}`);
    return fullTextOf(progress.buildStepTexts(pendingId, entryId));
  };

  const blueprintOrThrow = () => {
    if (options.blueprint === undefined) throw new Error("Blueprint sessions are not available");
    return options.blueprint;
  };

  const startBlueprintSession = async (flowId: string): Promise<BlueprintSessionStarted> => {
    const { sessions, kitDir, mcpScript, githubToken } = blueprintOrThrow();
    const session = blueprintSessionName(flowId);
    if (!(await sessions.alive(session))) {
      const hooks = options.prepareHooks();
      if (hooks.kind === "error") throw new Error(hooks.message);
      const folder = blueprintSessionFolder(options.home, flowId);
      const socketPath = blueprintSocketPath(options.home);
      const settingsPath = join(folder, "settings.json");
      const mcpConfigPath = join(folder, "mcp.json");
      const settings = blueprintSessionSettings({
        home: options.home,
        hookCommand: hookCommand(hooks),
        webGuardCommand: [hooks.nodePath, hooks.webGuardScriptPath].map(shellQuote).join(" "),
      });
      await options.fs.writeFile(settingsPath, JSON.stringify(settings));
      const token = await githubToken.token();
      await writeSessionMcpConfig(options.fs, mcpConfigPath, {
        flowdeck: {
          command: mcpScript.nodePath,
          args: [mcpScript.scriptPath],
          env: { FLOWDECK_BP_SOCK: socketPath, FLOWDECK_BP_SESSION: session },
        },
        ...(token === undefined ? {} : { github: githubMcpServer(token) }),
      });
      await sessions.start({
        session,
        cwd: folder,
        settingsPath,
        mcpConfigPath,
        kitDir,
        socketPath,
      });
    }
    options.publish({ push: "session", runId: session, value: session });
    return { session };
  };

  const stopBlueprintSession = async (sessions: BlueprintSessions, flowId: string) => {
    await sessions.stop(blueprintSessionName(flowId));
    await options.fs.removeTree(blueprintSessionFolder(options.home, flowId));
  };

  const stopAllBlueprintSessions = async (sessions: BlueprintSessions) => {
    if (!(await holdsHome())) return;
    const flowIds = await options.fs.folders(join(options.home, "bp-sessions"));
    await Promise.all(flowIds.map((flowId) => stopBlueprintSession(sessions, flowId)));
  };

  const sweepBlueprintSessions = async () => {
    if (options.blueprint !== undefined) await stopAllBlueprintSessions(options.blueprint.sessions);
  };

  const doctor = async (): Promise<DoctorReport> =>
    diagnoseConnectors(await options.connectors.list());

  const answer = async (id: number, work: () => unknown): Promise<EngineResponse> => {
    try {
      return { id, ok: true, value: (await work()) ?? null };
    } catch (error) {
      return { id, ok: false, error: messageOf(error) };
    }
  };

  const parsedAnswer = async <T>(
    request: EngineRequest,
    schema: z.ZodType<T>,
    work: (payload: T) => unknown,
  ): Promise<EngineResponse> => {
    const parsed = schema.safeParse(request.payload ?? {});
    if (!parsed.success) return { id: request.id, ok: false, error: parsed.error.message };
    return answer(request.id, () => work(parsed.data));
  };

  const shutDown = async (): Promise<void> => {
    await sweepBlueprintSessions();
  };

  const startUp = async (): Promise<void> => {
    const sessionsAtStart = listSessionsAtStart();
    await sweepBlueprintSessions().catch((error: unknown) => {
      console.log(`engine: blueprint sweep error ${messageOf(error)}`);
    });
    await sweepAfterCleanStart(sessionsAtStart).catch((error: unknown) => {
      console.log(`engine: clean start sweep error ${messageOf(error)}`);
    });
    await sweepOldWorkspacesOnce(sessionsAtStart).catch((error: unknown) => {
      console.log(`engine: old workspace sweep error ${messageOf(error)}`);
    });
    await reattach();
  };

  return {
    reattach,
    sweepBlueprintSessions,
    shutDown,
    startUp() {
      startingUp = startUp();
      return startingUp;
    },
    async handle(request) {
      switch (request.type) {
        case "version":
          return { id: request.id, ok: true, value: options.version };
        case "store-status":
          return { id: request.id, ok: true, value: storeStatus() };
        case "save-flow":
          return { id: request.id, ok: true, value: saveFlow(request.payload) };
        case "list-flows":
          return answer(request.id, () => storesOrThrow().flows.list());
        case "rename-flow":
          return parsedAnswer(request, renameFlowPayload, ({ flowId, name }) => {
            storesOrThrow().flows.rename(flowId, name);
          });
        case "pin-flow":
          return parsedAnswer(request, pinFlowPayload, ({ flowId, pinned }) => {
            storesOrThrow().flows.pin(flowId, pinned);
          });
        case "delete-flow":
          return parsedAnswer(request, flowIdPayload, async ({ flowId }) => {
            const stores = storesOrThrow();
            const building = progress
              .listPendingBuilds()
              .some((pending) => pending.flowId === flowId && pending.endedAt === undefined);
            if (building)
              throw new Error("This blueprint is being built. Wait for the build to end first.");
            const users = stores.flows.usedBy(flowId);
            if (users.length > 0)
              throw new Error(
                `This library is used by ${users.map(({ name }) => name).join(", ")}. Remove it from those blueprints before deleting it.`,
              );
            stores.flows.delete(flowId);
            if (options.blueprint !== undefined) {
              await stopBlueprintSession(options.blueprint.sessions, flowId);
            }
          });
        case "open-flow":
          return parsedAnswer(request, openFlowPayload, ({ flowId }) =>
            openFlow(storesOrThrow(), flowId),
          );
        case "expand-flow":
          return parsedAnswer(request, expandFlowPayload, ({ flow }) =>
            expandFlow(storesOrThrow(), parseFlow(flow)),
          );
        case "list-runs":
          return answer(request.id, () => listRunSummaries(options.fs, options.home));
        case "load-run":
          return parsedAnswer(request, runIdPayload, ({ runId }) => loadRun(runId));
        case "follow-run":
          return parsedAnswer(request, runIdPayload, ({ runId }) => followRun(runId));
        case "unfollow-run":
          return parsedAnswer(request, runIdPayload, ({ runId }) => unfollowRun(runId));
        case "follow-runs":
          return answer(request.id, followRuns);
        case "unfollow-runs":
          return answer(request.id, unfollowRuns);
        case "build-step-full-text":
          return parsedAnswer(request, buildStepFullTextPayload, ({ pendingId, entryId }) => {
            storesOrThrow();
            return buildStepFullText(pendingId, entryId);
          });
        case "doctor":
          return answer(request.id, doctor);
        case "build-version": {
          const parsed = buildVersionPayload.safeParse(request.payload);
          if (!parsed.success) return { id: request.id, ok: false, error: parsed.error.message };
          const value = await withStores((stores) => buildFlowVersion(stores, parsed.data));
          return { id: request.id, ok: true, value };
        }
        case "build-rebuild":
          return parsedAnswer(request, rebuildPayload, ({ pendingId, answers }) =>
            rebuildBuild(storesOrThrow(), pendingId, answers),
          );
        case "build-stop":
          return parsedAnswer(request, pendingIdPayload, ({ pendingId }) => stopBuild(pendingId));
        case "build-activity":
          return parsedAnswer(request, pendingIdPayload, ({ pendingId }) =>
            progress.buildActivity(pendingId),
          );
        case "build-progress-list":
          return answer(request.id, () => {
            storesOrThrow();
            return buildProgressList();
          });
        case "list-builds":
          return answer(request.id, () => listBuildSummaries(options.fs, options.home));
        case "assistant-list-builds":
          return answer(request.id, async () =>
            (await listBuildSummaries(options.fs, options.home)).map(({ id, name }) => ({
              id,
              name,
            })),
          );
        case "assistant-read-build":
          return parsedAnswer(request, assistantReadBuildPayload, ({ id }) => readBuild(id));
        case "build-files":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => buildFiles(buildId));
        case "build-tree":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => buildTree(buildId));
        case "build-project":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => buildProject(buildId));
        case "build-variables":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => buildVariables(buildId));
        case "build-entries":
          return parsedAnswer(request, buildEntriesPayload, (payload) => buildEntries(payload));
        case "pending-build-tree":
          return parsedAnswer(request, pendingIdPayload, ({ pendingId }) =>
            pendingBuildTree(pendingId),
          );
        case "build-picture":
          return parsedAnswer(request, snapshotKeySchema, (key) => ({
            svg: progress.buildSnapshot(key)?.svg ?? null,
          }));
        case "delete-build":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => removeBuild(buildId));
        case "delete-run":
          return parsedAnswer(request, runIdPayload, ({ runId }) => removeRun(runId));
        case "delete-pending-build":
          return parsedAnswer(request, pendingRowPayload, ({ id }) => removePendingBuild(id));
        case "delete-preview":
          return parsedAnswer(request, buildIdPayload, ({ buildId }) => previewDelete(buildId));
        case "delete-pending-preview":
          return parsedAnswer(request, pendingRowPayload, ({ id }) => previewPendingDelete(id));
        case "stop-run":
          return parsedAnswer(request, runIdPayload, ({ runId }) => stopRun(runId));
        case "list-branches":
          return parsedAnswer(request, repoPayload, ({ repo }) => options.gitState.branches(repo));
        case "checked-out-branches":
          return parsedAnswer(request, repoPayload, ({ repo }) =>
            options.gitState.checkedOutBranches(repo),
          );
        case "workspace-info":
          return parsedAnswer(request, workspaceInfoPayload, ({ buildConfig }) =>
            workspaceInfo(buildConfig),
          );
        case "doctor-worktrees":
          return answer(request.id, leftWorktrees);
        case "default-branch":
          return parsedAnswer(request, repoPayload, ({ repo }) =>
            options.gitState.defaultBranch(repo),
          );
        case "blueprint-session-start":
          return parsedAnswer(request, flowIdPayload, ({ flowId }) =>
            startBlueprintSession(flowId),
          );
        case "blueprint-session-stop":
          return parsedAnswer(request, flowIdPayload, ({ flowId }) =>
            stopBlueprintSession(blueprintOrThrow().sessions, flowId),
          );
        case "blueprint-session-stop-all":
          return answer(request.id, () => stopAllBlueprintSessions(blueprintOrThrow().sessions));
        case "going-runs":
          return answer(request.id, going);
        case "stop-going-runs":
          return answer(request.id, stopGoingRuns);
      }
    },
  };
}
