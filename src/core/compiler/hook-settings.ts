import { noForcePushPath, rulesAfterCompactPath } from "./guard-hooks.js";
import type { ManifestContainer } from "./lower.js";
import { pluginCopiesFolder } from "./plugin-copies.js";

type HookEntry = {
  matcher?: string;
  hooks: { type: "command"; command: string; timeout?: number }[];
}[];

export type HookSettings = {
  hooks: {
    Stop: HookEntry;
    PreToolUse: HookEntry;
    PostToolUse: HookEntry;
    PostToolUseFailure: HookEntry;
    SubagentStop: HookEntry;
    StopFailure: HookEntry;
    PermissionRequest: HookEntry;
    SessionStart: HookEntry;
    SessionEnd: HookEntry;
  };
};

export const permissionHookTimeoutSeconds = 86_400;

const permissionDeadlineMs = (permissionHookTimeoutSeconds - 60) * 1000;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

type HookPaths = { nodePath: string; hookScriptPath: string };

const nodeVariable = "FLOWDECK_HOOK_NODE";
const scriptVariable = "FLOWDECK_HOOK_SCRIPT";

export const buildHookCommand = `[ -z "$${nodeVariable}" ] || [ -z "$${scriptVariable}" ] || "$${nodeVariable}" "$${scriptVariable}"`;

export function hookCommand(paths: HookPaths): string {
  return `${shellQuote(paths.nodePath)} ${shellQuote(paths.hookScriptPath)}`;
}

const guard = (matcher: string, script: string): HookEntry[number] => ({
  matcher,
  hooks: [{ type: "command", command: `bash "\${CLAUDE_PLUGIN_ROOT}/${script}"` }],
});

export const runLogScriptPath = "plugin/hooks/flowdeck-run-log.cjs";

const workspaceUp: Record<ManifestContainer["kind"], string> = {
  workspace: "../..",
  session: "../../..",
};

export function runLogCommand(kind: ManifestContainer["kind"]): string {
  const script = runLogScriptPath.replace(/^plugin\//, "");
  return `node "\${CLAUDE_PLUGIN_ROOT}/${script}" "\${CLAUDE_PLUGIN_ROOT}/${workspaceUp[kind]}"`;
}

export function workspaceRunCommand(mode: string): string {
  const script = `${pluginCopiesFolder}/flowdeck/hooks/flowdeck-workspace-run.cjs`;
  const ws = `\${CLAUDE_PLUGIN_ROOT}/${workspaceUp.session}`;
  return `node "${ws}/${script}" ${mode} "${ws}"`;
}

const single = (command: string): HookEntry => [{ hooks: [{ type: "command", command }] }];

export function hookSettings(
  command: string,
  runLog?: string,
  workspaceRun?: (mode: string) => string,
): HookSettings {
  const runLogEntries: HookEntry = runLog === undefined ? [] : single(runLog);
  const run = (mode: string): HookEntry =>
    workspaceRun === undefined ? [] : single(workspaceRun(mode));
  const socket: HookEntry[number] = { hooks: [{ type: "command", command }] };
  const entry: HookEntry = [socket, ...runLogEntries];
  const permission: HookEntry = [
    {
      hooks: [
        {
          type: "command",
          command: `${command} --permission-deadline-ms=${permissionDeadlineMs}`,
          timeout: permissionHookTimeoutSeconds,
        },
      ],
    },
    ...runLogEntries,
  ];
  return {
    hooks: {
      Stop: entry,
      PreToolUse: [
        socket,
        guard("Bash", noForcePushPath.replace(/^plugin\//, "")),
        ...runLogEntries,
        ...run("guard"),
      ],
      PostToolUse: [...entry, ...run("outcome")],
      PostToolUseFailure: [...entry, ...run("outcome")],
      SubagentStop: entry,
      StopFailure: entry,
      PermissionRequest: permission,
      SessionStart: [
        guard("compact", rulesAfterCompactPath.replace(/^plugin\//, "")),
        ...runLogEntries,
        ...run("session-start"),
      ],
      SessionEnd: [...runLogEntries, ...run("session-end")],
    },
  };
}

export const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

export type ClaudeSession = { sessionId: string; model?: string; resume?: boolean; name?: string };

export function claudeCommand(
  { sessionId, model, resume, name }: ClaudeSession,
  settingsPath?: string,
  pluginDirs: readonly string[] = [],
  mcpConfigPath?: string,
  addDir: readonly string[] = [],
  rulesFile?: string,
): string {
  const unset = PARENT_SESSION_VARS.map((name) => `-u ${name}`).join(" ");
  const settings = settingsPath === undefined ? "" : ` --settings ${shellQuote(settingsPath)}`;
  const plugin = pluginDirs.map((dir) => ` --plugin-dir ${shellQuote(dir)}`).join("");
  const modelFlag = model === undefined ? "" : ` --model ${shellQuote(model)}`;
  const mcp =
    mcpConfigPath === undefined
      ? ""
      : ` --mcp-config ${shellQuote(mcpConfigPath)} --strict-mcp-config`;
  const added = addDir.map((dir) => ` --add-dir ${shellQuote(dir)}`).join("");
  const rules =
    rulesFile === undefined ? "" : ` --append-system-prompt "$(cat ${shellQuote(rulesFile)})"`;
  const session = resume === true ? `--resume ${sessionId}` : `--session-id ${sessionId}`;
  const nameFlag = name === undefined ? "" : ` --name ${name}`;
  return `env ${unset} claude ${session}${nameFlag}${modelFlag}${settings}${plugin}${added}${rules}${mcp}`;
}

export type SessionEnvNames = { tmux: string };

const envSlug = (slug: string) => slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_");

export function sessionEnvNames(
  containers: readonly Pick<ManifestContainer, "kind" | "slug">[],
): Map<string, SessionEnvNames> {
  const taken = new Set<string>();
  const names = new Map<string, SessionEnvNames>();
  for (const { kind, slug } of containers) {
    if (kind !== "session") continue;
    const base = `FD_SESSION_${envSlug(slug)}`;
    let stem = base;
    for (let n = 2; taken.has(stem); n += 1) stem = `${base}_${n}`;
    taken.add(stem);
    names.set(slug, { tmux: `${stem}_TMUX` });
  }
  return names;
}

export const sessionStatesVariable = "FD_SESSION_STATES";
