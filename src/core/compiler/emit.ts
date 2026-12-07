import type { Variable } from "../flow/variables.js";
import { repoFolder, sessionFolder, sessionWorktree, workspaceFolder } from "../run/workspace.js";
import { handoffFolderLine } from "../flow/handoff.js";
import { emptyReport } from "./build-report.js";
import { canonicalJson } from "./canonical-json.js";
import {
  containerHubLine,
  containerStartLine,
  flowdeckPluginFiles,
  flowdeckPluginFolder,
  runVariableLine,
  runVariablesLine,
  variableKind,
  workspaceRunFile,
} from "./flowdeck-plugin.js";
import { guardHookFiles } from "./guard-hooks.js";
import { sha256Hex } from "./hash.js";
import {
  hookSettings,
  runLogCommand,
  workspaceRunCommand,
  runLogScriptPath,
  sessionEnvNames,
  type SessionEnvNames,
  sessionStatesVariable,
} from "./hook-settings.js";
import type { BuildFile, lower, Manifest, ManifestContainer } from "./lower.js";
import { orchestratorSkill, producedInFlow } from "./orchestrator.js";
import { flowDataPath } from "./flow-data.js";
import { containerRoot } from "./pieces.js";
import { standardRules } from "./standard-rules.js";

export type ContainerBranch = { branch: string; branchCreated: boolean; base: string };

type SessionTarget = ContainerBranch & {
  slug: string;
  repo: string;
  workspace?: string;
};

export type EmitTarget = {
  repo: string | null;
  base: string | null;
  branch: string | null;
  branchCreated: boolean | null;
  branches?: Readonly<Record<string, ContainerBranch>>;
  workspace?: string;
  realDir?: string;
  runLogScript: string;
  workspaceRunScript: string;
};

const byPath = (a: BuildFile, b: BuildFile) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const withRules = (summary: readonly string[]) => `${summary.join("\n")}\n\n${standardRules.text}`;

export const replyFallbackLine =
  "- If you cannot go on without the reply, write the open question into your output and end your turn; the workspace's reply wakes you. Never wait inside a turn.";

const failedSendRule =
  "If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.";

export const namedSendLine = `- Send each message only to the name in the variable given for its session. ${failedSendRule}`;

export const sessionNamedSendLine = `- Send each message only to the name these rules give for its session: for the workspace session, the name the workspace script's hub or report command prints; for a connected session, the name in its variable. ${failedSendRule}`;

const readOnlyWorkspace = (dir: string) => [
  `- Workspace folder (read only): ${workspaceFolder(dir)}; never edit or write files in it`,
  "- Changes the workspace needs go to the workspace session by message",
  "- Never ask or raise anything to the user; only the workspace session talks to the user",
  `- Send every issue, question and change the workspace needs to the workspace session with SendMessage, addressed to the name \`${containerHubLine(dir)}\` prints; look it up for each message, since it changes whenever the workspace session restarts`,
  replyFallbackLine,
  sessionNamedSendLine,
];

export const connectedSessionsHeading = "## Connected sessions";

type Peer = { name: string; slug: string; tmux: string };

type Connections = readonly (readonly [string, string])[];

const peersOf = (
  slug: string,
  connections: Connections,
  containers: readonly ManifestContainer[],
  names: ReadonlyMap<string, SessionEnvNames>,
): Peer[] =>
  connections
    .flatMap(([a, b]) => (a === slug ? [b] : b === slug ? [a] : []))
    .sort()
    .flatMap((peer) => {
      const container = containers.find((candidate) => candidate.slug === peer);
      const env = names.get(peer);
      return container === undefined || env === undefined
        ? []
        : [{ name: container.name, slug: peer, tmux: env.tmux }];
    });

const peerSection = (peers: readonly Peer[]) =>
  peers.length === 0
    ? []
    : [
        "",
        connectedSessionsHeading,
        "",
        "- You may message these sessions directly with SendMessage, addressed to the name in the environment variable given per session",
        ...peers.map((peer) => `- ${peer.name} (${peer.slug}): ${peer.tmux}`),
      ];

export function workspaceClaudeMd(
  build: { name: string },
  target: SessionTarget,
  peers: readonly Peer[] = [],
): string {
  return withRules([
    `# Build ${build.name}`,
    "",
    `- Repository: ${repoFolder(target.repo)}, checked out in the folder this session starts in.`,
    `- Plugin folder: ${sessionFolder("..", target.slug)}/plugin/ from the folder this session starts in; run sessions reach it as \${CLAUDE_PLUGIN_ROOT}`,
    `- ${handoffFolderLine("session")}`,
    `- Target repo (read only while building): ${target.repo}`,
    `- Branch: ${target.branch} (${branchMode(target)})`,
    ...(target.workspace === undefined ? [] : readOnlyWorkspace(target.workspace)),
    ...peerSection(peers),
  ]);
}

export const sessionEntryHeading = (container: Pick<ManifestContainer, "name" | "slug">) =>
  `### Session container ${container.name} (${container.slug})`;

const sessionList = (containers: readonly ManifestContainer[], buildDir: string): string[] => {
  const names = sessionEnvNames(containers);
  const entries = containers.flatMap((container) => {
    const env = names.get(container.slug);
    if (container.kind !== "session" || env === undefined) return [];
    return [
      "",
      sessionEntryHeading(container),
      "",
      `- Name: ${container.name}`,
      `- Repository: ${container.repo ?? ""}`,
      `- Branch: ${container.branch ?? ""}`,
      `- Worktree: ${container.worktree ?? ""}`,
      `- Model: ${container.model}`,
      `- Variables: ${env.tmux} holds its tmux name`,
      "",
      "```sh",
      containerStartLine(buildDir, container.slug),
      "```",
    ];
  });
  if (entries.length === 0) return [];
  return [
    "",
    "## Session containers",
    "",
    "- The workspace session's environment holds each container's tmux variable below",
    "- Run a container's start command as written, from a shell, when `next` names its step; it starts the container's own Claude session in its own tmux session and returns, and that session then runs the container's Start to Stop",
    ...entries,
  ];
};

const pairList = (containers: readonly ManifestContainer[], connections: Connections) => {
  const label = (slug: string) =>
    `${containers.find((container) => container.slug === slug)?.name ?? slug} (${slug})`;
  return connections.length === 0
    ? []
    : [
        "",
        connectedSessionsHeading,
        "",
        "- Session containers joined by a connection may message each other directly",
        ...connections.map(([a, b]) => `- ${label(a)} and ${label(b)}`),
      ];
};

export const sessionStatesHeading = "## Session states";

const sessionStatesSection = (containers: readonly ManifestContainer[]) =>
  containers.some((container) => container.kind === "session")
    ? [
        "",
        sessionStatesHeading,
        "",
        `- \`$${sessionStatesVariable}\` names a file with one line per session container: its tmux name (the value of its \`FD_SESSION_<SLUG>_TMUX\`), then its state. Read it with \`cat "$${sessionStatesVariable}"\`.`,
        "- States: `not-started` (its session is not started), `running` (one of its steps is next), `waiting` (its session is up and none of its steps is next yet), `done` (it reported its end, finished or stopped; one holding neither an Agent nor a Gate is done without a session), `failed` (a step of it failed, or its tmux ended before it was done).",
        "- A session that sent you a question and ended its turn reads `running`; your reply wakes it.",
      ]
    : [];

export const sharedPartHeading = "# For every session in this workspace";
export const hubPartHeading = "# For the hub only";
export const workspaceFilesHeading = "## Workspace files";
export const runStateHeading = "## Changing run state";
export const runVariablesHeading = "## Run variables";
export const beforeActingHeading = "## Before acting";
export const reposHeading = "## Repos";
export const hubHeading = "## The hub";

const sessionLabel = (container: Pick<ManifestContainer, "name" | "slug">) =>
  `${container.name} (${container.slug})`;

const pluginOwner = (container: ManifestContainer) =>
  container.kind === "session"
    ? `session container ${sessionLabel(container)}`
    : "the workspace container";

const workspaceFiles = (ws: string, containers: readonly ManifestContainer[]) => [
  workspaceFilesHeading,
  "",
  `- Build folder: \`${ws}/\`. Every path below is in it.`,
  `- \`${flowDataPath}\`: the blueprint this build was made from. Read only.`,
  "- `manifest.json`: what was built: its containers, their steps and file hashes. Read only.",
  `- \`${reportPath}\`: what the build agents wrote and checked. Read only.`,
  `- \`${flowdeckPluginFolder}/\`: the flowdeck plugin: its commands and the workspace run script, \`${workspaceRunFile}\`.`,
  "- `runs/active`: the name of the current run, the `<run>` below, until it is closed.",
  "- `runs/<run>/`: one folder per run. `state.json` holds the run's state, `events.jsonl` its step events (append-only), `variables.json` the values recorded for it, without the defaults.",
  `- \`runs/session-states\`: one line per session container: its tmux name, then its state. The hub's \`$${sessionStatesVariable}\` names this file.`,
  ...containers.map(
    (container) =>
      `- \`${containerRoot(container)}/plugin/\`: the plugin of ${pluginOwner(container)}.`,
  ),
  "- Each container's session reaches its own plugin folder as `${CLAUDE_PLUGIN_ROOT}`: its orchestrator skill `skills/run/SKILL.md`, its agents in `agents/`, its shared skills and commands, its hooks in `hooks/`, and its manifest `.claude-plugin/plugin.json`.",
];

const runState = (ws: string) => [
  runStateHeading,
  "",
  `- The run's state changes only through the workspace run script, \`node '${ws}/${flowdeckPluginFolder}/${workspaceRunFile}' <command> '${ws}'\`: the hub through the flowdeck \`run\` skill and the lines it gives, each container session through the lines its orchestrator skill gives.`,
  "- Never edit `state.json`, `events.jsonl` or `variables.json` by hand.",
];

const runVariables = (ws: string, variables: readonly Variable[]) => [
  runVariablesHeading,
  "",
  `- Print the run's values with \`${runVariablesLine(ws)}\`.`,
  `- Record a value with \`${runVariableLine(ws, "<name>", "<value>")}\`; it refuses a value that does not fit the variable's type.`,
  "- `{{name}}` in a step means the value of the variable `name` as that print shows it: its recorded value, else its default.",
  ...(variables.length === 0
    ? ["- This build declares no variables."]
    : variables.map((variable) => `- \`${variable.name}\`: ${variableKind(variable)}`)),
];

const beforeActing = [
  beforeActingHeading,
  "",
  `- Before any decision or action, read the session states in \`runs/session-states\`, the run's state in \`runs/<run>/state.json\` and its values as \`${runVariablesHeading}\` says to print them; \`runs/<run>/variables.json\` alone lacks the defaults.`,
];

const branchMode = ({ branchCreated, base }: ContainerBranch) =>
  branchCreated ? `new from ${base}` : "existing";

const repoList = (containers: readonly ManifestContainer[], target: ContainerTarget) => {
  const byRepo = new Map<string, ManifestContainer[]>();
  for (const container of containers) {
    if (container.kind !== "session" || container.repo === undefined) continue;
    byRepo.set(container.repo, [...(byRepo.get(container.repo) ?? []), container]);
  }
  return [
    reposHeading,
    "",
    `- This workspace works in ${byRepo.size === 1 ? "1 repo" : `${byRepo.size} repos`}.`,
    ...[...byRepo].flatMap(([repo, inRepo]) => [
      `- ${repo}`,
      ...inRepo.map((container) => {
        const branch = branchOf(container, target);
        return `  - ${sessionLabel(container)}: worktree ${sessionWorktree(target.workspace, container.slug)}, branch ${branch.branch} (${branchMode(branch)})`;
      }),
    ]),
  ];
};

const theHub = [
  hubHeading,
  "",
  "- The hub is the workspace session: one per workspace, beside one Claude session per session container. It runs the workspace container's steps.",
  "- It exists so that one session sees every container and talks to the user, and the containers work in parallel without each asking the user.",
  "- Its job: start each container's session when `next` names its step, watch the session states, be the only session that talks to the user, and take every question or issue a container sends, raise it with the user or decide it, and send the decision back to that container.",
  "- In return, each container session sends its questions and issues to the hub with SendMessage, never to the user, and messages another container only when a connection joins them.",
];

const workspaceMap = (
  build: { name: string; variables: readonly Variable[] },
  target: ContainerTarget,
  containers: readonly ManifestContainer[],
) => [
  sharedPartHeading,
  "",
  `- Build ${build.name}. The hub and every container session read this part.`,
  "",
  ...workspaceFiles(target.workspace, containers),
  "",
  ...runState(target.workspace),
  "",
  ...runVariables(target.workspace, build.variables),
  "",
  ...beforeActing,
  "",
  ...repoList(containers, target),
  "",
  ...theHub,
];

const workspaceSessionClaudeMd = (
  build: { name: string; variables: readonly Variable[] },
  target: ContainerTarget,
  containers: readonly ManifestContainer[],
  connections: Connections,
): string =>
  withRules([
    ...workspaceMap(build, target, containers),
    "",
    hubPartHeading,
    "",
    "- This is the workspace session's folder; session containers read it but never write it",
    "- Plugin folder: plugin/ in this folder; run sessions reach it as ${CLAUDE_PLUGIN_ROOT}",
    "- Only this session talks to the user: raise every issue the sessions send here, coordinate the user and all sessions, and send each decision back to the session with SendMessage, addressed to the name in its tmux variable below",
    namedSendLine,
    ...sessionList(containers, target.workspace),
    ...sessionStatesSection(containers),
    ...pairList(containers, connections),
  ]);

export const reportPath = "build-report.json";

const denyEditing = (dir: string) => {
  const path = `//${workspaceFolder(dir).replace(/^\/+/, "")}/**`;
  return [`Edit(${path})`];
};

const workspaceDeny = (dir: string, realDir = dir) =>
  realDir === dir ? denyEditing(dir) : [...denyEditing(dir), ...denyEditing(realDir)];

type ContainerTarget = EmitTarget & { workspace: string };

const containerFiles = (
  container: ManifestContainer,
  build: { permissionMode: string; variables: readonly Variable[] },
  target: ContainerTarget,
  containers: readonly ManifestContainer[],
  connections: Connections,
): BuildFile[] => {
  const root = containerRoot(container);
  const session = container.kind === "session";
  const repo = session ? repoFolder(container.repo ?? "") : root;
  const scope = {
    build: container.prefix,
    repo,
    workspace: target.workspace,
    kind: container.kind,
  };
  const settings = {
    env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    permissions: {
      defaultMode: build.permissionMode,
      ...(session ? { deny: workspaceDeny(target.workspace, target.realDir) } : {}),
    },
    enableAllProjectMcpServers: true,
    ...(session ? { crossSessionInbound: "accept" } : {}),
    ...(build.permissionMode === "bypassPermissions"
      ? { skipDangerousModePermissionPrompt: true }
      : {}),
  };
  const named = { name: container.prefix };
  const claudeMd = session
    ? workspaceClaudeMd(
        named,
        {
          ...target,
          ...branchOf(container, target),
          slug: container.slug,
          repo: container.repo ?? "",
        },
        peersOf(container.slug, connections, containers, sessionEnvNames(containers)),
      )
    : workspaceSessionClaudeMd(
        { ...named, variables: build.variables },
        target,
        containers,
        connections,
      );
  const inRoot = (file: BuildFile): BuildFile => ({ ...file, path: `${root}/${file.path}` });
  return [
    orchestratorSkill(container, scope, build.variables, producedInFlow(containers)),
    ...guardHookFiles().map(inRoot),
    { path: `${root}/settings.json`, content: canonicalJson(settings) },
    {
      path: `${root}/plugin/hooks/hooks.json`,
      content: canonicalJson(
        hookSettings(runLogCommand(container.kind), session ? workspaceRunCommand : undefined),
      ),
    },
    { path: `${root}/${runLogScriptPath}`, content: target.runLogScript },
    {
      path: `${root}/plugin/.claude-plugin/plugin.json`,
      content: canonicalJson({ name: container.prefix }),
    },
    { path: `${root}/CLAUDE.md`, content: claudeMd },
  ];
};

const branchOf = (
  { slug, base }: Pick<ManifestContainer, "slug" | "base">,
  { branches, branch, branchCreated, base: targetBase }: EmitTarget,
): ContainerBranch =>
  branches?.[slug] ?? {
    branch: branch ?? "",
    branchCreated: branchCreated ?? true,
    base: base ?? targetBase ?? "",
  };

const withWorktree = (container: ManifestContainer, target: ContainerTarget): ManifestContainer => {
  if (container.kind !== "session" || container.repo === undefined) return container;
  const { branch, base } = branchOf(container, target);
  return {
    ...container,
    base,
    branch,
    worktree: sessionWorktree(target.workspace, container.slug),
  };
};

export function emit(
  lowered: ReturnType<typeof lower>,
  target: ContainerTarget,
  rootFiles: readonly BuildFile[] = [],
): BuildFile[] {
  const { settings } = lowered.manifest;
  const containers = lowered.manifest.containers.map((container) =>
    withWorktree(container, target),
  );
  const build = {
    permissionMode: settings.permissionMode,
    variables: settings.variables ?? [],
  };
  const files: BuildFile[] = [
    ...lowered.nodeFiles,
    ...rootFiles,
    ...flowdeckPluginFiles(target.workspace, target, build.variables),
    ...containers.flatMap((container) =>
      containerFiles(container, build, target, containers, lowered.manifest.connections ?? []),
    ),
  ];
  const manifest: Manifest = {
    ...lowered.manifest,
    containers,
    files: Object.fromEntries(files.map((file) => [file.path, sha256Hex(file.content)])),
  };
  return [
    ...files,
    { path: reportPath, content: canonicalJson(emptyReport()) },
    { path: "manifest.json", content: canonicalJson(manifest) },
  ].sort(byPath);
}
