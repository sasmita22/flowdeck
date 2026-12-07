import { describe, expect, it } from "vitest";
import {
  containerHubLine,
  containerReportLine,
  containerRoundLine,
  containerStartLine,
  runCloseLine,
  runVariableLine,
  runVariablesLine,
  flowdeckPluginFiles,
} from "../../../src/core/compiler/flowdeck-plugin.js";
import type { Variable } from "../../../src/core/flow/variables.js";
import {
  hookSettings,
  sessionStatesVariable,
  shellQuote,
} from "../../../src/core/compiler/hook-settings.js";

const ws = "/fd-home/workspaces/b-login";
const workspaceRunScript = "module.exports = 'workspace run';\n";
const runLogScript = "module.exports = 'run log';\n";

const files = (variables: Variable[] = []) =>
  flowdeckPluginFiles(ws, { workspaceRunScript, runLogScript }, variables);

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

    it("describes the run command as a brief followed by one flag per variable", () => {
      expect(skill("run")).toContain("/flowdeck:run <brief> --<name> <value>");
    });

    it("hands open the raw arguments, flags included, on their own line of the heredoc", () => {
      expect(skill("run")).toContain(`${script} open "${ws}" <<'BRIEF'\n$ARGUMENTS\nBRIEF`);
    });

    it("never mentions run choices or auto mode in the run skill", () => {
      expect(skill("run")).not.toMatch(/run choices|auto mode|auto-mode|name=value/i);
    });

    describe("the help skill's run flags", () => {
      const declared: Variable[] = [
        { name: "ticket", type: "text", options: [], mode: "mandatory" },
        { name: "env", type: "enum", options: ["dev", "prod"], mode: "optional", default: "dev" },
        { name: "use-e2e", type: "true/false", options: [], mode: "optional" },
      ];
      const help = (variables: Variable[]) =>
        files(variables).find((file) => file.path === `${plugin}/skills/help/SKILL.md`)?.content ??
        "";
      const flagLine = (name: string) =>
        help(declared)
          .split("\n")
          .find((line) => line.includes(`--${name} `)) ?? "";

      it("lists one flag per declared variable, with its type and whether it is Mandatory", () => {
        expect(flagLine("ticket")).toContain("text");
        expect(flagLine("ticket")).toContain("Mandatory");
        expect(flagLine("use-e2e")).toContain("true/false");
        expect(flagLine("use-e2e")).toContain("Optional");
      });

      it("gives an Optional flag's default", () => {
        expect(flagLine("env")).toContain("enum");
        expect(flagLine("env")).toContain("Optional");
        expect(flagLine("env")).toContain("dev");
      });

      it("lists each declared variable's flag once", () => {
        for (const { name } of declared) {
          expect(
            help(declared)
              .split("\n")
              .filter((line) => line.includes(`--${name} `)),
            name,
          ).toHaveLength(1);
        }
      });

      it("lists no flag when no variable is declared", () => {
        expect(help([])).not.toMatch(/--[a-z]/i);
      });
    });

    describe("the run skill and the session containers", () => {
      const lines = () => skill("run").split("\n");
      const lineWith = (...words: string[]) =>
        lines().find((line) => words.every((word) => line.includes(word))) ?? "";

      it("sends the hub to the workspace CLAUDE.md for the session list, the session states and the messaging rules", () => {
        const line = lineWith(`${ws}/workspace/CLAUDE.md`);

        expect(line).not.toBe("");
        expect(line).toContain("session list");
        expect(line).toContain("session states");
        expect(line).toContain("messaging rules");
      });

      it("has the hub dispatch only the workspace container's steps itself", () => {
        const line = lineWith("workspace container", "dispatch");

        expect(line).toContain(`${ws}/workspace`);
        expect(line).not.toContain("<slug>");
        expect(line).toContain("`subagent_type` `<prefix>:<piece>`");
        expect(line).toContain("`NODE <id>`");
      });

      it("has the hub run the start line next prints for a session container's step, and leaves its steps to that container's own session", () => {
        const line = lineWith("session container", "start line");

        expect(line).toContain("`next` prints");
        expect(line).toContain("own session runs its steps");
      });

      it("has the hub end its turn while only started session containers' steps are left, and act on each kind of report", () => {
        const all = lines();
        const at = all.findIndex(
          (line) => line.includes("session container") && line.includes("end your turn"),
        );

        expect(at).toBeGreaterThan(-1);
        expect(all.slice(at, at + 6)).toEqual([
          `   - When every step \`next\` lists belongs to a session container whose session is started, end your turn; each container's session messages you one line when its run ends. On each message, read \`$${sessionStatesVariable}\`, then:`,
          "     - `<slug> finished`: run `next` again.",
          "     - `<slug> stopped at NODE <id>: <what the step shows>`: show it to the user, then close the run (step 4).",
          `     - \`<slug> refused: <reason>\`: show the reason and what \`${script} status "${ws}"\` prints to the user, and end your turn; never close a failed run.`,
          "     - Any other message: answer it by the messaging rules in CLAUDE.md.",
          "   - Repeat until no step is left.",
        ]);
      });

      it("has the hub start no step and close the run when next says a container stopped it", () => {
        const all = lines();
        const at = all.findIndex((line) => line.startsWith("3. Ask for the next steps"));

        expect(all[at + 1]).toBe(
          "   - If `next` says a container stopped the run, start no step: tell the user, then close the run (step 4).",
        );
      });

      it("no longer tells the hub to cd into a session container's worktree and dispatch its step", () => {
        const text = skill("run");

        expect(text).not.toContain(`${ws}/<slug>`);
        expect(text).not.toContain("cd` into its container's worktree");
      });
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

    it("ends each session through the workspace script and logs its end", () => {
      expect(commandsOn("SessionEnd")).toStrictEqual([fromPlugin("session-end"), runLogFromPlugin]);
    });

    it("logs the run on exactly the events the container hooks log it on", () => {
      const runLogEvents = Object.entries(hookSettings("run-log").hooks)
        .filter(([, entries]) =>
          entries.some((entry) => entry.hooks.some((hook) => hook.command === "run-log")),
        )
        .map(([event]) => event)
        .sort();

      const logged = Object.keys(hooks())
        .filter((event) => commandsOn(event).includes(runLogFromPlugin))
        .sort();

      expect(logged).toStrictEqual(runLogEvents);
      expect(logged).toContain("SessionEnd");
    });
  });
});

describe("runCloseLine", () => {
  it("runs the workspace script's close mode for the workspace, every part quoted", () => {
    expect(runCloseLine("/w s")).toBe(
      [
        "node",
        shellQuote("/w s/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs"),
        "close",
        shellQuote("/w s"),
      ].join(" "),
    );
  });
});

describe("containerStartLine", () => {
  it("runs the workspace script's start mode for the container, every part quoted", () => {
    expect(containerStartLine("/w s", "ios")).toBe(
      [
        "node",
        shellQuote("/w s/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs"),
        "start",
        shellQuote("/w s"),
        shellQuote("ios"),
      ].join(" "),
    );
  });
});

describe("containerRoundLine", () => {
  it.each(["continue", "done"] as const)(
    "is the report line run in round mode, ending with the quoted Loop id and %s",
    (decision) => {
      const report = containerReportLine("/w s", "ios", "finished");

      expect(containerRoundLine("/w s", "ios", "loop-1", decision)).toBe(
        report
          .replace(" report ", " round ")
          .replace(/ finished$/, ` ${shellQuote("loop-1")} ${decision}`),
      );
    },
  );
});

describe("containerHubLine", () => {
  it("runs the workspace script's hub mode, every part quoted", () => {
    expect(containerHubLine("/w s")).toBe(
      [
        "node",
        shellQuote("/w s/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs"),
        "hub",
        shellQuote("/w s"),
      ].join(" "),
    );
  });
});

describe("runVariableLine", () => {
  it("runs the workspace script's variable mode with the name and value, every part quoted", () => {
    expect(runVariableLine("/w s", "go", "true")).toBe(
      [
        "node",
        shellQuote("/w s/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs"),
        "variable",
        shellQuote("/w s"),
        shellQuote("go"),
        shellQuote("true"),
      ].join(" "),
    );
  });
});

describe("runVariablesLine", () => {
  it("runs the workspace script's variables mode, every part quoted", () => {
    expect(runVariablesLine("/w s")).toBe(
      [
        "node",
        shellQuote("/w s/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs"),
        "variables",
        shellQuote("/w s"),
      ].join(" "),
    );
  });
});
