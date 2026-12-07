import { createHash } from "node:crypto";
import { describe, expect, expectTypeOf, it } from "vitest";
import { layDown } from "../../../src/core/compiler/build.js";
import { emptyReport } from "../../../src/core/compiler/build-report.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import { emit, workspaceClaudeMd, type EmitTarget } from "../../../src/core/compiler/emit.js";
import { guardHookFiles } from "../../../src/core/compiler/guard-hooks.js";
import {
  containerHubLine,
  containerStartLine,
  flowdeckPluginFiles,
  runVariablesLine,
} from "../../../src/core/compiler/flowdeck-plugin.js";
import {
  hookSettings,
  runLogCommand,
  sessionEnvNames,
  workspaceRunCommand,
} from "../../../src/core/compiler/hook-settings.js";
import { lower, type ManifestContainer } from "../../../src/core/compiler/lower.js";
import { orchestratorSkill } from "../../../src/core/compiler/orchestrator.js";
import { standardRules } from "../../../src/core/compiler/standard-rules.js";
import { sessionStates } from "../../../src/core/run/session-states.js";
import { parseFlow, type Flow } from "../../../src/core/flow/schema.js";
import { newCanvasFlow } from "../../../src/app/renderer/canvas/store.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  gate,
  sessionsWorkflow,
  thenWire,
  twoSessionWorkflow,
} from "../../fixtures/flow-builders.js";
import { handoffFolderLine } from "../../../src/core/flow/handoff.js";

const sample = (
  permissionMode = "acceptEdits",
  session = { repo: "/Users/dev/code/carousell-web", branch: "release/2026-11" },
) =>
  flow(
    [agent("p"), agent("a")],
    [thenWire("p", "a")],
    { ...flowSettings, permissionMode },
    { session },
  );

const root = "sessions/main";
const inRoot = (path: string) => `${root}/${path}`;

const fixLogin = {
  name: "fix-login",
  blueprint: { name: "Bugfix", version: 3 },
  repo: "/Users/dev/code/carousell-web",
  base: "release/2026-11",
  branch: "flowdeck/fix-login",
  branchCreated: true,
  workspace: "/fd-home/workspaces/b-login",
};

const fixSignup = {
  name: "fix-signup",
  blueprint: { name: "Review", version: 1 },
  repo: "/work/flowdeck",
  base: "main",
  branch: "flowdeck/fix-signup",
  branchCreated: true,
  workspace: "/fd-home/workspaces/b-signup",
};

const runLogScript = "module.exports = 'run log';\n";
const workspaceRunScript = "module.exports = 'workspace run';\n";

const lowered = (build = fixLogin) =>
  lower(sample(undefined, { repo: build.repo, branch: build.base }), {
    name: build.name,
    workspace: build.workspace,
  });

const loginDeny = ["Edit(//fd-home/workspaces/b-login/workspace/**)"];

const emitted = (build = fixLogin) => {
  const handedABlueprint = { blueprint: build.blueprint };
  return emit(lowered(build), {
    ...handedABlueprint,
    repo: build.repo,
    base: build.base,
    branch: build.branch,
    branchCreated: build.branchCreated,
    workspace: build.workspace,
    runLogScript,
    workspaceRunScript,
  });
};

const fileAt = (files: { path: string; content: string }[], path: string) => {
  expect(files.map((file) => file.path)).toContain(path);
  return files.find((file) => file.path === path)?.content ?? "";
};

const summaryOf = (claudeMd: string) => {
  const [summary = "", ...rest] = claudeMd.split(standardRules.text);
  expect(rest).toHaveLength(1);
  return { summary, after: rest[0] ?? "" };
};

describe("emit", () => {
  it("lays down each container's plugin, settings and CLAUDE.md under its folder, and the report and manifest at the root, sorted by path", () => {
    expect(emitted().map((file) => file.path)).toEqual([
      ".claude/settings.json",
      ".claude/skills/flowdeck/.claude-plugin/plugin.json",
      ".claude/skills/flowdeck/hooks/flowdeck-run-log.cjs",
      ".claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs",
      ".claude/skills/flowdeck/hooks/hooks.json",
      ".claude/skills/flowdeck/skills/edit/SKILL.md",
      ".claude/skills/flowdeck/skills/help/SKILL.md",
      ".claude/skills/flowdeck/skills/run/SKILL.md",
      ".claude/skills/flowdeck/skills/status/SKILL.md",
      ".claude/skills/flowdeck/skills/stop/SKILL.md",
      "build-report.json",
      "manifest.json",
      "sessions/main/CLAUDE.md",
      "sessions/main/plugin/.claude-plugin/plugin.json",
      "sessions/main/plugin/agents/a.md",
      "sessions/main/plugin/agents/p.md",
      "sessions/main/plugin/hooks/flowdeck-run-log.cjs",
      "sessions/main/plugin/hooks/hooks.json",
      "sessions/main/plugin/hooks/no-force-push.sh",
      "sessions/main/plugin/hooks/rules-after-compact.sh",
      "sessions/main/plugin/skills/run/SKILL.md",
      "sessions/main/settings.json",
      "workspace/CLAUDE.md",
      "workspace/plugin/.claude-plugin/plugin.json",
      "workspace/plugin/hooks/flowdeck-run-log.cjs",
      "workspace/plugin/hooks/hooks.json",
      "workspace/plugin/hooks/no-force-push.sh",
      "workspace/plugin/hooks/rules-after-compact.sh",
      "workspace/plugin/skills/run/SKILL.md",
      "workspace/settings.json",
    ]);
  });

  it.each([fixLogin, fixSignup])(
    "names no blueprint in any file, even when handed one ($blueprint.name)",
    (build) => {
      for (const { path, content } of emitted(build)) {
        expect(content, path).not.toContain("Blueprint:");
        expect(content, path).not.toContain(build.blueprint.name);
        expect(content, path).not.toMatch(new RegExp(`version ${build.blueprint.version}\\b`));
      }
    },
  );

  it.each([fixLogin, fixSignup])(
    "writes the flowdeck plugin for $workspace at the build root, each file hashed in the manifest",
    (build) => {
      const files = emitted(build);
      const manifest = JSON.parse(fileAt(files, "manifest.json")) as {
        files: Record<string, string>;
      };

      for (const { path, content } of flowdeckPluginFiles(build.workspace, {
        workspaceRunScript,
        runLogScript,
      })) {
        expect(fileAt(files, path), path).toBe(content);
        expect(manifest.files[path], path).toBe(createHash("sha256").update(content).digest("hex"));
      }
    },
  );

  it("takes no blueprint", () => {
    expectTypeOf<EmitTarget>().not.toHaveProperty("blueprint");
  });

  it("writes nothing under plugin/commands/ or plugin/scripts/", () => {
    expect(
      emitted().filter((file) => /(^|\/)plugin\/(commands|scripts)\//.test(file.path)),
    ).toEqual([]);
  });

  it("writes the agent files that lowering compiled", () => {
    const files = emitted();

    for (const file of lowered().nodeFiles) {
      expect(fileAt(files, file.path)).toBe(file.content);
    }
    expect(lowered().nodeFiles.map((file) => file.path)).toEqual([
      inRoot("plugin/agents/p.md"),
      inRoot("plugin/agents/a.md"),
    ]);
  });

  it("writes the orchestrator from the lowered manifest, scoped to this build, repo folder and workspace", () => {
    const session = lowered().manifest.containers.find((container) => container.slug === "main");
    expect(session).toBeDefined();
    if (session === undefined) return;
    const expected = orchestratorSkill(session, {
      build: "fix-login-main",
      repo: "carousell-web",
      workspace: "/fd-home/workspaces/b-login",
    });

    expect(fileAt(emitted(), expected.path)).toBe(expected.content);
  });

  it("writes both guard hook scripts", () => {
    const files = emitted();

    for (const script of guardHookFiles()) {
      expect(fileAt(files, inRoot(script.path))).toBe(script.content);
      expect(fileAt(files, `workspace/${script.path}`)).toBe(script.content);
    }
  });

  it("writes build-report.json as the empty report", () => {
    expect(JSON.parse(fileAt(emitted(), "build-report.json"))).toStrictEqual(emptyReport());
  });

  it("names the plugin after the build and its container", () => {
    const plugin = inRoot("plugin/.claude-plugin/plugin.json");

    expect(JSON.parse(fileAt(emitted(), plugin)).name).toBe("fix-login-main");
    expect(JSON.parse(fileAt(emitted(fixSignup), plugin)).name).toBe("fix-signup-main");
  });

  it("sets the blueprint's permission mode, turns on the project's MCP servers and allows no tool list", () => {
    const settings = JSON.parse(fileAt(emitted(), inRoot("settings.json")));

    expect(settings.permissions).toStrictEqual({ defaultMode: "acceptEdits", deny: loginDeny });
    expect(settings.enableAllProjectMcpServers).toBe(true);
  });

  it("turns background tasks off for every session started on the workspace settings, as run sessions do", () => {
    const settings = JSON.parse(fileAt(emitted(), inRoot("settings.json")));

    expect(settings).toStrictEqual({
      env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
      permissions: { defaultMode: "acceptEdits", deny: loginDeny },
      enableAllProjectMcpServers: true,
      crossSessionInbound: "accept",
    });
  });

  describe("permission mode", () => {
    const settingsFor = (permissionMode: string) =>
      JSON.parse(
        fileAt(
          emit(lower(sample(permissionMode), { name: "fix-login" }), {
            repo: fixLogin.repo,
            base: fixLogin.base,
            branch: fixLogin.branch,
            branchCreated: true,
            runLogScript: "flowdeck-run-log",
            workspaceRunScript: "flowdeck-workspace-run",
            workspace: fixLogin.workspace,
          }),
          inRoot("settings.json"),
        ),
      );

    it.each(["default", "acceptEdits", "plan", "bypassPermissions"])(
      "sets defaultMode to the blueprint's %s and lists no allowed tools",
      (permissionMode) => {
        const { permissions } = settingsFor(permissionMode);

        expect(permissions).toStrictEqual({ defaultMode: permissionMode, deny: loginDeny });
        expect(permissions).not.toHaveProperty("allow");
      },
    );

    it("gives a new blueprint the never-ask mode and its consent, in the session's own settings", () => {
      const settings = settingsFor(newCanvasFlow().settings.permissionMode);

      expect(settings.permissions.defaultMode).toBe("bypassPermissions");
      expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    });

    it("consents for a blueprint set to never ask", () => {
      expect(settingsFor("bypassPermissions")).toStrictEqual({
        env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" },
        permissions: { defaultMode: "bypassPermissions", deny: loginDeny },
        enableAllProjectMcpServers: true,
        crossSessionInbound: "accept",
        skipDangerousModePermissionPrompt: true,
      });
    });

    it.each(["default", "acceptEdits", "plan"])(
      "gives no consent to a blueprint in %s mode",
      (permissionMode) => {
        expect(settingsFor(permissionMode)).not.toHaveProperty("skipDangerousModePermissionPrompt");
      },
    );
  });

  it("writes hook settings that run the session's run log, then the workspace script", () => {
    const hooks = fileAt(emitted(), inRoot("plugin/hooks/hooks.json"));

    expect(hooks).toBe(canonicalJson(hookSettings(runLogCommand("session"), workspaceRunCommand)));
  });

  it("writes the lowered manifest with a sha256 per emitted file but the report, as canonical JSON, without a hash", () => {
    const manifestBefore = lowered().manifest;
    const files = emitted();
    const manifest = fileAt(files, "manifest.json");
    const expectedFiles = Object.fromEntries(
      files
        .filter((file) => file.path !== "manifest.json" && file.path !== "build-report.json")
        .map((file) => [file.path, createHash("sha256").update(file.content).digest("hex")]),
    );

    const containers = manifestBefore.containers.map((container) =>
      container.kind === "session"
        ? {
            ...container,
            branch: fixLogin.branch,
            worktree: `${fixLogin.workspace}/main`,
          }
        : container,
    );

    expect(manifest).toBe(canonicalJson({ ...manifestBefore, containers, files: expectedFiles }));
    expect(Object.keys(JSON.parse(manifest).files)).toEqual(
      expect.arrayContaining([inRoot("CLAUDE.md"), inRoot("plugin/.claude-plugin/plugin.json")]),
    );
    expect(JSON.parse(manifest).files).not.toHaveProperty(["build-report.json"]);
    expect(JSON.parse(manifest)).not.toHaveProperty("hash");
  });

  describe("CLAUDE.md", () => {
    const branchLines = (branch: string, branchCreated: boolean) =>
      workspaceClaudeMd(
        { name: "x" },
        { slug: "main", repo: "/work/flowdeck", base: "main", branch, branchCreated },
      )
        .split("\n")
        .filter((line) => /branch/i.test(line) && line.startsWith("- "));

    it("names a new branch and the base it was cut from", () => {
      expect(branchLines("flowdeck/x", true)).toEqual(["- Branch: flowdeck/x (new from main)"]);
    });

    it("names an existing branch as existing", () => {
      expect(branchLines("feat-y", false)).toEqual(["- Branch: feat-y (existing)"]);
    });

    it("opens with a summary naming the build, the repo folder and the base", () => {
      const { summary } = summaryOf(fileAt(emitted(), inRoot("CLAUDE.md")));

      expect(summary).toContain("fix-login");
      expect(summary).toContain("carousell-web");
      expect(summary).toContain("release/2026-11");
    });

    it("writes no variable value into any CLAUDE.md, whatever the blueprint declares", () => {
      const declared = flow(
        [agent("p", { settings: { instructions: "Fix {{ticket}}" } }), branch("b", "ship")],
        [thenWire("p", "b")],
        {
          ...flowSettings,
          variables: [
            { name: "ticket", type: "text", options: [], mode: "mandatory" },
            { name: "ship", type: "true/false", options: [], mode: "optional", default: "false" },
          ],
        },
        { session: { repo: fixLogin.repo, branch: fixLogin.base } },
      );
      const files = emit(lower(declared, { name: "fix-login", workspace: fixLogin.workspace }), {
        repo: fixLogin.repo,
        base: fixLogin.base,
        branch: fixLogin.branch,
        branchCreated: true,
        runLogScript,
        workspaceRunScript,
        workspace: fixLogin.workspace,
      });
      const claudeMds = files.filter((file) => file.path.endsWith("CLAUDE.md"));

      expect(claudeMds.map((file) => file.path)).toEqual([
        inRoot("CLAUDE.md"),
        "workspace/CLAUDE.md",
      ]);
      for (const { path, content } of claudeMds) {
        expect(content, path).not.toMatch(/^- Variable /m);
      }
    });

    it("takes no variable values for a session's CLAUDE.md", () => {
      expectTypeOf<Parameters<typeof workspaceClaudeMd>[0]>().not.toHaveProperty("values");
    });

    it("names the target repo's absolute path as read only while building", () => {
      const { summary } = summaryOf(fileAt(emitted(), inRoot("CLAUDE.md")));

      expect(summary).toMatch(
        /^- Target repo \(read only while building\): \/Users\/dev\/code\/carousell-web$/m,
      );
    });

    it("says the repository is checked out in the folder this session starts in", () => {
      const lines = fileAt(emitted(), inRoot("CLAUDE.md")).split("\n");

      expect(lines).toContain(
        "- Repository: carousell-web, checked out in the folder this session starts in.",
      );
    });

    it("no longer places anything in this session's own folder", () => {
      expect(fileAt(emitted(), inRoot("CLAUDE.md"))).not.toContain("in this session's own folder");
    });

    it("says the plugin folder is ../sessions/main/plugin/ from the folder the session starts in and run sessions reach it as ${CLAUDE_PLUGIN_ROOT}", () => {
      const { summary } = summaryOf(fileAt(emitted(), inRoot("CLAUDE.md")));
      const line = summary.split("\n").find((text) => text.startsWith("- Plugin folder: ")) ?? "";

      expect(line).toMatch(
        /^- Plugin folder: \.\.\/sessions\/main\/plugin\/ from the folder this session starts in;/,
      );
      expect(line).toContain("${CLAUDE_PLUGIN_ROOT}");
      expect(line).toMatch(/run sessions reach it as/i);
    });

    it("points hand-off files at the run's hand-off folder", () => {
      const lines = fileAt(emitted(), inRoot("CLAUDE.md")).split("\n");

      expect(lines).toContain(`- ${handoffFolderLine("session")}`);
    });

    it("ends with the standard rules, after a blank line", () => {
      const { summary, after } = summaryOf(fileAt(emitted(), inRoot("CLAUDE.md")));

      expect(summary).toMatch(/\S\n\n$/);
      expect(after).toBe("");
    });

    it("carries the standard rules exactly once in every build, whatever its name, blueprint and repo", () => {
      const login = summaryOf(fileAt(emitted(fixLogin), inRoot("CLAUDE.md")));
      const signup = summaryOf(fileAt(emitted(fixSignup), inRoot("CLAUDE.md")));

      expect(signup.summary).toContain("fix-signup");
      expect(signup.summary).toContain("flowdeck");
      expect(signup.summary).not.toBe(login.summary);
      expect(signup.after).toBe("");
    });
  });
});

describe("emit per container", () => {
  const home = "/fd-home";
  const dir = `${home}/workspaces/b-login`;

  const laidDown = async (input = twoSessionWorkflow()) => {
    const result = await layDown(input, {
      home,
      workspace: {
        id: "b-login",
        name: "fix-login",
        repo: "/repos/android",
        base: "main",
        branch: "flowdeck/fix-login",
        branchCreated: true,
        runLogScript,
        workspaceRunScript,
      },
    });
    expect(result.ok).toBe(true);
    return result.ok ? result.files : [];
  };

  const json = (files: { path: string; content: string }[], path: string) =>
    JSON.parse(fileAt(files, path));

  const workspaceDeny = ["Edit(//fd-home/workspaces/b-login/workspace/**)"];

  it.each([
    ["workspace", "workspace"],
    ["sessions/android", "session"],
    ["sessions/ios", "session"],
  ] as const)("ships the run-log script in %s with its %s run-log hook", async (folder, kind) => {
    const files = await laidDown();

    expect(fileAt(files, `${folder}/plugin/hooks/flowdeck-run-log.cjs`)).toBe(runLogScript);
    expect(fileAt(files, `${folder}/plugin/hooks/hooks.json`)).toContain(
      JSON.stringify(runLogCommand(kind)),
    );
  });

  it("lists every container's Stop node in the manifest's outputs", async () => {
    const manifest = json(await laidDown(), "manifest.json");

    expect(manifest.outputs).toEqual([
      { node: "workspace-1-stop", name: "result", type: "text" },
      { node: "session-1-stop", name: "result", type: "text" },
      { node: "session-2-stop", name: "result", type: "text" },
    ]);
  });

  it("emits a Plan in android and a Plan in ios at different paths, in plugins with different names", async () => {
    const files = await laidDown();

    fileAt(files, "sessions/android/plugin/agents/plan.md");
    fileAt(files, "sessions/ios/plugin/agents/plan.md");
    expect(json(files, "sessions/android/plugin/.claude-plugin/plugin.json").name).toBe(
      "fix-login-android",
    );
    expect(json(files, "sessions/ios/plugin/.claude-plugin/plugin.json").name).toBe(
      "fix-login-ios",
    );
    expect(json(files, "workspace/plugin/.claude-plugin/plugin.json").name).toBe(
      "fix-login-workspace",
    );
  });

  it.each(["android", "ios"])(
    "denies the %s session Edit on the workspace folder by its absolute path",
    async (slug) => {
      const settings = json(await laidDown(), `sessions/${slug}/settings.json`);

      expect(settings.permissions.deny).toEqual(expect.arrayContaining(workspaceDeny));
    },
  );

  describe("the workspace script's hooks and inbound messages", () => {
    type Hooks = Record<string, { hooks: { command: string }[] }[]>;
    const hooksOf = async (container: string) =>
      (json(await laidDown(), `${container}/plugin/hooks/hooks.json`) as { hooks: Hooks }).hooks;
    const modes = [
      ["PreToolUse", "guard"],
      ["PostToolUse", "outcome"],
      ["PostToolUseFailure", "outcome"],
      ["SessionStart", "session-start"],
      ["SessionEnd", "session-end"],
    ] as const;
    const commands = (hooks: Hooks) =>
      Object.values(hooks).flatMap((entries) =>
        entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)),
      );

    it.each(["android", "ios"])(
      "registers guard, outcome, session-start and session-end in the %s session",
      async (slug) => {
        const hooks = await hooksOf(`sessions/${slug}`);

        for (const [event, mode] of modes) {
          expect(
            hooks[event]?.at(-1)?.hooks.map((hook) => hook.command),
            event,
          ).toEqual([workspaceRunCommand(mode)]);
        }
      },
    );

    it.each([
      ["workspace", "workspace"],
      ["sessions/android", "session"],
      ["sessions/ios", "session"],
    ] as const)(
      "writes no env-gated socket hook or permission deadline in %s, and its run log on every event",
      async (container, kind) => {
        const hooks = await hooksOf(container);
        const runLog = runLogCommand(kind);

        expect(Object.keys(hooks)).toContain("PermissionRequest");
        for (const [event, entries] of Object.entries(hooks)) {
          expect(
            entries.flatMap((entry) => entry.hooks.map((hook) => hook.command)),
            event,
          ).toContain(runLog);
        }
        for (const command of commands(hooks)) {
          expect(command).not.toContain("FLOWDECK_HOOK_");
          expect(command).not.toContain("--permission-deadline-ms");
        }
      },
    );

    it("registers none of them in the workspace container", async () => {
      const hooks = await hooksOf("workspace");

      expect(commands(hooks).some((command) => command.includes("flowdeck-workspace-run"))).toBe(
        false,
      );
    });

    it.each(["android", "ios"])(
      "accepts cross-session messages in the %s session and keeps background tasks off",
      async (slug) => {
        const settings = json(await laidDown(), `sessions/${slug}/settings.json`);

        expect(settings.crossSessionInbound).toBe("accept");
        expect(settings.env).toStrictEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
      },
    );

    it("leaves cross-session messages to the default in the workspace container", async () => {
      expect(json(await laidDown(), "workspace/settings.json")).not.toHaveProperty(
        "crossSessionInbound",
      );
    });
  });

  it("does not deny the workspace session Edit on its own folder", async () => {
    const settings = json(await laidDown(), "workspace/settings.json");

    for (const rule of workspaceDeny) expect(settings.permissions.deny ?? []).not.toContain(rule);
  });

  it.each(["android", "ios"])(
    "tells the %s session the workspace is read only and changes go to the workspace session by message",
    async (slug) => {
      const lines = fileAt(await laidDown(), `sessions/${slug}/CLAUDE.md`).split("\n");

      expect(lines.some((line) => /workspace/i.test(line) && /read only/i.test(line))).toBe(true);
      expect(lines.some((line) => /workspace session/i.test(line) && /message/i.test(line))).toBe(
        true,
      );
    },
  );

  it.each(["android", "ios"])(
    "points the %s session's agent, orchestrator and CLAUDE.md at the run's hand-off folder, never its repository folder",
    async (slug) => {
      const files = await laidDown();

      for (const path of [
        `sessions/${slug}/plugin/agents/plan.md`,
        `sessions/${slug}/plugin/skills/run/SKILL.md`,
        `sessions/${slug}/CLAUDE.md`,
      ]) {
        const content = fileAt(files, path);
        expect(content, path).toContain(handoffFolderLine("session"));
        expect(content, path).not.toContain(`\`${slug}/\``);
        expect(content, path).not.toContain("this session's own folder");
      }
    },
  );

  it("points the workspace container's agent and orchestrator at the run's hand-off folder", async () => {
    const files = await laidDown(
      sessionsWorkflow(
        [
          { name: "android", repo: "/repos/android", branch: "main" },
          { name: "ios", repo: "/repos/ios", branch: "develop" },
        ],
        { workspace: ["Review"] },
      ),
    );

    for (const path of [
      "workspace/plugin/agents/review.md",
      "workspace/plugin/skills/run/SKILL.md",
    ]) {
      const content = fileAt(files, path);
      expect(content, path).toContain(handoffFolderLine("workspace"));
      expect(content, path).not.toContain("`workspace/`");
    }
  });

  it("records every container in the manifest, with no top-level session for two sessions", async () => {
    const manifest = json(await laidDown(), "manifest.json");

    expect(manifest.session).toBeUndefined();
    expect(
      manifest.containers.map(
        (container: Record<string, unknown> & { nodes: { id: string }[] }) => ({
          kind: container.kind,
          name: container.name,
          slug: container.slug,
          prefix: container.prefix,
          repo: container.repo,
          base: container.base,
          worktree: container.worktree,
          model: container.model,
          orchestrator: container.orchestrator,
          nodes: container.nodes.map((node) => node.id),
        }),
      ),
    ).toEqual([
      {
        kind: "workspace",
        name: "workspace",
        slug: "workspace",
        prefix: "fix-login-workspace",
        repo: undefined,
        base: undefined,
        worktree: undefined,
        model: "sonnet",
        orchestrator: "workspace/plugin/skills/run/SKILL.md",
        nodes: ["workspace-1-start", "workspace-1-stop"],
      },
      {
        kind: "session",
        name: "android",
        slug: "android",
        prefix: "fix-login-android",
        repo: "/repos/android",
        base: "main",
        worktree: `${dir}/android`,
        model: "sonnet",
        orchestrator: "sessions/android/plugin/skills/run/SKILL.md",
        nodes: ["session-1-start", "session-1-plan", "session-1-stop"],
      },
      {
        kind: "session",
        name: "ios",
        slug: "ios",
        prefix: "fix-login-ios",
        repo: "/repos/ios",
        base: "develop",
        worktree: `${dir}/ios`,
        model: "haiku",
        orchestrator: "sessions/ios/plugin/skills/run/SKILL.md",
        nodes: ["session-2-start", "session-2-plan", "session-2-stop"],
      },
    ]);
  });

  describe("the workspace CLAUDE.md's session list", () => {
    const listed = async () => {
      const files = await laidDown();
      const manifest = json(files, "manifest.json") as { containers: ManifestContainer[] };
      const names = sessionEnvNames(manifest.containers);
      const sessions = manifest.containers
        .filter((container) => container.kind === "session")
        .map((container) => ({
          container,
          env: names.get(container.slug) ?? { tmux: "" },
          command: containerStartLine(dir, container.slug),
        }));
      return { text: fileAt(files, "workspace/CLAUDE.md"), sessions };
    };

    it("names every session container with its name, repository, branch, worktree, model and start command, as the manifest records them", async () => {
      const { text, sessions } = await listed();

      expect(sessions.map(({ container }) => container.slug)).toEqual(["android", "ios"]);
      for (const { container, command } of sessions) {
        for (const value of [
          container.name,
          container.repo,
          container.branch,
          container.worktree,
          container.model,
          command,
        ]) {
          expect(value, container.slug).toBeDefined();
          expect(text, `${container.slug}: ${value}`).toContain(value);
        }
      }
    });

    it("writes each start command on its own line inside a fenced block, to be run as written", async () => {
      const { text, sessions } = await listed();
      const lines = text.split("\n");

      for (const { container, command } of sessions) {
        const at = lines.indexOf(command);
        expect(at, container.slug).toBeGreaterThan(0);
        const fencesBefore = lines.slice(0, at).filter((line) => line.startsWith("```")).length;
        expect(fencesBefore % 2, container.slug).toBe(1);
      }
      expect(text).toMatch(/run .*as written/i);
    });

    it("says to run a start command when next names the container's step, and that it starts the container's own session", async () => {
      const { text } = await listed();

      expect(text).toContain(
        "- Run a container's start command as written, from a shell, when `next` names its step; it starts the container's own Claude session in its own tmux session and returns, and that session then runs the container's Start to Stop",
      );
    });

    it("gives each container one Variables line naming only its tmux variable, and no raw tmux command", async () => {
      const { text, sessions } = await listed();
      const lines = text.split("\n");

      expect(sessions.map(({ env }) => env.tmux)).toEqual([
        "FD_SESSION_ANDROID_TMUX",
        "FD_SESSION_IOS_TMUX",
      ]);
      for (const { container, env } of sessions) {
        expect(
          lines.filter((line) => line.startsWith("- Variables: ") && line.includes(env.tmux)),
          container.slug,
        ).toEqual([`- Variables: ${env.tmux} holds its tmux name`]);
      }
      expect(text).not.toContain("tmux -L");
      expect(text).not.toContain("new-session");
    });

    it("says each container's tmux variable is in the workspace session's environment, with no session id variable", async () => {
      const { text, sessions } = await listed();

      for (const { env } of sessions) expect(text).toContain(env.tmux);
      expect(text).not.toContain("_ID");
      expect(text).not.toContain("set fresh for every run");
      expect(text.split("\n")).toContain(
        "- The workspace session's environment holds each container's tmux variable below",
      );
    });

    it("holds no value that changes from run to run, so its hash stays the same", async () => {
      const { text, sessions } = await listed();

      expect(sessions).toHaveLength(2);
      expect(text).toContain("FD_SESSION_");
      expect(text).not.toContain(".sock");
      expect(text).not.toContain("fd-run-");
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    });
  });

  describe("session states", () => {
    const stateLines = [
      "## Session states",
      "",
      '- `$FD_SESSION_STATES` names a file with one line per session container: its tmux name (the value of its `FD_SESSION_<SLUG>_TMUX`), then its state. Read it with `cat "$FD_SESSION_STATES"`.',
      "- States: `not-started` (its session is not started), `running` (one of its steps is next), `waiting` (its session is up and none of its steps is next yet), `done` (it reported its end, finished or stopped; one holding neither an Agent nor a Gate is done without a session), `failed` (a step of it failed, or its tmux ended before it was done).",
      "- A session that sent you a question and ended its turn reads `running`; your reply wakes it.",
      "",
    ].join("\n");

    it("tells the workspace session where each session's state is and what the states mean", async () => {
      const { summary } = summaryOf(fileAt(await laidDown(), "workspace/CLAUDE.md"));

      expect(summary).toContain(`\n\n${stateLines}`);
    });

    it("names exactly the states the session-states file holds, in its order", async () => {
      const { summary } = summaryOf(fileAt(await laidDown(), "workspace/CLAUDE.md"));
      const line = summary.split("\n").find((each) => each.startsWith("- States: ")) ?? "";

      expect([...line.matchAll(/`([a-z-]+)`/g)].map(([, word]) => word)).toEqual([
        ...sessionStates,
      ]);
    });

    it("tells the workspace session a container holding only a Gate is done once it reported its end", async () => {
      const base = sessionsWorkflow([
        { name: "gamma", repo: "/repos/gamma", branch: "main", members: [] },
      ]);
      const gateOnly = parseFlow({
        ...base,
        nodes: [...base.nodes, gate("session-1-gate", { settings: { instruction: "Go on?" } })],
        wires: [
          ...base.wires.filter((each) => each.from.node !== "session-1-start"),
          thenWire("session-1-start", "session-1-gate"),
          thenWire("session-1-gate", "session-1-stop"),
        ],
        containers: base.containers.map((container) =>
          container.id === "session-1"
            ? { ...container, nodes: [...container.nodes, "session-1-gate"] }
            : container,
        ),
      });
      const { summary } = summaryOf(fileAt(await laidDown(gateOnly), "workspace/CLAUDE.md"));
      const line = summary.split("\n").find((each) => each.startsWith("- States: ")) ?? "";

      expect(line).not.toContain("every Agent step");
      expect(line).toContain("`done` (it reported its end, finished or stopped;");
    });

    it("lays down no build without session containers", async () => {
      const result = await layDown(sessionsWorkflow([]), {
        home,
        workspace: {
          id: "b-login",
          name: "fix-login",
          repo: "/repos/android",
          base: "main",
          branch: "flowdeck/fix-login",
          branchCreated: true,
          runLogScript: "flowdeck-run-log",
          workspaceRunScript: "flowdeck-workspace-run",
        },
      });

      expect(result).toEqual({
        ok: false,
        errors: [expect.objectContaining({ rule: "session-required" })],
      });
    });

    it.each(["android", "ios"])(
      "tells the %s session to end its turn with the open question instead of waiting for a reply",
      async (slug) => {
        const text = fileAt(await laidDown(), `sessions/${slug}/CLAUDE.md`);

        expect(text.split("\n")).toContain(
          "- If you cannot go on without the reply, write the open question into your output and end your turn; the workspace's reply wakes you. Never wait inside a turn.",
        );
        expect(text).not.toContain("then wait for its reply before going on");
      },
    );
  });

  describe("connections", () => {
    const threeSessions = (...pairs: [string, string][]): Flow => ({
      ...sessionsWorkflow([
        { name: "android", repo: "/repos/android", branch: "main" },
        { name: "ios", repo: "/repos/ios", branch: "main" },
        { name: "web", repo: "/repos/web", branch: "main" },
      ]),
      ...(pairs.length === 0
        ? {}
        : { connections: pairs.map((between, index) => ({ id: `c${index}`, between })) }),
    });
    const connected = () => laidDown(threeSessions(["session-1", "session-2"]));
    const replyLine =
      "- If you cannot go on without the reply, write the open question into your output and end your turn; the workspace's reply wakes you. Never wait inside a turn.";
    const sessionLines = [
      "- Never ask or raise anything to the user; only the workspace session talks to the user",
      `- Send every issue, question and change the workspace needs to the workspace session with SendMessage, addressed to the name \`${containerHubLine(dir)}\` prints; look it up for each message, since it changes whenever the workspace session restarts`,
      replyLine,
    ];
    const workspaceLine =
      "- Only this session talks to the user: raise every issue the sessions send here, coordinate the user and all sessions, and send each decision back to the session with SendMessage, addressed to the name in its tmux variable below";
    const failedSend =
      "If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.";
    const workspaceSendLine = `- Send each message only to the name in the variable given for its session. ${failedSend}`;
    const sessionSendLine = `- Send each message only to the name these rules give for its session: for the workspace session, the name the workspace script's hub or report command prints; for a connected session, the name in its variable. ${failedSend}`;
    const lineAfter = (text: string, line: string) => {
      const lines = summaryOf(text).summary.split("\n");
      const at = lines.indexOf(line);
      return at === -1 ? undefined : lines[at + 1];
    };
    const peerSection = (line: string) =>
      [
        "## Connected sessions",
        "",
        "- You may message these sessions directly with SendMessage, addressed to the name in the environment variable given per session",
        line,
        "",
        "",
      ].join("\n");

    it("lists android's one peer, ios, by its tmux variable, and not web", async () => {
      const { summary } = summaryOf(fileAt(await connected(), "sessions/android/CLAUDE.md"));

      expect(summary).toContain(`\n\n${peerSection("- ios (ios): FD_SESSION_IOS_TMUX")}`);
      expect(summary).not.toContain("web (web)");
    });

    it("lists ios's one peer, android, by its tmux variable", async () => {
      const { summary } = summaryOf(fileAt(await connected(), "sessions/ios/CLAUDE.md"));

      expect(summary).toContain(
        `\n\n${peerSection("- android (android): FD_SESSION_ANDROID_TMUX")}`,
      );
    });

    it("gives a session with no connection no peer section", async () => {
      expect(fileAt(await connected(), "sessions/web/CLAUDE.md")).not.toContain(
        "## Connected sessions",
      );
    });

    it("lists exactly the android–ios pair in the workspace CLAUDE.md, after the session containers", async () => {
      const { summary } = summaryOf(fileAt(await connected(), "workspace/CLAUDE.md"));
      const pairs = [
        "",
        "## Connected sessions",
        "",
        "- Session containers joined by a connection may message each other directly",
        "- android (android) and ios (ios)",
        "",
        "",
      ].join("\n");

      expect(summary.endsWith(pairs)).toBe(true);
      expect(summary.indexOf("## Session containers")).toBeLessThan(summary.indexOf(pairs));
      expect(summary.split("\n").filter((line) => line.includes(") and "))).toHaveLength(1);
    });

    it.each<[string, () => Promise<{ path: string; content: string }[]>]>([
      ["connected", connected],
      ["unconnected", () => laidDown(threeSessions())],
    ])(
      "reads only variables something sets, in every text file of the workspace but the scripts (%s)",
      async (_label, build) => {
        const files = (await build()).filter((file) => !file.path.endsWith(".cjs"));
        const set = new Set([
          "FD_SESSION_ANDROID_TMUX",
          "FD_SESSION_IOS_TMUX",
          "FD_SESSION_WEB_TMUX",
          "FD_SESSION_<SLUG>_TMUX",
          "FD_SESSION_STATES",
        ]);

        const read = files.flatMap((file) =>
          [...file.content.matchAll(/FD_[A-Za-z0-9_<>]+/g)].map(
            ([name]) => `${file.path}: ${name}`,
          ),
        );

        expect(read.length).toBeGreaterThan(0);
        expect(read.filter((at) => !set.has(at.slice(at.indexOf(": ") + 2)))).toEqual([]);
        for (const file of files) {
          expect(file.content, file.path).not.toContain("FD_RUN_CHOICES");
          expect(file.content, file.path).not.toContain("_ID");
        }
      },
    );

    it("records the pair in the manifest", async () => {
      expect(json(await connected(), "manifest.json").connections).toEqual([["android", "ios"]]);
    });

    it.each<[string, [string, string] | undefined]>([
      ["connected", ["session-1", "session-2"]],
      ["unconnected", undefined],
    ])(
      "tells every session to raise nothing to the user and send everything to the workspace session (%s)",
      async (_label, pair) => {
        const files = await laidDown(pair === undefined ? threeSessions() : threeSessions(pair));

        for (const slug of ["android", "ios", "web"]) {
          const { summary } = summaryOf(fileAt(files, `sessions/${slug}/CLAUDE.md`));
          for (const line of sessionLines) expect(summary.split("\n"), slug).toContain(line);
        }
        const { summary } = summaryOf(fileAt(files, "workspace/CLAUDE.md"));
        expect(summary.split("\n")).toContain(workspaceLine);
      },
    );

    it.each<[string, [string, string] | undefined]>([
      ["connected", ["session-1", "session-2"]],
      ["unconnected", undefined],
    ])(
      "tells every session, right after its reply line, to send only to the named session (%s)",
      async (_label, pair) => {
        const files = await laidDown(pair === undefined ? threeSessions() : threeSessions(pair));

        for (const slug of ["android", "ios", "web"])
          expect(lineAfter(fileAt(files, `sessions/${slug}/CLAUDE.md`), replyLine), slug).toBe(
            sessionSendLine,
          );
      },
    );

    it("names the hub line, not a variable, as the source of the workspace session's name in a lone session's send rule", async () => {
      const text = fileAt(
        await laidDown(sessionsWorkflow([{ name: "main", repo: "/work/repo", branch: "main" }])),
        "sessions/main/CLAUDE.md",
      );
      const rule = lineAfter(text, replyLine) ?? "";

      expect(text).not.toMatch(/FD_[A-Z_]+_TMUX/);
      expect(rule).toContain("for the workspace session, the name the workspace script's hub");
    });

    it.each<[string, Flow]>([
      ["with sessions", threeSessions(["session-1", "session-2"])],
      [
        "with one unconnected session",
        sessionsWorkflow([{ name: "main", repo: "/work/repo", branch: "main" }]),
      ],
    ])(
      "tells the workspace session, right after its talk-to-the-user line, to send only to the named session (%s)",
      async (_label, flow) => {
        const text = fileAt(await laidDown(flow), "workspace/CLAUDE.md");

        expect(lineAfter(text, workspaceLine)).toBe(workspaceSendLine);
      },
    );

    it("writes no peer section, pair list or manifest key without connections", async () => {
      const files = await laidDown(threeSessions());

      for (const path of [
        "workspace/CLAUDE.md",
        "sessions/android/CLAUDE.md",
        "sessions/ios/CLAUDE.md",
        "sessions/web/CLAUDE.md",
      ]) {
        expect(fileAt(files, path), path).not.toContain("## Connected sessions");
      }
      expect(json(files, "manifest.json")).not.toHaveProperty("connections");
    });
  });

  describe("the Workspace map", () => {
    const sharedHeading = "# For every session in this workspace";
    const hubHeading = "# For the hub only";
    const mapHeadings = [
      "## Workspace files",
      "## Changing run state",
      "## Run variables",
      "## Before acting",
      "## Repos",
      "## The hub",
    ];
    const hubLine =
      "- Only this session talks to the user: raise every issue the sessions send here, coordinate the user and all sessions, and send each decision back to the session with SendMessage, addressed to the name in its tmux variable below";
    const hubSendLine =
      "- Send each message only to the name in the variable given for its session. If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.";

    const connectedTwo = (): Flow => ({
      ...twoSessionWorkflow(),
      connections: [{ id: "c1", between: ["session-1", "session-2"] }],
    });
    const oneRepo = () =>
      sessionsWorkflow([
        { name: "android", repo: "/repos/app", branch: "main" },
        { name: "ios", repo: "/repos/app", branch: "main" },
      ]);
    const declaring = (input: Flow): Flow => ({
      ...input,
      settings: {
        ...input.settings,
        variables: [
          { name: "ticket", type: "text", options: [], mode: "mandatory" },
          { name: "ship", type: "true/false", options: [], mode: "optional", default: "false" },
          { name: "size", type: "enum", options: ["s", "m"], mode: "optional", default: "m" },
        ],
      },
    });
    const cutFrom = async (input: Flow, branchCreated: boolean, base: string) => {
      const result = await layDown(input, {
        home,
        workspace: {
          id: "b-login",
          name: "fix-login",
          repo: null,
          base: null,
          branch: null,
          branchCreated: null,
          branches: {
            android: { branch: "flowdeck/fix-login-android", branchCreated, base },
            ios: { branch: "flowdeck/fix-login-ios", branchCreated, base },
          },
          runLogScript,
          workspaceRunScript,
        },
      });
      expect(result.ok).toBe(true);
      return result.ok ? result.files : [];
    };

    const workspaceText = async (input?: Flow) =>
      fileAt(await laidDown(input), "workspace/CLAUDE.md");
    const sharedPart = (text: string) => {
      const start = text.indexOf(`${sharedHeading}\n`);
      const end = text.indexOf(`\n${hubHeading}\n`);
      expect(start, sharedHeading).toBe(0);
      expect(end, hubHeading).toBeGreaterThan(start);
      return text.slice(start, end);
    };
    const hubPart = (text: string) => {
      const start = text.indexOf(`\n${hubHeading}\n`);
      expect(start, hubHeading).toBeGreaterThan(-1);
      return text.slice(start);
    };
    const section = (text: string, heading: string) => {
      const lines = sharedPart(text).split("\n");
      const start = lines.indexOf(heading);
      expect(start, heading).toBeGreaterThan(-1);
      const rest = lines.slice(start + 1);
      const end = rest.findIndex((line) => line.startsWith("#"));
      return rest.slice(0, end === -1 ? undefined : end).join("\n");
    };

    it("opens workspace/CLAUDE.md with the part for every session, then the part for the hub only", async () => {
      const text = await workspaceText();

      expect(text.startsWith(`${sharedHeading}\n`)).toBe(true);
      expect(text.split("\n").filter((line) => line === sharedHeading)).toHaveLength(1);
      expect(text.split("\n").filter((line) => line === hubHeading)).toHaveLength(1);
      expect(text.indexOf(hubHeading)).toBeGreaterThan(text.indexOf(sharedHeading));
    });

    it("holds every map section in the shared part, in order", async () => {
      const lines = sharedPart(await workspaceText()).split("\n");
      const at = mapHeadings.map((heading) => lines.indexOf(heading));

      expect(at.every((index) => index > 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    });

    it("names every workspace file and its role, and each container's plugin folder reached as ${CLAUDE_PLUGIN_ROOT}", async () => {
      const files = section(await workspaceText(), "## Workspace files");

      for (const name of [
        "flow.json",
        "manifest.json",
        "state.json",
        "events.jsonl",
        "build-report.json",
        "variables.json",
        "runs/",
        "workspace/plugin/",
        "sessions/android/plugin/",
        "sessions/ios/plugin/",
        "${CLAUDE_PLUGIN_ROOT}",
      ]) {
        expect(files, name).toContain(name);
      }
      expect(files).toMatch(/agents/);
      expect(files).toMatch(/skills/);
    });

    it("says run state changes only through the run command", async () => {
      const changing = section(await workspaceText(), "## Changing run state");

      expect(changing).toMatch(/flowdeck-workspace-run|flowdeck:run/);
      expect(changing).toMatch(/\bonly\b/i);
    });

    it("says how to read and write run variables and what {{name}} means", async () => {
      const variables = section(await workspaceText(), "## Run variables");

      expect(variables).toContain(runVariablesLine(dir));
      expect(variables).toMatch(/\bvariable\b/);
      expect(variables).toContain("{{name}}");
    });

    it("lists every declared variable with its type, Mandatory or Optional, and its default", async () => {
      const lines = section(
        await workspaceText(declaring(twoSessionWorkflow())),
        "## Run variables",
      )
        .split("\n")
        .filter((line) => line.startsWith("- "));
      const lineOf = (name: string) => lines.find((line) => line.includes(`\`${name}\``)) ?? "";

      expect(lineOf("ticket")).toContain("text");
      expect(lineOf("ticket")).toMatch(/mandatory/i);
      expect(lineOf("ship")).toContain("true/false");
      expect(lineOf("ship")).toMatch(/optional/i);
      expect(lineOf("ship")).toContain("false");
      expect(lineOf("size")).toContain("enum");
      expect(lineOf("size")).toMatch(/optional/i);
      expect(lineOf("size")).toMatch(/\bm\b/);
    });

    it("says what to check before acting: session states, the run's state and its variables file", async () => {
      const before = section(await workspaceText(), "## Before acting");

      expect(before).toMatch(/session states|FD_SESSION_STATES/i);
      expect(before).toContain("state.json");
      expect(before).toContain("variables.json");
    });

    it("counts two repos and gives each its path, branch, worktree and container", async () => {
      const repos = section(await workspaceText(), "## Repos");

      expect(repos).toMatch(/\b2 repos\b/i);
      for (const [slug, repo, base] of [
        ["android", "/repos/android", "main"],
        ["ios", "/repos/ios", "develop"],
      ] as const) {
        expect(repos, slug).toContain(repo);
        expect(repos, slug).toContain(`${dir}/${slug}`);
        expect(repos, slug).toContain(`new from ${base}`);
        expect(repos, slug).toContain(slug);
      }
    });

    it("counts one repo shared by two containers once, with both containers and their worktrees under it", async () => {
      const repos = section(await workspaceText(oneRepo()), "## Repos");

      expect(repos).toMatch(/\b1 repo\b/i);
      expect(repos.split("/repos/app")).toHaveLength(2);
      const after = repos.slice(repos.indexOf("/repos/app"));
      for (const slug of ["android", "ios"]) {
        expect(after, slug).toContain(`${dir}/${slug}`);
        expect(after, slug).toContain(slug);
      }
    });

    it("names the base each container's cut used, as the manifest records it", async () => {
      const files = await cutFrom(oneRepo(), true, "develop");
      const repos = section(fileAt(files, "workspace/CLAUDE.md"), "## Repos");

      expect(repos).toContain("new from develop");
      expect(repos).not.toMatch(/new from (?!develop)/);
    });

    it("names an existing branch as existing", async () => {
      const files = await cutFrom(oneRepo(), false, "develop");
      const repos = section(fileAt(files, "workspace/CLAUDE.md"), "## Repos");

      expect(repos).toContain("existing");
      expect(repos).not.toContain("new from");
    });

    it("says what the hub is, its job, and what container sessions do in return", async () => {
      const hub = section(await workspaceText(), "## The hub");

      expect(hub).toMatch(/hub/i);
      expect(hub).toContain("SendMessage");
      expect(hub.split("\n").filter((line) => line.startsWith("- ")).length).toBeGreaterThan(1);
    });

    it("names no path outside its own workspace and its repos", async () => {
      const shared = sharedPart(await workspaceText(oneRepo()));
      const paths = [...shared.matchAll(/(?:^|[\s`'"(])(\/[^\s`'")]+)/g)].map(([, path]) => path);

      expect(paths.length).toBeGreaterThan(0);
      expect(
        paths.filter(
          (path) => path !== dir && !path?.startsWith(`${dir}/`) && !path?.startsWith("/repos/app"),
        ),
      ).toEqual([]);
    });

    it("keeps every hub line, the session list, session states and connected sessions in the hub-only part, standard rules last", async () => {
      const text = await workspaceText(connectedTwo());
      const hub = hubPart(text);
      const order = [
        hubHeading,
        hubLine,
        hubSendLine,
        "## Session containers",
        "## Session states",
        "## Connected sessions",
        "## Standard rules",
      ].map((line) => hub.split("\n").indexOf(line));

      expect(order.every((index) => index > -1)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      for (const line of [hubLine, hubSendLine, "## Session containers", "## Session states"]) {
        expect(sharedPart(text), line).not.toContain(line);
      }
      expect(summaryOf(text).after).toBe("");
    });

    it.each(["android", "ios"])("leaves %s's own CLAUDE.md without either part", async (slug) => {
      const text = fileAt(await laidDown(), `sessions/${slug}/CLAUDE.md`);

      expect(text.startsWith("# Build ")).toBe(true);
      expect(text).not.toContain(sharedHeading);
      expect(text).not.toContain(hubHeading);
    });
  });

  it.each([
    ["orchestrator", twoSessionWorkflow(), "workspace/plugin/skills/run/SKILL.md"],
    [
      "Agent piece",
      sessionsWorkflow([{ name: "android", repo: "/repos/android", branch: "main" }], {
        workspace: ["Plan"],
      }),
      "workspace/plugin/agents/plan.md",
    ],
  ])(
    "names the workspace folder in the workspace %s's scope line and hand-off folder",
    async (_label, input, path) => {
      const text = fileAt(await laidDown(input), path);

      expect(text).toContain("(repo workspace, build folder ");
      expect(text).toContain(handoffFolderLine("workspace"));
      expect(text).not.toContain("(repo , workspace ");
    },
  );
});
