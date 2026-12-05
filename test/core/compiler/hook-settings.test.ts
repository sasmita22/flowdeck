import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { guardHookFiles } from "../../../src/core/compiler/guard-hooks.js";
import {
  buildHookCommand,
  claudeCommand,
  hookCommand,
  hookSettings,
  PARENT_SESSION_VARS,
  permissionHookTimeoutSeconds,
  runLogCommand,
  sessionEnvNames,
  shellQuote,
  workspaceRunCommand,
} from "../../../src/core/compiler/hook-settings.js";
import type { ManifestContainer } from "../../../src/core/compiler/lower.js";
import { standardRules } from "../../../src/core/compiler/standard-rules.js";

describe("shellQuote", () => {
  it.each([
    ["/a b/node", "'/a b/node'"],
    ["it's", "'it'\\''s'"],
    ["/plain", "'/plain'"],
  ])("quotes %s as %s", (value, quoted) => {
    expect(shellQuote(value)).toBe(quoted);
  });
});

type GuardEntry = { matcher?: string; hooks: { type: string; command: string }[] };

const guardOn = (entries: readonly GuardEntry[], matcher: string) => {
  const matching = entries.filter((entry) => entry.matcher === matcher);
  expect(matching).toHaveLength(1);
  expect(matching[0]?.hooks).toHaveLength(1);
  return matching[0]?.hooks[0]?.command ?? "";
};

describe("hookSettings", () => {
  const command = "'/Users/x/my node/bin/node' '/Users/x/flow deck/bin/flowdeck-hook.ts'";
  const runLog = runLogCommand("workspace");
  const settings = () =>
    hookSettings(
      hookCommand({
        nodePath: "/Users/x/my node/bin/node",
        hookScriptPath: "/Users/x/flow deck/bin/flowdeck-hook.ts",
      }),
      runLog,
    );
  const runLogEntry = { hooks: [{ type: "command", command: runLog }] };

  it("waits a day for a permission answer", () => {
    expect(permissionHookTimeoutSeconds).toBe(86_400);
  });

  it("keeps one fire-and-forget hook per event kind and a timed permission hook first, unchanged", () => {
    const entry = { hooks: [{ type: "command", command }] };
    const { hooks } = settings();

    expect(hooks.Stop[0]).toStrictEqual(entry);
    expect(hooks.PreToolUse[0]).toStrictEqual(entry);
    expect(hooks.PostToolUse[0]).toStrictEqual(entry);
    expect(hooks.SubagentStop[0]).toStrictEqual(entry);
    expect(hooks.StopFailure[0]).toStrictEqual(entry);
    expect(hooks.PermissionRequest[0]).toStrictEqual({
      hooks: [
        {
          type: "command",
          command: `${command} --permission-deadline-ms=86340000`,
          timeout: 86_400,
        },
      ],
    });
  });

  it.each([
    "Stop",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "SubagentStop",
    "StopFailure",
    "PermissionRequest",
  ] as const)("runs the run log last on %s", (event) => {
    const entries = settings().hooks[event];

    expect(entries.length).toBeGreaterThan(1);
    expect(entries.at(-1)).toStrictEqual(runLogEntry);
  });

  it("keeps the rules hook after compaction and adds an unmatched run log on SessionStart", () => {
    const { SessionStart } = settings().hooks;

    expect(SessionStart).toHaveLength(2);
    expect(SessionStart[0]?.matcher).toBe("compact");
    expect(SessionStart.at(-1)).toStrictEqual(runLogEntry);
  });

  it("runs the build's env-gated hook command first on PreToolUse", () => {
    expect(hookSettings(buildHookCommand, runLog).hooks.PreToolUse[0]?.hooks[0]?.command).toBe(
      buildHookCommand,
    );
  });

  it.each(["workspace", "session"] as const)(
    "names no machine path in any %s hook command",
    (kind) => {
      const { hooks } = hookSettings(buildHookCommand, runLogCommand(kind)) as unknown as {
        hooks: Record<string, GuardEntry[]>;
      };
      const commands = Object.values(hooks).flatMap((entries) =>
        entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)),
      );

      expect(commands.length).toBeGreaterThan(0);
      for (const hookCommandText of commands) {
        expect(hookCommandText).not.toMatch(/(^|[\s"'=])[/~]/);
      }
    },
  );

  it("routes a failed tool call to the hook script exactly as a finished one", () => {
    const { hooks } = settings() as unknown as { hooks: Record<string, GuardEntry[]> };

    expect(hooks.PostToolUseFailure).toStrictEqual(hooks.PostToolUse);
  });

  it("registers the force-push guard on Bash and the rules hook after compaction, and nothing else", () => {
    const { hooks } = settings() as unknown as { hooks: Record<string, GuardEntry[]> };

    expect(Object.keys(hooks).sort()).toEqual([
      "PermissionRequest",
      "PostToolUse",
      "PostToolUseFailure",
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "Stop",
      "StopFailure",
      "SubagentStop",
    ]);
    expect(hooks.PreToolUse).toHaveLength(3);
    expect(guardOn(hooks.PreToolUse ?? [], "Bash")).toContain(
      "${CLAUDE_PLUGIN_ROOT}/hooks/no-force-push.sh",
    );
    expect(hooks.SessionStart).toHaveLength(2);
    expect(guardOn(hooks.SessionStart ?? [], "compact")).toContain(
      "${CLAUDE_PLUGIN_ROOT}/hooks/rules-after-compact.sh",
    );
  });

  describe("with the workspace run script, as a session container registers it", () => {
    const sessionRunLog = runLogCommand("session");
    const withWorkspaceRun = () =>
      hookSettings(buildHookCommand, sessionRunLog, workspaceRunCommand);
    const lastCommand = (entries: readonly GuardEntry[]) =>
      entries.at(-1)?.hooks.map((hook) => hook.command);

    it("runs the workspace script from the plugin root with the workspace three folders up", () => {
      expect(workspaceRunCommand("guard")).toBe(
        'node "${CLAUDE_PLUGIN_ROOT}/../../../.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs" guard "${CLAUDE_PLUGIN_ROOT}/../../.."',
      );
    });

    it.each([
      ["PreToolUse", "guard"],
      ["PostToolUse", "outcome"],
      ["PostToolUseFailure", "outcome"],
      ["SessionStart", "session-start"],
      ["SessionEnd", "session-end"],
    ] as const)("ends %s with %s", (event, mode) => {
      expect(lastCommand(withWorkspaceRun().hooks[event])).toEqual([workspaceRunCommand(mode)]);
    });

    it("keeps every event's entries before the workspace script as they were", () => {
      const without = hookSettings(buildHookCommand, sessionRunLog).hooks;
      const withRun = withWorkspaceRun().hooks;

      for (const event of Object.keys(without) as (keyof typeof without)[]) {
        const added = [
          "PreToolUse",
          "PostToolUse",
          "PostToolUseFailure",
          "SessionStart",
          "SessionEnd",
        ].includes(event)
          ? 1
          : 0;
        expect(withRun[event].slice(0, withRun[event].length - added), event).toStrictEqual(
          without[event],
        );
      }
      expect(withRun.PreToolUse[0]?.hooks[0]?.command).toBe(buildHookCommand);
    });

    it("is today's settings without the third argument", () => {
      expect(hookSettings(buildHookCommand, sessionRunLog)).toStrictEqual(
        hookSettings(buildHookCommand, sessionRunLog, undefined),
      );
      expect(JSON.stringify(hookSettings(buildHookCommand, sessionRunLog))).not.toContain(
        "flowdeck-workspace-run",
      );
    });
  });

  describe("guard commands, run from a plugin folder as the build writes it", () => {
    const pluginRoot = () => {
      const folder = mkdtempSync(join(tmpdir(), "fd plugin "));
      for (const file of guardHookFiles()) {
        const path = join(folder, file.path.replace(/^plugin\//, ""));
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, file.content);
      }
      return folder;
    };

    const runGuard = (event: string, matcher: string, input: unknown) => {
      const { hooks } = settings() as unknown as { hooks: Record<string, GuardEntry[]> };
      const folder = pluginRoot();
      try {
        return spawnSync("/bin/sh", ["-c", guardOn(hooks[event] ?? [], matcher)], {
          env: { PATH: process.env.PATH ?? "", CLAUDE_PLUGIN_ROOT: folder },
          input: JSON.stringify(input),
          encoding: "utf8",
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    };

    it("denies a force push", () => {
      const result = runGuard("PreToolUse", "Bash", {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push --force" },
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('"permissionDecision":"deny"');
    });

    it("prints the flow rules after compaction", () => {
      const result = runGuard("SessionStart", "compact", {
        hook_event_name: "SessionStart",
        source: "compact",
      });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(standardRules.text);
    });
  });

  it("ends the hook's own deadline a minute before Claude Code's timeout", () => {
    expect(settings().hooks.PermissionRequest[0]?.hooks).toStrictEqual([
      {
        type: "command",
        command: `${command} --permission-deadline-ms=${(permissionHookTimeoutSeconds - 60) * 1000}`,
        timeout: permissionHookTimeoutSeconds,
      },
    ]);
  });
});

describe("runLogCommand", () => {
  it("runs the workspace plugin's run-log script on the build folder two levels up", () => {
    expect(runLogCommand("workspace")).toBe(
      `node "\${CLAUDE_PLUGIN_ROOT}/hooks/flowdeck-run-log.cjs" "\${CLAUDE_PLUGIN_ROOT}/../.."`,
    );
  });

  it("points a session plugin's run log at the build folder three levels up", () => {
    expect(runLogCommand("session")).toBe(
      `node "\${CLAUDE_PLUGIN_ROOT}/hooks/flowdeck-run-log.cjs" "\${CLAUDE_PLUGIN_ROOT}/../../.."`,
    );
  });

  it("marks no session as the app's", async () => {
    expect(await import("../../../src/core/compiler/hook-settings.js")).not.toHaveProperty(
      "appSessionRunLogFlag",
    );
  });
});

describe("the build's hook command", () => {
  it("names no machine path", () => {
    expect(buildHookCommand).not.toMatch(/\//);
  });

  it("runs the node and hook script that the session's environment names, spaces and all", () => {
    const folder = mkdtempSync(join(tmpdir(), "fd hook "));
    try {
      const script = join(folder, "my hook.cjs");
      writeFileSync(script, "process.stdout.write('hook ran ' + process.argv.slice(2).join(' '))");

      const output = execFileSync("/bin/sh", ["-c", `${buildHookCommand} --flag`], {
        env: {
          PATH: "",
          FLOWDECK_HOOK_NODE: process.execPath,
          FLOWDECK_HOOK_SCRIPT: script,
        },
        encoding: "utf8",
      });

      expect(output).toBe("hook ran --flag");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  const quietly = (env: Record<string, string>) =>
    spawnSync("/bin/sh", ["-c", `${buildHookCommand} --flag`], {
      env: { PATH: "", ...env },
      input: JSON.stringify({ hook_event_name: "Stop" }),
      encoding: "utf8",
    });

  it("exits 0 and prints nothing when the session's environment names no node and no hook script", () => {
    const result = quietly({});

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it.each([
    ["only the node", { FLOWDECK_HOOK_NODE: process.execPath }],
    ["only the hook script", { FLOWDECK_HOOK_SCRIPT: "/nowhere/flowdeck-hook.cjs" }],
  ])("exits 0 and prints nothing when the environment names %s", (_, env) => {
    const result = quietly(env);

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });
});

const manifestContainer = (kind: ManifestContainer["kind"], slug: string): ManifestContainer => ({
  kind,
  name: slug,
  slug,
  prefix: `fix-login-${slug}`,
  model: "sonnet",
  nodes: [],
  wires: [],
  orchestrator: `sessions/${slug}/plugin/skills/run/SKILL.md`,
});

describe("sessionEnvNames", () => {
  it("names only a tmux variable for each session container, and none for the workspace", () => {
    expect(
      sessionEnvNames([
        manifestContainer("workspace", "workspace"),
        manifestContainer("session", "android"),
      ]),
    ).toStrictEqual(new Map([["android", { tmux: "FD_SESSION_ANDROID_TMUX" }]]));
  });

  it("upper-cases the slug and turns each run of other characters into one underscore", () => {
    expect(sessionEnvNames([manifestContainer("session", "my-app")]).get("my-app")).toStrictEqual({
      tmux: "FD_SESSION_MY_APP_TMUX",
    });
  });

  it("adds _2 to the later of two slugs that sanitise alike", () => {
    const names = sessionEnvNames([
      manifestContainer("session", "my-app"),
      manifestContainer("session", "my.app"),
    ]);

    expect(names.get("my-app")).toStrictEqual({ tmux: "FD_SESSION_MY_APP_TMUX" });
    expect(names.get("my.app")).toStrictEqual({ tmux: "FD_SESSION_MY_APP_2_TMUX" });
  });
});

describe("claudeCommand with a rules file", () => {
  const session = { sessionId: "s1", model: "haiku" };
  const settings = "/w/sessions/android/settings.json";
  const plugins = ["/w/sessions/android/plugin"];
  const addDirs = ["/w/workspace", "/w/runs"];
  const unset = PARENT_SESSION_VARS.map((name) => `-u ${name}`).join(" ");
  const withoutRules = `env ${unset} claude --session-id s1 --model 'haiku' --settings '/w/sessions/android/settings.json' --plugin-dir '/w/sessions/android/plugin' --add-dir '/w/workspace' --add-dir '/w/runs'`;

  it("appends the rules file's contents as the system prompt, after the added folders", () => {
    expect(
      claudeCommand(
        session,
        settings,
        plugins,
        undefined,
        addDirs,
        "/w/sessions/android/CLAUDE.md",
      ),
    ).toBe(`${withoutRules} --append-system-prompt "$(cat '/w/sessions/android/CLAUDE.md')"`);
  });

  it("starts claude exactly as before without a rules file", () => {
    expect(claudeCommand(session, settings, plugins, undefined, addDirs)).toBe(withoutRules);
  });
});
