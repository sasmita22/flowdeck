import { mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import pkg from "../../../package.json" with { type: "json" };
import { ClaudeBlueprintSessions } from "../../adapters/claude/claude-blueprint-sessions.js";
import { ClaudeBuildAgents } from "../../adapters/claude/claude-build-agents.js";
import { ClaudeCli } from "../../adapters/claude/claude-cli.js";
import { ClaudeUserConnectors } from "../../adapters/claude/claude-connectors.js";
import { ClaudeNarrator } from "../../adapters/claude/claude-narrator.js";
import { openClaudeSession } from "../../adapters/claude/claude-session.js";
import { parseTranscriptTurns } from "../../adapters/claude/transcript-turns.js";
import { TranscriptUsage } from "../../adapters/claude/transcript-usage.js";
import { GhPullRequests } from "../../adapters/gh/gh-pull-requests.js";
import { GhTokenSource } from "../../adapters/gh/gh-token-source.js";
import { GitFolderState } from "../../adapters/git/git-state.js";
import { GitWorktree } from "../../adapters/git/worktree.js";
import { HookSocketServer } from "../../adapters/hook-socket/hook-socket-server.js";
import { prepareKit } from "../../adapters/node-fs/kit-copy.js";
import { NodeFileSystem } from "../../adapters/node-fs/node-file-system.js";
import { HomeLock } from "../../adapters/process/home-lock.js";
import { SqliteFlowStore } from "../../adapters/sqlite/flows.js";
import { openDatabase, type MigrationReport } from "../../adapters/sqlite/open-database.js";
import { SqliteStore } from "../../adapters/sqlite/sqlite-store.js";
import { flowdeckSessionNames, sessionSocketPath } from "../../adapters/tmux/flowdeck-sessions.js";
import { TmuxSessionHost } from "../../adapters/tmux/tmux-session-host.js";
import { emptyEnvOf } from "../../core/env/empty-env.js";
import { createAppWaiter } from "./app-waiter.js";
import { userClaudeJsonPath } from "./claude-json-path.js";
import {
  createEngineHandler,
  type EngineHandlerOptions,
  type EngineStores,
} from "./engine-handler.js";
import { prepareHooks } from "./hooks.js";
import { prepareMcpScript } from "./mcp-script.js";
import type { EngineMessage, EngineRequest } from "./protocol.js";

Object.assign(process.env, emptyEnvOf(process.env));

const home = process.env["FLOWDECK_HOME"];
if (home === undefined) throw new Error("engine needs FLOWDECK_HOME");
mkdirSync(home, { recursive: true });

const dbPath = join(home, "flowdeck.db");

const claudeConfigDir = process.env["CLAUDE_CONFIG_DIR"] || undefined;

const runClaudeConfig = {
  projectsDir: join(claudeConfigDir ?? join(homedir(), ".claude"), "projects"),
  claudeJson: join(claudeConfigDir ?? homedir(), ".claude.json"),
};

const transcriptReader = () =>
  new ClaudeCli({
    sessions: new TmuxSessionHost(),
    ...(claudeConfigDir === undefined ? {} : { configDir: claudeConfigDir }),
  });

const openStores = (): EngineStores => {
  try {
    const reports: MigrationReport[] = [];
    const db = openDatabase({
      path: dbPath,
      migrationsDir: join(__dirname, "migrations"),
      onMigrated: (report) => reports.push(report),
    });
    const [migrations] = reports;
    const stores = {
      runs: new SqliteStore({ db }),
      flows: new SqliteFlowStore({ db }),
      ...(migrations === undefined ? {} : { migrations }),
    };
    console.log(`engine: store ready ${dbPath}`);
    return stores;
  } catch (error) {
    console.log(`engine: store error ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
};

const post = (message: EngineMessage) => process.parentPort.postMessage(message);

const fs = new NodeFileSystem();

const waits = createAppWaiter({ push: post });

const usage = new TranscriptUsage({
  findTranscript: (id) => transcriptReader().findTranscript(id),
});

const run: EngineHandlerOptions["run"] = {
  fs,
  now: Date.now,
  startEvents: async (socketPath) => {
    await mkdir(dirname(socketPath), { recursive: true });
    const server = new HookSocketServer({ socketPath });
    await server.start();
    return {
      events: server,
      permissions: server,
      toolStarts: server,
      stop: () => server.stop(),
    };
  },
  usage,
  compactions: usage,
  openSession: async (options) => {
    const sessions = new TmuxSessionHost({ socketName: options.sessionName });
    return openClaudeSession(options, {
      sessions,
      claude: new ClaudeCli({ sessions }),
      sessionId: options.claudeSessionId,
    });
  },
};

const kit = prepareKit({ sourceDir: join(__dirname, "kit"), home });
kit.catch((error: unknown) => {
  console.log(`engine: kit error ${error instanceof Error ? error.message : String(error)}`);
});

const runLogScript = readFileSync(join(__dirname, "flowdeck-run-log.cjs"), "utf8");
const workspaceRunScript = readFileSync(join(__dirname, "flowdeck-workspace-run.cjs"), "utf8");

const buildAgents = new ClaudeBuildAgents({
  home,
  sessions: (socketName) => new TmuxSessionHost({ socketName }),
  cli: (sessions) => new ClaudeCli({ sessions }),
  events: async (socketPath) => {
    await mkdir(dirname(socketPath), { recursive: true });
    const server = new HookSocketServer({ socketPath });
    await server.start();
    return { events: server, stop: () => server.stop() };
  },
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const prepareBlueprint = async (): Promise<EngineHandlerOptions["blueprint"]> => {
  try {
    const blueprintKit = await prepareKit({
      sourceDir: join(__dirname, "kit-blueprint"),
      home,
      root: "blueprint-kit",
    });
    return {
      sessions: new ClaudeBlueprintSessions({
        sessions: (socketName) => new TmuxSessionHost({ socketName }),
        cli: (sessions) => new ClaudeCli({ sessions }),
      }),
      kitDir: blueprintKit.dir,
      mcpScript: prepareMcpScript({ bundleDir: __dirname, home, path: process.env["PATH"] }),
      githubToken: new GhTokenSource(),
    };
  } catch (error) {
    console.log(`engine: blueprint error ${errorText(error)}`);
    return undefined;
  }
};

const homeLock = new HomeLock(join(home, "engine.lock"));
process.on("exit", () => homeLock.release());
let locked: Promise<boolean> | undefined;
const lockHome = () => (locked ??= homeLock.acquire());

const createHandler = async () =>
  createEngineHandler({
    version: pkg.version,
    openStores,
    home,
    userHome: homedir(),
    publish: post,
    prepareHooks: () =>
      prepareHooks({
        home,
        sourcePath: join(__dirname, "flowdeck-hook.cjs"),
        guardSourcePath: join(__dirname, "flowdeck-build-guard.cjs"),
        webGuardSourcePath: join(__dirname, "flowdeck-web-guard.cjs"),
        pathEnv: process.env["PATH"],
      }),
    buildAgents,
    kit: () => kit,
    runLogScript,
    workspaceRunScript,
    isFolder: (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
    fs,
    connectors: new ClaudeUserConnectors({
      configPath: userClaudeJsonPath(process.env, homedir()),
    }),
    run,
    waits,
    worktree: new GitWorktree(),
    gitState: new GitFolderState(),
    pullRequests: new GhPullRequests(),
    claudeConfig: runClaudeConfig,
    sessionAlive: (name) => new TmuxSessionHost({ socketName: name }).has(name),
    endSession: (name) => new TmuxSessionHost({ socketName: name }).stop(name),
    flowdeckSessions: flowdeckSessionNames,
    sessionSocketPath,
    answerDialogs: (name) =>
      new ClaudeCli({ sessions: new TmuxSessionHost({ socketName: name }) }).waitUntilReady(name),
    homeLock: { acquire: lockHome },
    blueprint: await prepareBlueprint(),
    narrator: new ClaudeNarrator({ home }),
    transcriptTurns: async (claudeSessionId) => {
      const transcript = await transcriptReader().findTranscript(claudeSessionId);
      return transcript === undefined
        ? []
        : parseTranscriptTurns(await readFile(transcript, "utf8"));
    },
  });

const handler = createHandler();

process.parentPort.on("message", (event: { data: EngineRequest }) => {
  void handler.then((ready) => ready.handle(event.data)).then(post);
});

void handler
  .then((ready) => ready.startUp())
  .catch((error: unknown) => {
    console.log(`engine: reattach error ${errorText(error)}`);
  });

process.on("SIGTERM", () => {
  void handler
    .then((ready) => ready.shutDown())
    .catch((error: unknown) => {
      console.log(`engine: shutdown error ${errorText(error)}`);
    })
    .finally(() => process.exit(0));
});
