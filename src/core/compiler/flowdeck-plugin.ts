import { workspaceFolder } from "../run/workspace.js";
import { canonicalJson } from "./canonical-json.js";
import type { HookSettings } from "./hook-settings.js";
import type { BuildFile } from "./lower.js";
import { pluginCopiesFolder } from "./plugin-copies.js";

export const flowdeckPluginFolder = `${pluginCopiesFolder}/flowdeck`;

export type FlowdeckPluginScripts = { workspaceRunScript: string; runLogScript: string };

const workspaceRunFile = "hooks/flowdeck-workspace-run.cjs";
const runLogFile = "hooks/flowdeck-run-log.cjs";

const fromPluginRoot = `"\${CLAUDE_PLUGIN_ROOT}/../../.."`;

const hookCommand = (mode: string) =>
  `node "\${CLAUDE_PLUGIN_ROOT}/${workspaceRunFile}" ${mode} ${fromPluginRoot}`;

const runLogHook = `node "\${CLAUDE_PLUGIN_ROOT}/${runLogFile}" ${fromPluginRoot}`;

const workspaceRunModes: Partial<Record<keyof HookSettings["hooks"], string>> = {
  PreToolUse: "guard",
  PostToolUse: "outcome",
  PostToolUseFailure: "outcome",
  SessionStart: "session-start",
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

const commandSkills = (ws: string): BuildFile[] => {
  const script = `node "${ws}/${flowdeckPluginFolder}/${workspaceRunFile}"`;
  const run = (mode: string) => `${script} ${mode} "${ws}"`;
  return [
    skillFile(
      "run",
      "Runs this build's flow from Start to Stop in this terminal, one step at a time. Use when /flowdeck:run is typed with a brief.",
      [
        "# Run this build",
        "",
        "1. Open the run with the brief, given on stdin exactly as below. If the script refuses, show its reason and stop.",
        "",
        "```sh",
        `${run("open")} <<'BRIEF'`,
        "$ARGUMENTS",
        "BRIEF",
        "```",
        "",
        `2. Ask for the next steps with \`${run("next")}\`. It lists each step with its container, worktree and expected branch.`,
        `   - For an Agent step, \`cd\` into its container's worktree (${ws}/<slug>, or ${workspaceFolder(ws)} for the workspace container), then dispatch it the way that container's orchestrator skill (plugin/skills/run/SKILL.md in its container folder) does: the Agent tool with \`subagent_type\` \`<prefix>:<piece>\` and a prompt whose first line is \`NODE <id>\`.`,
        "   - Ask each Gate and Loop question in this chat, worded as that orchestrator skill words it.",
        "   - If a call is blocked, show the reason and do what it says.",
        "   - Repeat until no step is left.",
        `3. At the flow's end, or when a Gate ends the run, close it with \`${run("close")}\`.`,
        `4. Switch a worktree's branch only when the user asks. Confirm first, then run \`${script} switch "${ws}" <slug> <branch>\`.`,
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

export function flowdeckPluginFiles(ws: string, scripts: FlowdeckPluginScripts): BuildFile[] {
  return [
    {
      path: `${flowdeckPluginFolder}/.claude-plugin/plugin.json`,
      content: canonicalJson({ name: "flowdeck" }),
    },
    ...commandSkills(ws),
    { path: `${flowdeckPluginFolder}/hooks/hooks.json`, content: canonicalJson(hooksJson()) },
    { path: `${flowdeckPluginFolder}/${workspaceRunFile}`, content: scripts.workspaceRunScript },
    { path: `${flowdeckPluginFolder}/${runLogFile}`, content: scripts.runLogScript },
    {
      path: ".claude/settings.json",
      content: canonicalJson({ env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } }),
    },
  ];
}
