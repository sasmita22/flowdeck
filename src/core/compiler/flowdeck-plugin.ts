import type { Variable } from "../flow/variables.js";
import type { ContainerEnd, LoopDecision } from "../run/run-folder.js";
import { workspaceFolder } from "../run/workspace.js";
import { canonicalJson } from "./canonical-json.js";
import { sessionStatesVariable, shellQuote, type HookSettings } from "./hook-settings.js";
import type { BuildFile } from "./lower.js";
import { pluginCopiesFolder } from "./plugin-copies.js";

export const flowdeckPluginFolder = `${pluginCopiesFolder}/flowdeck`;

export type FlowdeckPluginScripts = { workspaceRunScript: string; runLogScript: string };

export const workspaceRunFile = "hooks/flowdeck-workspace-run.cjs";
const runLogFile = "hooks/flowdeck-run-log.cjs";

export const containerStartLine = (ws: string, slug: string): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "start",
    shellQuote(ws),
    shellQuote(slug),
  ].join(" ");

export const containerReportLine = (ws: string, slug: string, end: ContainerEnd): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "report",
    shellQuote(ws),
    shellQuote(slug),
    end,
  ].join(" ");

export const containerRoundLine = (
  ws: string,
  slug: string,
  loop: string,
  decision: LoopDecision,
): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "round",
    shellQuote(ws),
    shellQuote(slug),
    shellQuote(loop),
    decision,
  ].join(" ");

export const containerHubLine = (ws: string): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "hub",
    shellQuote(ws),
  ].join(" ");

export const runVariableLine = (ws: string, name: string, value: string): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "variable",
    shellQuote(ws),
    shellQuote(name),
    shellQuote(value),
  ].join(" ");

export const runVariablesLine = (ws: string): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "variables",
    shellQuote(ws),
  ].join(" ");

export const runCloseLine = (ws: string): string =>
  [
    "node",
    shellQuote(`${ws}/${flowdeckPluginFolder}/${workspaceRunFile}`),
    "close",
    shellQuote(ws),
  ].join(" ");

const fromPluginRoot = `"\${CLAUDE_PLUGIN_ROOT}/../../.."`;

const hookCommand = (mode: string) =>
  `node "\${CLAUDE_PLUGIN_ROOT}/${workspaceRunFile}" ${mode} ${fromPluginRoot}`;

const runLogHook = `node "\${CLAUDE_PLUGIN_ROOT}/${runLogFile}" ${fromPluginRoot}`;

const workspaceRunModes: Partial<Record<keyof HookSettings["hooks"], string>> = {
  PreToolUse: "guard",
  PostToolUse: "outcome",
  PostToolUseFailure: "outcome",
  SessionStart: "session-start",
  SessionEnd: "session-end",
};

const runLogEvents: (keyof HookSettings["hooks"])[] = [
  "Stop",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStop",
  "StopFailure",
  "PermissionRequest",
  "SessionStart",
  "SessionEnd",
];

const entry = (command: string) => ({ hooks: [{ type: "command", command }] });

const hooksJson = () => ({
  hooks: Object.fromEntries(
    runLogEvents.map((event) => {
      const mode = workspaceRunModes[event];
      return [
        event,
        [...(mode === undefined ? [] : [entry(hookCommand(mode))]), entry(runLogHook)],
      ];
    }),
  ),
});

const skillFile = (name: string, description: string, body: readonly string[]): BuildFile => ({
  path: `${flowdeckPluginFolder}/skills/${name}/SKILL.md`,
  content: [
    "---",
    `name: ${JSON.stringify(name)}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    ...body,
    "",
  ].join("\n"),
});

export const variableKind = (variable: Variable): string => {
  const type = variable.type === "enum" ? `enum (${variable.options.join(", ")})` : variable.type;
  const mode =
    variable.mode === "mandatory"
      ? "Mandatory"
      : variable.default === undefined
        ? "Optional"
        : `Optional, default ${variable.default}`;
  return `${type}, ${mode}`;
};

const flagLine = (variable: Variable): string =>
  `  - \`--${variable.name} <value>\`: ${variableKind(variable)}`;

const commandSkills = (ws: string, variables: readonly Variable[]): BuildFile[] => {
  const script = `node "${ws}/${flowdeckPluginFolder}/${workspaceRunFile}"`;
  const run = (mode: string) => `${script} ${mode} "${ws}"`;
  return [
    skillFile(
      "run",
      "Runs this build's flow from Start to Stop in this terminal, one step at a time. Use when /flowdeck:run is typed with a brief.",
      [
        "# Run this build",
        "",
        "1. The command is `/flowdeck:run <brief> --<name> <value>`, with one flag per variable given. Open the run with the whole text, given on stdin exactly as below. If the script refuses, show its reason and stop.",
        "",
        "```sh",
        `${run("open")} <<'BRIEF'`,
        "$ARGUMENTS",
        "BRIEF",
        "```",
        "",
        `2. Read ${workspaceFolder(ws)}/CLAUDE.md for the session list, the session states and the messaging rules.`,
        `3. Ask for the next steps with \`${run("next")}\`. It lists each step with its container, worktree and expected branch.`,
        "   - If `next` says a container stopped the run, start no step: tell the user, then close the run (step 4).",
        `   - For an Agent step of the workspace container, \`cd\` into ${workspaceFolder(ws)}, then dispatch it the way its orchestrator skill (plugin/skills/run/SKILL.md in that folder) does: the Agent tool with \`subagent_type\` \`<prefix>:<piece>\` and a prompt whose first line is \`NODE <id>\`.`,
        "   - Never dispatch a step of a session container yourself. If its session is not started, run the start line `next` prints for it, once; that container's own session runs its steps.",
        "   - Ask each Gate and Loop question of the workspace container in this chat, worded as its orchestrator skill words it.",
        `   - Before the first step, settle each variable the start block \`open\` printed names, as the workspace container's orchestrator skill says, recording each value with \`${run("variable")} <name> <value>\`.`,
        "   - If a call is blocked, show the reason and do what it says.",
        `   - When every step \`next\` lists belongs to a session container whose session is started, end your turn; each container's session messages you one line when its run ends. On each message, read \`$${sessionStatesVariable}\`, then:`,
        "     - `<slug> finished`: run `next` again.",
        "     - `<slug> stopped at NODE <id>: <what the step shows>`: show it to the user, then close the run (step 4).",
        `     - \`<slug> refused: <reason>\`: show the reason and what \`${run("status")}\` prints to the user, and end your turn; never close a failed run.`,
        "     - Any other message: answer it by the messaging rules in CLAUDE.md.",
        "   - Repeat until no step is left.",
        `4. At the flow's end, or when a Gate ends the run, close it with \`${run("close")}\`.`,
        `5. Switch a worktree's branch only when the user asks. Confirm first, then run \`${script} switch "${ws}" <slug> <branch>\`.`,
      ],
    ),
    skillFile("status", "Shows where this build's run is. Use when /flowdeck:status is typed.", [
      "# Run status",
      "",
      `Run \`${run("status")}\` and show its output as is.`,
    ]),
    skillFile(
      "stop",
      "Stops this build's run so no further step starts. Use when /flowdeck:stop is typed.",
      ["# Stop the run", "", `Run \`${run("stop")}\` and show its output as is.`],
    ),
    skillFile(
      "help",
      "Lists the five /flowdeck: commands of this build. Use when /flowdeck:help is typed.",
      [
        "# Flowdeck commands",
        "",
        "- `/flowdeck:run <brief>`: run this build's flow with the brief",
        ...variables.map(flagLine),
        "- `/flowdeck:status`: show where the run is",
        "- `/flowdeck:stop`: stop the run",
        "- `/flowdeck:help`: list these commands",
        "- `/flowdeck:edit <change>`: change this build's pieces, then re-lock it",
      ],
    ),
    skillFile(
      "edit",
      "Changes this build's pieces and re-locks it. Use when /flowdeck:edit is typed with a change.",
      [
        "# Edit this build",
        "",
        `1. Run \`${run("edit")}\`. If it refuses, show its reason and stop.`,
        `2. Make only the asked change, and only in the container plugin/ folders and CLAUDE.md files under ${ws}. Never change flow.json, manifest.json, .claude/, runs/, a worktree or anything outside ${ws}.`,
        `3. Re-lock the build with \`${run("relock")}\`.`,
      ],
    ),
  ];
};

export function flowdeckPluginFiles(
  ws: string,
  scripts: FlowdeckPluginScripts,
  variables: readonly Variable[] = [],
): BuildFile[] {
  return [
    {
      path: `${flowdeckPluginFolder}/.claude-plugin/plugin.json`,
      content: canonicalJson({ name: "flowdeck" }),
    },
    ...commandSkills(ws, variables),
    { path: `${flowdeckPluginFolder}/hooks/hooks.json`, content: canonicalJson(hooksJson()) },
    { path: `${flowdeckPluginFolder}/${workspaceRunFile}`, content: scripts.workspaceRunScript },
    { path: `${flowdeckPluginFolder}/${runLogFile}`, content: scripts.runLogScript },
    {
      path: ".claude/settings.json",
      content: canonicalJson({ env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } }),
    },
  ];
}
