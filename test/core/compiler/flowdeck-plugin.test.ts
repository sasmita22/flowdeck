import { describe, expect, it } from "vitest";
import { flowdeckPluginFiles } from "../../../src/core/compiler/flowdeck-plugin.js";
import { hookSettings } from "../../../src/core/compiler/hook-settings.js";

const ws = "/fd-home/workspaces/b-login";
const workspaceRunScript = "module.exports = 'workspace run';\n";
const runLogScript = "module.exports = 'run log';\n";

const files = () => flowdeckPluginFiles(ws, { workspaceRunScript, runLogScript });

const plugin = ".claude/skills/flowdeck";
const commands = ["run", "status", "stop", "help", "edit"];

const fileAt = (path: string) => {
  const all = files();
  expect(all.map((file) => file.path)).toContain(path);
  return all.find((file) => file.path === path)?.content ?? "";
};

const skill = (name: string) => fileAt(`${plugin}/skills/${name}/SKILL.md`);

const slashCommands = (text: string) => [
  ...new Set(
    [...text.matchAll(/(?<![\w/.:-])\/[a-z][\w-]*(?::[\w-]+)?(?![\w/.:-])/g)].map(
      ([match]) => match,
    ),
  ),
];

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const script = `node "${ws}/${plugin}/hooks/flowdeck-workspace-run.cjs"`;
const fromPlugin = (mode: string) =>
  `node "\${CLAUDE_PLUGIN_ROOT}/hooks/flowdeck-workspace-run.cjs" ${mode} "\${CLAUDE_PLUGIN_ROOT}/../../.."`;
const runLogFromPlugin = `node "\${CLAUDE_PLUGIN_ROOT}/hooks/flowdeck-run-log.cjs" "\${CLAUDE_PLUGIN_ROOT}/../../.."`;

type Hooks = Record<string, { matcher?: string; hooks: { command: string }[] }[]>;

const hooks = () => (JSON.parse(fileAt(`${plugin}/hooks/hooks.json`)) as { hooks: Hooks }).hooks;

const commandsOn = (event: string) =>
  (hooks()[event] ?? []).flatMap((entry) => entry.hooks.map((hook) => hook.command));

describe("flowdeckPluginFiles", () => {
  it("lays down the flowdeck plugin's manifest, five skills, hooks and both scripts, and the workspace settings", () => {
    expect(
      files()
        .map((file) => file.path)
        .sort(),
    ).toStrictEqual(
      [
        `${plugin}/.claude-plugin/plugin.json`,
        ...commands.map((name) => `${plugin}/skills/${name}/SKILL.md`),
        `${plugin}/hooks/hooks.json`,
        `${plugin}/hooks/flowdeck-workspace-run.cjs`,
        `${plugin}/hooks/flowdeck-run-log.cjs`,
        ".claude/settings.json",
      ].sort(),
    );
  });

  it("names the plugin flowdeck", () => {
    expect(JSON.parse(fileAt(`${plugin}/.claude-plugin/plugin.json`))).toStrictEqual({
      name: "flowdeck",
    });
  });

  it("ships both scripts as given", () => {
    expect(fileAt(`${plugin}/hooks/flowdeck-workspace-run.cjs`)).toBe(workspaceRunScript);
    expect(fileAt(`${plugin}/hooks/flowdeck-run-log.cjs`)).toBe(runLogScript);
  });

  it("turns background tasks off for a plain claude started in the workspace", () => {
    expect(JSON.parse(fileAt(".claude/settings.json"))).toStrictEqual({
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
    });
  });

  describe("commands", () => {
    it("lists exactly the five /flowdeck: commands in help", () => {
      expect(slashCommands(skill("help")).sort()).toStrictEqual(
        [
          "/flowdeck:run",
          "/flowdeck:status",
          "/flowdeck:stop",
          "/flowdeck:help",
          "/flowdeck:edit",
        ].sort(),
      );
    });

    it("has a skill folder for every command help lists, and no other", () => {
      const folders = files()
        .map(
          (file) =>
            file.path.match(/^\.claude\/skills\/flowdeck\/skills\/([^/]+)\/SKILL\.md$/)?.[1],
        )
        .filter((name) => name !== undefined)
        .map((name) => `/flowdeck:${name}`);

      expect(folders.sort()).toStrictEqual(slashCommands(skill("help")).sort());
    });

    it.each(commands)("names only /flowdeck: commands in the %s skill", (name) => {
      for (const command of slashCommands(skill(name))) {
        expect(command, name).toMatch(/^\/flowdeck:/);
      }
    });

    it.each([
      ["run", ["open", "next", "close"]],
      ["status", ["status"]],
      ["stop", ["stop"]],
      ["edit", ["edit", "relock"]],
    ])(
      "runs the workspace script by its absolute path on this workspace in the %s skill",
      (name, modes) => {
        for (const mode of modes) {
          expect(skill(name), mode).toContain(`${script} ${mode} "${ws}"`);
        }
      },
    );

    it("switches a worktree's branch through the script in the run skill", () => {
      expect(skill("run")).toContain(`${script} switch "${ws}" `);
    });

    it("hands the brief to open on stdin through a quoted heredoc, never as an argument", () => {
      const text = skill("run");

      expect(text).toMatch(
        new RegExp(
          `${literal(`${script} open "${ws}"`)} <<-?'([A-Za-z_]+)'\\n[\\s\\S]*\\n\\1(\\n|$)`,
        ),
      );
      for (const line of text
        .split("\n")
        .filter((line) => line.includes("flowdeck-workspace-run"))) {
        expect(line).not.toContain("$ARGUMENTS");
      }
    });
  });

  describe("hooks", () => {
    it("guards every tool call with the workspace script", () => {
      expect(commandsOn("PreToolUse")).toContain(fromPlugin("guard"));
    });

    it.each(["PostToolUse", "PostToolUseFailure"])("records each step's outcome on %s", (event) => {
      expect(commandsOn(event)).toContain(fromPlugin("outcome"));
    });

    it("starts each session through the workspace script", () => {
      expect(commandsOn("SessionStart")).toContain(fromPlugin("session-start"));
    });

    it("logs the run on exactly the events the container hooks log it on", () => {
      const runLogEvents = Object.entries(hookSettings("socket", "run-log").hooks)
        .filter(([, entries]) =>
          entries.some((entry) => entry.hooks.some((hook) => hook.command === "run-log")),
        )
        .map(([event]) => event)
        .sort();

      const logged = Object.keys(hooks())
        .filter((event) => commandsOn(event).includes(runLogFromPlugin))
        .sort();

      expect(logged).toStrictEqual(runLogEvents);
    });
  });
});
