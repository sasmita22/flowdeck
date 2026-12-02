import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCli, claudeCommand } from "../../../src/adapters/claude/claude-cli.js";
import { FakeSessionHost } from "../../fakes/fake-session-host.js";

const sessionId = "0b7c2f4e-1d2a-4c3b-9e8f-5a6b7c8d9e0f";
const settingsPath = "/tmp/fd home/sessions/s1/settings.json";
const rule = "─".repeat(40);
const readyPane = ["╭─ Claude Code ─╮", rule, "❯ ", rule, "  ? for shortcuts"].join("\n");
const dialog = (cursorOnYes: boolean) =>
  [
    " Accessing workspace:",
    " /private/var/folders/x/fd-repo-abc",
    " Quick safety check: Is this a project you created or one you trust?",
    rule,
    cursorOnYes ? "  No, exit" : "❯ No, exit",
    cursorOnYes ? "❯ Yes, I trust this folder" : "  Yes, I trust this folder",
    rule,
    " Enter to confirm · Esc to cancel",
  ].join("\n");
const dialogPane = dialog(false);
const dialogOnYes = dialog(true);
const addDirDialog = (cursorOnYes: boolean) =>
  [
    "────────────────────────────────────────────────────────────────────────────────",
    " Adding a new directory:",
    " /private/var/folders/bm/flmnwhpj4dj0d9dtqyxd01jw0000gp/T/fd-l-38ENQG/workspace",
    " s/3a3eedf3-3d05-4a93-97e6-2b431c4007a0",
    " This session hasn't worked here before. Is this a directory you created or one",
    " you trust?",
    " Claude Code'll be able to read, edit, and execute files here. Its skills,",
    " commands, and agents load and can run commands, and so can the git settings of",
    " its repository. Your answer holds for this session.",
    " Security guide",
    cursorOnYes ? "   No, exit" : " ❯ No, exit",
    cursorOnYes ? " ❯ Yes, add it" : "   Yes, add it",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
const addDirPane = addDirDialog(false);
const addDirOnYes = addDirDialog(true);
const scrolledPane = [
  "",
  " ▐▛███▛█   Claude Code v2.1.326",
  "▝▜██████▀  Haiku 5.5 · Claude Team",
  " ▝▝   ▝▝   /…/fd-home-5OyXvI/workspaces/f064f88a-c07a-4371-9e09-e0ea32f81397",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "                                                         ctrl+g to edit in Vim",
  "─── ↑ 1 more ───────────────────────────────────────────────────────────────────",
  "  all calls in one message.",
  "  Each call's prompt is that piece's block, exactly as written.",
  "",
  "  PIECE plugin/agents/sync-with-base-branch.md",
  "  KIND agent",
  "  REPO /private/var/folders/bm/flmnwhpj4dj0d9dtqyxd01jw0000gp/T/fd-repo-6rGlvN",
  "",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ⏸ manual mode on",
];
const bypassDialogPane = [
  rule,
  "  WARNING: Claude Code running in Bypass Permissions mode",
  "",
  "  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.",
  "  This mode should only be used in a sandboxed container/VM that has restricted internet access and can easily be restored if damaged.",
  "",
  "  By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.",
  "",
  "  https://code.claude.com/docs/en/security",
  "",
  "  ❯ No, exit",
  "    Yes, I accept",
  "",
  "  Enter to confirm · Esc to cancel",
].join("\n");
const bypassReadyPane = [
  " ▐▛███▛█   Claude Code v2.1.325",
  rule,
  '❯ Try "fix lint errors"',
  rule,
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");
const bypassReason =
  "Claude Code showed its Bypass Permissions warning: consent is missing from the session settings";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("claudeCommand", () => {
  it("strips the parent session's variables and starts claude with the session id, model and settings", () => {
    expect(claudeCommand({ sessionId, model: "haiku" }, settingsPath)).toBe(
      "env -u CLAUDECODE -u CLAUDE_CODE_SESSION_ID -u CLAUDE_CODE_CHILD_SESSION" +
        " -u CLAUDE_CODE_ENTRYPOINT -u CLAUDE_CODE_EXECPATH -u CLAUDE_CODE_MESSAGING_SOCKET" +
        " -u CLAUDE_CODE_MESSAGING_TOKEN -u CLAUDE_CODE_SESSION_ATTENDED -u CLAUDE_PID" +
        ` -u CLAUDE_EFFORT claude --session-id ${sessionId} --model 'haiku'` +
        " --settings '/tmp/fd home/sessions/s1/settings.json'",
    );
  });

  it("quotes the model as one shell word", () => {
    expect(claudeCommand({ sessionId, model: "claude haiku; touch x" })).toContain(
      " --model 'claude haiku; touch x'",
    );
  });

  it("resumes the session's conversation by id instead of starting a new one", () => {
    const command = claudeCommand(
      { sessionId, model: "haiku", resume: true },
      settingsPath,
      ["/b"],
      "/m.json",
    );

    expect(command).toContain(` claude --resume ${sessionId} --model 'haiku' --settings `);
    expect(command).not.toContain("--session-id");
    expect(command).toMatch(/ --plugin-dir '\/b' --mcp-config '\/m\.json' --strict-mcp-config$/);
  });

  it("names the session right after its id", () => {
    expect(claudeCommand({ sessionId, model: "haiku", name: "fd-run-1a2b3c4d" })).toContain(
      ` claude --session-id ${sessionId} --name fd-run-1a2b3c4d --model 'haiku'`,
    );
  });

  it("names a resumed session right after its id", () => {
    expect(
      claudeCommand({ sessionId, model: "haiku", resume: true, name: "fd-run-1a2b3c4d" }),
    ).toContain(` claude --resume ${sessionId} --name fd-run-1a2b3c4d --model 'haiku'`);
  });

  it("names no session without a name", () => {
    expect(claudeCommand({ sessionId, model: "haiku", resume: true })).not.toContain("--name");
    expect(claudeCommand({ sessionId, model: "haiku" })).not.toContain("--name");
  });

  it("adds no settings without a settings path", () => {
    expect(claudeCommand({ sessionId, model: "haiku" })).not.toContain("--settings");
  });

  it("loads the plugin folder, quoted like the settings path", () => {
    expect(
      claudeCommand({ sessionId, model: "haiku" }, settingsPath, ["/tmp/fd home/builds/abc"]),
    ).toMatch(
      / --settings '\/tmp\/fd home\/sessions\/s1\/settings\.json' --plugin-dir '\/tmp\/fd home\/builds\/abc'$/,
    );
  });

  it("loads only the run's MCP config, quoted, after the plugin folder", () => {
    expect(
      claudeCommand(
        { sessionId, model: "haiku" },
        settingsPath,
        ["/tmp/fd home/builds/abc"],
        "/tmp/fd home/runs/r1/mcp.json",
      ),
    ).toMatch(
      / --plugin-dir '\/tmp\/fd home\/builds\/abc' --mcp-config '\/tmp\/fd home\/runs\/r1\/mcp\.json' --strict-mcp-config$/,
    );
  });

  it("loads no MCP config without one, and keeps the user's own servers", () => {
    const command = claudeCommand({ sessionId, model: "haiku" }, settingsPath, ["/b"]);

    expect(command).not.toContain("--mcp-config");
    expect(command).not.toContain("--strict-mcp-config");
  });

  it("loads no plugin folder without one", () => {
    expect(claudeCommand({ sessionId, model: "haiku" }, settingsPath)).not.toContain(
      "--plugin-dir",
    );
  });

  it("adds a folder for claude to read, quoted as one shell word", () => {
    const command = claudeCommand(
      { sessionId, model: "haiku" },
      "../settings.json",
      ["../plugin"],
      undefined,
      ["../fd home"],
    );

    expect(command).toContain(" --add-dir '../fd home'");
    expect(command).toContain(" --settings '../settings.json'");
    expect(command).toContain(" --plugin-dir '../plugin'");
  });

  it("adds every folder for claude to read, each as its own quoted flag, in order", () => {
    const command = claudeCommand(
      { sessionId, model: "haiku" },
      "../settings.json",
      ["../plugin"],
      undefined,
      ["..", "/abs/fd home/workspace"],
    );

    expect(command).toContain(" --add-dir '..' --add-dir '/abs/fd home/workspace'");
    expect(command.match(/--add-dir/g)).toHaveLength(2);
  });

  it("adds no folder without one", () => {
    expect(
      claudeCommand({ sessionId, model: "haiku" }, settingsPath, ["/b"], "/m.json"),
    ).not.toContain("--add-dir");
  });

  it("loads every plugin folder, each as its own quoted flag, in order", () => {
    expect(
      claudeCommand({ sessionId, model: "haiku" }, settingsPath, ["/tmp/fd home/kit", "../plugin"]),
    ).toMatch(/ --plugin-dir '\/tmp\/fd home\/kit' --plugin-dir '\.\.\/plugin'$/);
  });

  it("passes the model it is given", () => {
    expect(claudeCommand({ sessionId, model: "haiku" })).toContain(" --model 'haiku'");
  });

  it("leaves the model to Claude Code when none is set", () => {
    const command = claudeCommand({ sessionId }, settingsPath);

    expect(command).not.toContain("--model");
    expect(command).toContain(` claude --session-id ${sessionId} --settings `);
  });

  it("keeps the user's telemetry setting", () => {
    expect(claudeCommand({ sessionId, model: "haiku" })).not.toContain(
      "CLAUDE_CODE_ENABLE_TELEMETRY",
    );
  });
});

describe("ClaudeCli", () => {
  let sessions: FakeSessionHost;
  let cli: ClaudeCli;
  let home: string;

  beforeEach(async () => {
    sessions = new FakeSessionHost();
    home = await mkdtemp(join(tmpdir(), "fd-home-"));
    cli = new ClaudeCli({
      sessions,
      homeDir: home,
      pollIntervalMs: 2,
      readyTimeoutMs: 100,
      dialogSettleMs: 10,
    });
    await sessions.start("fd-a", "/work", "claude");
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("starts claude in the session with the built command", async () => {
    await cli.start("fd-b", "/repo", { sessionId, model: "haiku" });

    expect(sessions.get("fd-b")).toEqual({
      cwd: "/repo",
      command: claudeCommand({ sessionId, model: "haiku" }),
    });
  });

  it("starts claude with the settings file and the session environment", async () => {
    await cli.start(
      "fd-b",
      "/repo",
      { sessionId, model: "haiku" },
      { settingsPath, env: { FLOWDECK_SOCK: "/s" } },
    );

    expect(sessions.get("fd-b")?.env).toEqual({ FLOWDECK_SOCK: "/s" });
    expect(sessions.get("fd-b")?.command).toContain(
      "--settings '/tmp/fd home/sessions/s1/settings.json'",
    );
  });

  it("starts claude with the build folder as its plugin folder", async () => {
    await cli.start(
      "fd-b",
      "/repo",
      { sessionId, model: "haiku" },
      { settingsPath, pluginDirs: ["/fd/builds/abc"] },
    );

    expect(sessions.get("fd-b")?.command).toBe(
      claudeCommand({ sessionId, model: "haiku" }, settingsPath, ["/fd/builds/abc"]),
    );
    expect(sessions.get("fd-b")?.command).toContain("--plugin-dir '/fd/builds/abc'");
  });

  it("starts claude with the session's rules file as its system prompt", async () => {
    await cli.start(
      "fd-b",
      "/repo",
      { sessionId, model: "haiku" },
      { settingsPath, rulesFile: "/w/sessions/android/CLAUDE.md" },
    );

    expect(sessions.get("fd-b")?.command).toBe(
      `${claudeCommand({ sessionId, model: "haiku" }, settingsPath)} --append-system-prompt "$(cat '/w/sessions/android/CLAUDE.md')"`,
    );
  });

  it("starts claude with no system prompt flag without a rules file", async () => {
    await cli.start("fd-b", "/repo", { sessionId, model: "haiku" }, { settingsPath });

    expect(sessions.get("fd-b")?.command).toBe(
      claudeCommand({ sessionId, model: "haiku" }, settingsPath),
    );
    expect(sessions.get("fd-b")?.command).not.toContain("--append-system-prompt");
  });

  it("is ready without sending anything when the input box is showing", async () => {
    sessions.setPane("fd-a", readyPane);

    await cli.waitUntilReady("fd-a");

    expect(sessions.inputs("fd-a")).toEqual([]);
  });

  it("answers the trust dialog with Down, then a separate Enter", async () => {
    sessions.setPane("fd-a", dialogPane);
    sessions.onInput("fd-a", (input) => {
      if ("key" in input && input.key === "Down") sessions.setPane("fd-a", dialogOnYes);
      if ("key" in input && input.key === "Enter") sessions.setPane("fd-a", readyPane);
    });

    await cli.waitUntilReady("fd-a");

    expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
  });

  it("does not take the trust dialog for readiness, and answers it once", async () => {
    sessions.setPane("fd-a", dialogPane);
    sessions.onInput("fd-a", (input) => {
      if ("key" in input && input.key === "Down") sessions.setPane("fd-a", dialogOnYes);
    });

    await expect(cli.waitUntilReady("fd-a")).rejects.toThrow(
      'Claude in session "fd-a" was not ready within 100 ms',
    );
    expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
  });

  it("does not take a trust dialog drawn like the input box for readiness", async () => {
    const boxed = (option: string) =>
      [
        " Quick safety check: Is this a project you created or one you trust?",
        rule,
        option,
        rule,
      ].join("\n");
    sessions.setPane("fd-a", boxed("❯ No, exit"));
    sessions.onInput("fd-a", (input) => {
      if ("key" in input && input.key === "Down") {
        sessions.setPane("fd-a", boxed("❯ Yes, I trust this folder"));
      }
    });

    await expect(cli.waitUntilReady("fd-a")).rejects.toThrow(
      'Claude in session "fd-a" was not ready within 100 ms',
    );
    expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
  });

  it("does not answer the trust dialog before it has settled", async () => {
    const settling = new ClaudeCli({
      sessions,
      homeDir: home,
      pollIntervalMs: 2,
      readyTimeoutMs: 100,
      dialogSettleMs: 1000,
    });
    sessions.setPane("fd-a", dialogPane);

    await expect(settling.waitUntilReady("fd-a")).rejects.toThrow(
      'Claude in session "fd-a" was not ready within 100 ms',
    );
    expect(sessions.inputs("fd-a")).toEqual([]);
  });

  it("presses Enter only once the cursor is on Yes", async () => {
    let paneAtEnter = "";
    sessions.setPane("fd-a", dialogPane);
    sessions.onInput("fd-a", (input) => {
      if ("key" in input && input.key === "Down") {
        void sleep(30).then(() => sessions.setPane("fd-a", dialogOnYes));
      }
      if ("key" in input && input.key === "Enter") {
        void sessions.capture("fd-a").then((pane) => (paneAtEnter = pane));
        sessions.setPane("fd-a", readyPane);
      }
    });

    await cli.waitUntilReady("fd-a");

    expect(paneAtEnter).toBe(dialogOnYes);
    expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
  });

  it("never presses Enter when the cursor does not reach Yes", async () => {
    sessions.setPane("fd-a", dialogPane);

    await expect(cli.waitUntilReady("fd-a")).rejects.toThrow(
      'Claude in session "fd-a" did not move the trust dialog cursor to "Yes, I trust this folder" within 100 ms',
    );
    expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }]);
  });

  describe("the add-dir dialog", () => {
    it("moves the cursor to Yes, add it, presses Enter once, then is ready", async () => {
      let paneAtEnter = "";
      sessions.setPane("fd-a", addDirPane);
      sessions.onInput("fd-a", (input) => {
        if ("key" in input && input.key === "Down") sessions.setPane("fd-a", addDirOnYes);
        if ("key" in input && input.key === "Enter") {
          void sessions.capture("fd-a").then((pane) => (paneAtEnter = pane));
          sessions.setPane("fd-a", readyPane);
        }
      });

      await cli.waitUntilReady("fd-a");

      expect(paneAtEnter).toBe(addDirOnYes);
      expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
    });

    it("answers the trust dialog, then the add-dir dialog, one Enter each in order", async () => {
      const panesAtEnter: string[] = [];
      let current = dialogPane;
      const show = (pane: string) => {
        current = pane;
        sessions.setPane("fd-a", pane);
      };
      show(dialogPane);
      sessions.onInput("fd-a", (input) => {
        if (!("key" in input)) return;
        if (input.key === "Down" && current === dialogPane) show(dialogOnYes);
        else if (input.key === "Down" && current === addDirPane) show(addDirOnYes);
        else if (input.key === "Enter") {
          panesAtEnter.push(current);
          if (current === dialogOnYes) show(addDirPane);
          else if (current === addDirOnYes) show(readyPane);
        }
      });

      await cli.waitUntilReady("fd-a");

      expect(panesAtEnter).toEqual([dialogOnYes, addDirOnYes]);
      expect(sessions.inputs("fd-a")).toEqual([
        { key: "Down" },
        { key: "Enter" },
        { key: "Down" },
        { key: "Enter" },
      ]);
    });

    it("lets the add-dir dialog settle on its own after answering the trust dialog", async () => {
      const settleMs = 60;
      const settling = new ClaudeCli({
        sessions,
        homeDir: home,
        pollIntervalMs: 2,
        readyTimeoutMs: 1000,
        dialogSettleMs: settleMs,
      });
      let addDirShownAt = 0;
      let addDirDownAt = 0;
      sessions.setPane("fd-a", dialogPane);
      sessions.onInput("fd-a", (input) => {
        if (!("key" in input)) return;
        if (input.key === "Down" && addDirShownAt === 0) sessions.setPane("fd-a", dialogOnYes);
        else if (input.key === "Down") {
          addDirDownAt = Date.now();
          sessions.setPane("fd-a", addDirOnYes);
        } else if (input.key === "Enter" && addDirShownAt === 0) {
          addDirShownAt = Date.now();
          sessions.setPane("fd-a", addDirPane);
        } else if (input.key === "Enter") sessions.setPane("fd-a", readyPane);
      });

      await settling.waitUntilReady("fd-a");

      expect(addDirDownAt - addDirShownAt).toBeGreaterThanOrEqual(settleMs);
    });

    it("answers an add-dir dialog that appears again for the next folder", async () => {
      const nextFolder = (pane: string) =>
        pane.replace(/ \/private\/var\/folders\/.*\n s\/3a3eedf3[^\n]*/, " /abs/fd home/workspace");
      const secondPane = nextFolder(addDirPane);
      const secondOnYes = nextFolder(addDirOnYes);
      expect(secondPane).toContain("/abs/fd home/workspace");
      const panesAtEnter: string[] = [];
      let current = addDirPane;
      const show = (pane: string) => {
        current = pane;
        sessions.setPane("fd-a", pane);
      };
      show(addDirPane);
      sessions.onInput("fd-a", (input) => {
        if (!("key" in input)) return;
        if (input.key === "Down" && current === addDirPane) show(addDirOnYes);
        else if (input.key === "Down" && current === secondPane) show(secondOnYes);
        else if (input.key === "Enter") {
          panesAtEnter.push(current);
          if (current === addDirOnYes) show(secondPane);
          else if (current === secondOnYes) show(readyPane);
        }
      });

      await cli.waitUntilReady("fd-a");

      expect(panesAtEnter).toEqual([addDirOnYes, secondOnYes]);
      expect(sessions.inputs("fd-a")).toEqual([
        { key: "Down" },
        { key: "Enter" },
        { key: "Down" },
        { key: "Enter" },
      ]);
    });

    it("never presses Enter while No, exit is selected, and gives up naming Yes, add it", async () => {
      sessions.setPane("fd-a", addDirPane);

      await expect(cli.waitUntilReady("fd-a")).rejects.toThrow(/"Yes, add it"/);
      expect(sessions.inputs("fd-a")).not.toContainEqual({ key: "Enter" });
    });
  });

  describe("the Bypass Permissions warning", () => {
    const patient = () =>
      new ClaudeCli({
        sessions,
        homeDir: home,
        pollIntervalMs: 2,
        readyTimeoutMs: 2000,
        dialogSettleMs: 10,
      });

    it("fails fast with a clear reason and sends no keys", async () => {
      sessions.setPane("fd-a", bypassDialogPane);
      const started = Date.now();

      await expect(patient().waitUntilReady("fd-a")).rejects.toThrow(bypassReason);

      expect(Date.now() - started).toBeLessThan(500);
      expect(sessions.inputs("fd-a")).toEqual([]);
    });

    it("is not taken for the warning on a ready screen whose footer says bypass permissions on", async () => {
      sessions.setPane("fd-a", bypassReadyPane);

      await cli.waitUntilReady("fd-a");

      expect(sessions.inputs("fd-a")).toEqual([]);
    });

    it("is not taken for the warning on a ready screen whose conversation quotes it", async () => {
      sessions.setPane(
        "fd-a",
        [
          "> Reply with: Yes, I accept",
          "⏺ Yes, I accept",
          '⏺ The title reads "WARNING: Claude Code running in Bypass Permissions mode" on that screen.',
          bypassReadyPane,
        ].join("\n"),
      );

      await cli.waitUntilReady("fd-a");

      expect(sessions.inputs("fd-a")).toEqual([]);
    });

    it("answers the trust dialog first, then fails on the warning without another key", async () => {
      sessions.setPane("fd-a", dialogPane);
      sessions.onInput("fd-a", (input) => {
        if ("key" in input && input.key === "Down") sessions.setPane("fd-a", dialogOnYes);
        if ("key" in input && input.key === "Enter") sessions.setPane("fd-a", bypassDialogPane);
      });
      const started = Date.now();

      await expect(patient().waitUntilReady("fd-a")).rejects.toThrow(bypassReason);

      expect(Date.now() - started).toBeLessThan(500);
      expect(sessions.inputs("fd-a")).toEqual([{ key: "Down" }, { key: "Enter" }]);
    });
  });

  it("gives up on a pane that never becomes ready, sending nothing", async () => {
    const started = Date.now();

    await expect(cli.waitUntilReady("fd-a")).rejects.toThrow(
      'Claude in session "fd-a" was not ready within 100 ms',
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(sessions.inputs("fd-a")).toEqual([]);
  });

  it("refuses a prompt before claude is ready", async () => {
    await expect(cli.sendPrompt("fd-a", "hello")).rejects.toThrow(
      'Claude in session "fd-a" is not ready for a prompt',
    );
    expect(sessions.inputs("fd-a")).toEqual([]);
  });

  describe("sending a prompt", () => {
    const boxPane = (...box: string[]) =>
      ["╭─ Claude Code ─╮", rule, ...box, rule, "  ? for shortcuts"].join("\n");
    const placeholderPane = boxPane('❯ Try "fix lint errors"');

    async function readyCli(options: { submitRetryMs: number; readyTimeoutMs?: number }) {
      const ready = new ClaudeCli({
        sessions,
        homeDir: home,
        pollIntervalMs: 2,
        readyTimeoutMs: options.readyTimeoutMs ?? 1000,
        submitRetryMs: options.submitRetryMs,
      });
      sessions.setPane("fd-a", readyPane);
      await ready.waitUntilReady("fd-a");
      return ready;
    }

    function claudeBox(options: {
      box?: string[];
      showAfterMs?: number;
      emptyAfterEnters: number;
    }) {
      let enters = 0;
      sessions.onInput("fd-a", (input) => {
        if ("typed" in input) {
          const show = () =>
            sessions.setPane("fd-a", boxPane(...(options.box ?? [`❯ ${input.typed}`])));
          if (options.showAfterMs === undefined) show();
          else setTimeout(show, options.showAfterMs);
        }
        if ("key" in input && input.key === "Enter" && ++enters === options.emptyAfterEnters) {
          sessions.setPane("fd-a", readyPane);
        }
      });
    }

    it("types the prompt without Enter, then presses Enter once it shows in the box", async () => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      claudeBox({ emptyAfterEnters: 1 });

      await ready.sendPrompt("fd-a", "hello");

      expect(sessions.inputs("fd-a")).toEqual([{ typed: "hello" }, { key: "Enter" }]);
    });

    it.each([
      ["an empty box", readyPane],
      ["the placeholder", placeholderPane],
    ])("waits out %s shown before the typed prompt renders", async (_, before) => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      sessions.setPane("fd-a", before);
      claudeBox({ showAfterMs: 30, emptyAfterEnters: 1 });

      await ready.sendPrompt("fd-a", "hello");

      expect(sessions.inputs("fd-a")).toEqual([{ typed: "hello" }, { key: "Enter" }]);
    });

    it("presses Enter again while the box still holds the prompt", async () => {
      const ready = await readyCli({ submitRetryMs: 10 });
      claudeBox({ emptyAfterEnters: 3 });

      await ready.sendPrompt("fd-a", "hello");

      expect(sessions.inputs("fd-a")).toEqual([
        { typed: "hello" },
        { key: "Enter" },
        { key: "Enter" },
        { key: "Enter" },
      ]);
    });

    it("sees a prompt wrapped over several box lines as held", async () => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      claudeBox({
        box: ["❯ Use the Write tool to create a.txt", "  containing exactly: 123"],
        emptyAfterEnters: 1,
      });

      await ready.sendPrompt("fd-a", "Use the Write tool to create a.txt containing exactly: 123");

      expect(sessions.inputs("fd-a")).toEqual([
        { typed: "Use the Write tool to create a.txt containing exactly: 123" },
        { key: "Enter" },
      ]);
    });

    it("sees a long prompt whose start has scrolled out of the box as held by its visible end", async () => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      const key = "33f10a313e882afb5669bdb53e7dcf5bf05710bc7a69bc88e7df13bab9a7a9d6";
      const prompt = [
        "Start four branches in parallel. For each one, call the Agent tool with the",
        'subagent type "general-purpose", the description "Branch", and the prompt "Go":',
        `"${key}:a1",`,
        `"${key}:a2",`,
        `"${key}:a3",`,
        `"${key}:a4". Make all the Agent calls in one message, and do not wait for one agent to finish before starting the next.`,
      ].join(" ");
      claudeBox({
        box: [
          '❯ prompt "Go":',
          `  "${key}:a1",`,
          `  "${key}:a2",`,
          `  "${key}:a3",`,
          `  "${key}:a4". Make`,
          "  all the Agent calls in one message, and do not wait for one agent to finish",
          "  before starting the next.",
        ],
        emptyAfterEnters: 1,
      });

      await ready.sendPrompt("fd-a", prompt);

      expect(sessions.inputs("fd-a")).toEqual([{ typed: prompt }, { key: "Enter" }]);
    });

    const pastedPrompt = Array.from({ length: 16 }, (_, i) =>
      `QUESTION ${i}: which folder holds the hand-off files? ANSWER ${i}: `.padEnd(187, "x"),
    ).join("\n");

    it("sees a long prompt folded into paste chips, its end wrapped onto the next line, as held", async () => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      claudeBox({
        box: ["❯ [Pasted text #1 +7 lines][Pasted text #2 +7 lines][Pasted text #3 +2", "  lines]"],
        emptyAfterEnters: 1,
      });

      await ready.sendPrompt("fd-a", pastedPrompt);

      expect(sessions.inputs("fd-a")).toEqual([{ typed: pastedPrompt }, { key: "Enter" }]);
    });

    describe("in a box scrolled past its first line", () => {
      const border = scrolledPane.findIndex((line) => line.includes("↑ 1 more"));
      const closingRule = scrolledPane.findIndex((line, i) => i > border && line.startsWith("─"));
      const scrolledBox = scrolledPane.slice(border + 1, closingRule);
      const lastBoxLine = border + 1 + scrolledBox.findLastIndex((line) => line.trim() !== "");
      const clearedPane = [
        ...scrolledPane.slice(0, border + 1),
        ...scrolledPane.slice(closingRule),
      ].join("\n");
      const chipPane = scrolledPane
        .map((line, i) => (i === lastBoxLine ? `${line}[Pasted text #1]` : line))
        .join("\n");
      const scrolledPrompt = [
        "Start every piece below with the Agent tool,",
        ...scrolledBox.map((line) => line.trim()),
      ].join("\n");

      function claudeScrolls(shown: string, afterEnter: string) {
        sessions.onInput("fd-a", (input) => {
          sessions.setPane("fd-a", "typed" in input ? shown : afterEnter);
        });
      }

      it("sees the prompt held by its visible end", async () => {
        const ready = await readyCli({ submitRetryMs: 1000 });
        claudeScrolls(scrolledPane.join("\n"), readyPane);

        await ready.sendPrompt("fd-a", scrolledPrompt);

        expect(sessions.inputs("fd-a")).toEqual([{ typed: scrolledPrompt }, { key: "Enter" }]);
      });

      it("takes the box emptied by Enter as submitted, without pressing Enter again", async () => {
        const ready = await readyCli({ submitRetryMs: 10 });
        claudeScrolls(scrolledPane.join("\n"), clearedPane);

        await ready.sendPrompt("fd-a", scrolledPrompt);

        expect(sessions.inputs("fd-a")).toEqual([{ typed: scrolledPrompt }, { key: "Enter" }]);
      });

      it("sees a paste chip at the end of the box as held", async () => {
        const ready = await readyCli({ submitRetryMs: 1000 });
        claudeScrolls(chipPane, readyPane);

        await ready.sendPrompt("fd-a", pastedPrompt);

        expect(sessions.inputs("fd-a")).toEqual([{ typed: pastedPrompt }, { key: "Enter" }]);
      });
    });

    it("never presses Enter for a long prompt while the box holds unrelated text", async () => {
      const ready = await readyCli({ submitRetryMs: 10, readyTimeoutMs: 100 });
      claudeBox({ box: ["❯ fix the lint errors in the login form"], emptyAfterEnters: 1 });

      await expect(ready.sendPrompt("fd-a", pastedPrompt)).rejects.toThrow(
        'Claude in session "fd-a" did not show the prompt in its input box within 100 ms',
      );
      expect(sessions.inputs("fd-a")).toEqual([{ typed: pastedPrompt }]);
    });

    it("never presses Enter when the prompt never shows in the box", async () => {
      const ready = await readyCli({ submitRetryMs: 10, readyTimeoutMs: 100 });
      sessions.setPane("fd-a", placeholderPane);

      await expect(ready.sendPrompt("fd-a", "hello")).rejects.toThrow(
        'Claude in session "fd-a" did not show the prompt in its input box within 100 ms',
      );
      expect(sessions.inputs("fd-a")).toEqual([{ typed: "hello" }]);
    });

    it("does not take the same prompt echoed above an empty box as typed", async () => {
      const ready = await readyCli({ submitRetryMs: 10, readyTimeoutMs: 100 });
      sessions.setPane("fd-a", ["❯ hello", "", "⏺ Hi there", rule, "❯ ", rule].join("\n"));

      await expect(ready.sendPrompt("fd-a", "hello")).rejects.toThrow(
        'Claude in session "fd-a" did not show the prompt in its input box within 100 ms',
      );
      expect(sessions.inputs("fd-a")).toEqual([{ typed: "hello" }]);
    });

    it("gives up naming the session when the box never empties", async () => {
      const ready = await readyCli({ submitRetryMs: 10, readyTimeoutMs: 100 });
      claudeBox({ emptyAfterEnters: Infinity });

      await expect(ready.sendPrompt("fd-a", "hello")).rejects.toThrow(
        'Claude in session "fd-a" did not submit the prompt within 100 ms',
      );
    });

    it("returns once the box empties with the submitted prompt echoed above it", async () => {
      const ready = await readyCli({ submitRetryMs: 1000 });
      sessions.onInput("fd-a", (input) => {
        if ("typed" in input) sessions.setPane("fd-a", boxPane("❯ hello"));
        if ("key" in input) {
          sessions.setPane("fd-a", ["❯ hello", "", "⏺ Hi there", rule, "❯ ", rule].join("\n"));
        }
      });

      await ready.sendPrompt("fd-a", "hello");

      expect(sessions.inputs("fd-a")).toEqual([{ typed: "hello" }, { key: "Enter" }]);
    });

    it.each(["", "  \n "])("refuses the empty prompt %j without typing it", async (prompt) => {
      const ready = await readyCli({ submitRetryMs: 10, readyTimeoutMs: 100 });

      await expect(ready.sendPrompt("fd-a", prompt)).rejects.toThrow(
        'Claude in session "fd-a" was given an empty prompt',
      );
      expect(sessions.inputs("fd-a")).toEqual([]);
    });
  });

  describe("interrupt", () => {
    const busyPane = [
      rule,
      "❯ ",
      rule,
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← 1 agent",
    ].join("\n");
    const interruptedPane = [
      "  ⎿  Interrupted · What should Claude do instead?",
      rule,
      "❯ ",
      rule,
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    ].join("\n");

    it("presses Escape and returns only once the turn is no longer busy", async () => {
      sessions.setPane("fd-a", busyPane);
      sessions.onInput("fd-a", (input) => {
        if ("key" in input && input.key === "Escape") {
          setTimeout(() => sessions.setPane("fd-a", interruptedPane), 30);
        }
      });
      let returned = false;

      const interrupting = cli.interrupt("fd-a").then(() => (returned = true));
      await sleep(10);
      expect(returned).toBe(false);
      await interrupting;

      expect(sessions.inputs("fd-a")).toEqual([{ key: "Escape" }]);
      expect(await sessions.capture("fd-a")).toBe(interruptedPane);
    });

    it("gives up when the turn is still busy at the timeout", async () => {
      sessions.setPane("fd-a", busyPane);

      await expect(cli.interrupt("fd-a")).rejects.toThrow(
        'Claude in session "fd-a" did not stop its turn within 100 ms',
      );
      expect(sessions.inputs("fd-a")).toEqual([{ key: "Escape" }]);
    });
  });

  it("forgets readiness when the session is started again", async () => {
    await cli.start("fd-b", "/repo", { sessionId, model: "haiku" });
    sessions.setPane("fd-b", readyPane);
    await cli.waitUntilReady("fd-b");
    await sessions.stop("fd-b");
    await cli.start("fd-b", "/repo", { sessionId, model: "haiku" });

    await expect(cli.sendPrompt("fd-b", "hello")).rejects.toThrow(
      'Claude in session "fd-b" is not ready for a prompt',
    );
  });

  it("finds the transcript named after the session id", async () => {
    const folder = join(home, ".claude", "projects", "-private-var-fd-repo-abc");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${sessionId}.jsonl`), "");

    expect(await cli.findTranscript(sessionId)).toBe(join(folder, `${sessionId}.jsonl`));
    expect(await cli.findTranscript("11111111-2222-3333-4444-555555555555")).toBeUndefined();
  });

  it("finds no transcript when claude has no projects folder", async () => {
    expect(await cli.findTranscript(sessionId)).toBeUndefined();
  });

  it("skips a stray file in the projects folder", async () => {
    const projects = join(home, ".claude", "projects");
    await mkdir(projects, { recursive: true });
    await writeFile(join(projects, "stray"), "");

    expect(await cli.findTranscript(sessionId)).toBeUndefined();
  });

  it("reports a project folder it cannot read instead of treating it as empty", async () => {
    const folder = join(home, ".claude", "projects", "-locked");
    await mkdir(folder, { recursive: true });
    await chmod(folder, 0o000);
    try {
      await expect(cli.findTranscript(sessionId)).rejects.toThrow(/EACCES/);
    } finally {
      await chmod(folder, 0o700);
    }
  });

  describe("with a config folder", () => {
    let configDir: string;
    let configured: ClaudeCli;

    const transcriptIn = async (projects: string) => {
      const folder = join(projects, "-private-var-fd-repo-abc");
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, `${sessionId}.jsonl`), "");
      return join(folder, `${sessionId}.jsonl`);
    };

    beforeEach(() => {
      configDir = join(home, "temp-config", ".claude");
      configured = new ClaudeCli({ sessions, homeDir: home, configDir });
    });

    it("finds the transcript in the config folder's projects", async () => {
      await mkdir(configDir, { recursive: true });
      const transcript = await transcriptIn(join(configDir, "projects"));

      expect(await configured.findTranscript(sessionId)).toBe(transcript);
    });

    it("does not look in the home folder's projects", async () => {
      await mkdir(join(configDir, "projects"), { recursive: true });
      await transcriptIn(join(home, ".claude", "projects"));

      expect(await configured.findTranscript(sessionId)).toBeUndefined();
    });

    it("finds no transcript when the config folder is missing", async () => {
      await transcriptIn(join(home, ".claude", "projects"));

      expect(await configured.findTranscript(sessionId)).toBeUndefined();
    });
  });
});
