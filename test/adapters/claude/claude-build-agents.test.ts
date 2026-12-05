import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import {
  buildSessionGoneReason,
  ClaudeBuildAgents,
} from "../../../src/adapters/claude/claude-build-agents.js";
import { ClaudeCli } from "../../../src/adapters/claude/claude-cli.js";
import { HookSocketServer } from "../../../src/adapters/hook-socket/hook-socket-server.js";
import { buildSessionSettings } from "../../../src/core/compiler/build-session.js";
import { hookCommand } from "../../../src/core/compiler/hook-settings.js";
import { agentCallOf, type AgentCall } from "../../../src/core/run/agent-calls.js";
import { runSocketPath } from "../../../src/core/run/session-types.js";
import type { BuildStepEvent } from "../../../src/ports/build-agents.js";
import type { HookEvent } from "../../../src/ports/event-source.js";
import { FakeEventSource } from "../../fakes/fake-event-source.js";
import { FailingStopHost } from "../../fakes/fake-failing-stop-host.js";
import { RacingStopHost } from "../../fakes/fake-racing-stop-host.js";
import { FakeSessionHost } from "../../fakes/fake-session-host.js";
import { waitUntil } from "../../fixtures/hook-socket.js";

const rule = "─".repeat(40);
const pane = (box: string) => [rule, `❯ ${box}`, rule].join("\n");
const home = "/fd";
const name = "fd-build-ab12cd34";
const spec = {
  sessionName: name,
  claudeSessionId: "3f2a1c4e-0000-4000-8000-000000000001",
  workspaceDir: "/fd/workspaces/alpha",
  sessionSlugs: ["main"],
  kitDir: "/fd/kit/0123456789ab",
  settingsPath: "/fd/workspaces/alpha/build-settings.json",
};

class ClaudeLikeHost extends FakeSessionHost {
  private submitted: (() => void)[] = [];
  starts = 0;

  override async start(
    sessionName: string,
    cwd: string,
    command: string,
    env?: Record<string, string>,
  ): Promise<void> {
    this.starts++;
    await super.start(sessionName, cwd, command, env);
    this.setPane(sessionName, pane(""));
    this.onInput(sessionName, (input) => {
      if ("typed" in input) this.setPane(sessionName, pane(input.typed));
      if ("key" in input && input.key === "Enter") {
        this.setPane(sessionName, pane(""));
        const pending = this.submitted;
        this.submitted = [];
        for (const fire of pending) setTimeout(fire, 0);
      }
    });
  }

  afterSubmit(fire: () => void): void {
    this.submitted.push(fire);
  }
}

function harness() {
  const hosts = new Map<string, ClaudeLikeHost>();
  const socketNames: string[] = [];
  const socketPaths: string[] = [];
  const source = new FakeEventSource();
  let eventStops = 0;
  let eventsHeld: Promise<void> | undefined;
  const holdEvents = () => {
    let release: () => void = () => undefined;
    eventsHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  };
  const host = (socketName: string) => {
    socketNames.push(socketName);
    let found = hosts.get(socketName);
    if (found === undefined) {
      found = new ClaudeLikeHost();
      hosts.set(socketName, found);
    }
    return found;
  };
  const make = () =>
    new ClaudeBuildAgents({
      home,
      sessions: host,
      cli: (sessions) => new ClaudeCli({ sessions, pollIntervalMs: 1, readyTimeoutMs: 200 }),
      alivePollMs: 5,
      events: async (socketPath) => {
        socketPaths.push(socketPath);
        await eventsHeld;
        return {
          events: source,
          stop: async () => {
            eventStops++;
          },
        };
      },
    });
  const started = () => {
    const session = hosts.get(name)?.get(name);
    if (session === undefined) assert.fail(`no tmux session ${name} on socket ${name}`);
    return session;
  };
  const sessionId = () => {
    const id = /--session-id (\S+)/.exec(started().command)?.[1];
    if (id === undefined) assert.fail("launch command has no --session-id");
    return id;
  };
  const publish = (kind: HookEvent["kind"], payload: Record<string, unknown> = {}) =>
    source.publish({ kind, sessionId: sessionId(), payload });
  const afterSubmit = (fire: () => void) => {
    const found = hosts.get(name);
    if (found === undefined) assert.fail(`no host for socket ${name}`);
    found.afterSubmit(fire);
  };
  return {
    agents: make(),
    make,
    hosts,
    socketNames,
    socketPaths,
    eventStops: () => eventStops,
    holdEvents,
    started,
    sessionId,
    publish,
    afterSubmit,
  };
}

const socketPath = () => {
  const socket = runSocketPath(home, name);
  if (socket.kind === "error") throw new Error(socket.message);
  return socket.path;
};

describe("ClaudeBuildAgents", () => {
  describe("open", () => {
    it("starts the session on a tmux socket named after it, in the workspace dir", async () => {
      const t = harness();

      await t.agents.open(spec);

      expect(t.socketNames).toContain(name);
      expect(t.socketNames.every((socketName) => socketName === name)).toBe(true);
      expect(await t.hosts.get(name)?.list()).toEqual([name]);
      expect(t.started().cwd).toBe(spec.workspaceDir);
    });

    it("starts one hook socket for the session at its run socket path", async () => {
      const t = harness();

      await t.agents.open(spec);

      expect(t.socketPaths).toEqual([socketPath()]);
    });

    it("launches Claude with the build settings, each container's plugin, then the kit", async () => {
      const t = harness();

      await t.agents.open(spec);

      const command = t.started().command;
      expect(command).toContain(" claude --session-id ");
      expect(command).toContain(" --settings '/fd/workspaces/alpha/build-settings.json'");
      expect(command).toContain(
        " --plugin-dir '/fd/workspaces/alpha/workspace/plugin' --plugin-dir '/fd/workspaces/alpha/sessions/main/plugin' --plugin-dir '/fd/kit/0123456789ab'",
      );
      expect(command.match(/--plugin-dir/g)).toHaveLength(3);
    });

    it("loads every container's plugin, workspace first, then the kit", async () => {
      const t = harness();

      await t.agents.open({ ...spec, sessionSlugs: ["android", "ios"] });

      const pluginDirs = [...t.started().command.matchAll(/ --plugin-dir '([^']*)'/g)].map(
        (match) => match[1],
      );
      expect(pluginDirs).toEqual([
        "/fd/workspaces/alpha/workspace/plugin",
        "/fd/workspaces/alpha/sessions/android/plugin",
        "/fd/workspaces/alpha/sessions/ios/plugin",
        "/fd/kit/0123456789ab",
      ]);
    });

    it("passes the model when one is set", async () => {
      const t = harness();

      await t.agents.open({ ...spec, model: "haiku" });

      expect(t.started().command).toContain(" --model 'haiku'");
    });

    it("passes no model flag when none is set", async () => {
      const t = harness();

      await t.agents.open(spec);

      expect(t.started().command).toContain(" claude --session-id ");
      expect(t.started().command).not.toContain("--model");
    });

    it("gives Claude only the hook socket and background tasks off", async () => {
      const t = harness();

      await t.agents.open(spec);

      expect(t.started().env).toEqual({
        FLOWDECK_SOCK: socketPath(),
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      });
    });
  });

  describe("turn", () => {
    it("types the text into Claude and submits it", async () => {
      const t = harness();
      await t.agents.open(spec);
      t.afterSubmit(() => t.publish("Stop"));

      await t.agents.turn(name, "PIECE agents/a.md", () => undefined);

      const inputs = t.hosts.get(name)?.inputs(name) ?? [];
      expect(inputs).toContainEqual({ typed: "PIECE agents/a.md" });
      expect(inputs.at(-1)).toEqual({ key: "Enter" });
    });

    it("resolves stopped on the session's Stop", async () => {
      const t = harness();
      await t.agents.open(spec);
      t.afterSubmit(() => t.publish("Stop"));

      await expect(t.agents.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "stopped",
      });
    });

    it("resolves failed with the failure's reason on the session's StopFailure", async () => {
      const t = harness();
      await t.agents.open(spec);
      t.afterSubmit(() => t.publish("StopFailure", { error: "rate_limit" }));

      await expect(t.agents.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "failed",
        reason: "rate_limit",
      });
    });

    it("resolves failed once the build session has ended mid-turn", async () => {
      const t = harness();
      await t.agents.open(spec);
      t.afterSubmit(() => void t.hosts.get(name)?.stop(name));

      const result = await Promise.race([
        t.agents.turn(name, "PIECE agents/a.md", () => undefined),
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500)),
      ]);

      expect(result).toEqual({ kind: "failed", reason: "the build session ended" });
    });

    it("keeps waiting while the build session is alive", async () => {
      const t = harness();
      await t.agents.open(spec);
      t.afterSubmit(() => setTimeout(() => t.publish("Stop"), 50));

      await expect(t.agents.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "stopped",
      });
    });

    it("resolves failed for a session it has not opened", async () => {
      const t = harness();

      await expect(t.agents.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "failed",
        reason: `build session ${name} is not open`,
      });
    });

    it("does not take a failed liveness check for the session ending", async () => {
      const t = harness();
      await t.agents.open(spec);
      const host = t.hosts.get(name);
      if (host === undefined) assert.fail(`no host for socket ${name}`);
      const has = vi.spyOn(host, "has").mockRejectedValueOnce(new Error("tmux busy"));
      t.afterSubmit(() => setTimeout(() => t.publish("Stop"), 50));

      await expect(t.agents.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "stopped",
      });
      await expect(has.mock.results[0]?.value).rejects.toThrow("tmux busy");
    });

    it("keeps checking after a failed liveness check, and fails once the session has ended", async () => {
      const t = harness();
      await t.agents.open(spec);
      const host = t.hosts.get(name);
      if (host === undefined) assert.fail(`no host for socket ${name}`);
      vi.spyOn(host, "has").mockRejectedValueOnce(new Error("tmux busy"));
      t.afterSubmit(() => setTimeout(() => void host.stop(name), 30));

      const result = await Promise.race([
        t.agents.turn(name, "PIECE agents/a.md", () => undefined),
        new Promise((resolve) => setTimeout(() => resolve("still waiting"), 500)),
      ]);

      expect(result).toEqual({ kind: "failed", reason: buildSessionGoneReason });
    });

    it("reports each Agent call before and after it runs, through agentCallOf", async () => {
      const t = harness();
      await t.agents.open(spec);
      const pre = {
        tool_name: "Agent",
        tool_use_id: "tu-1",
        tool_input: { prompt: "PIECE agents/a.md\nKIND agent", subagent_type: "x" },
      };
      const post = {
        ...pre,
        tool_response: {
          agentType: "flowdeck-build:piece-auditor",
          agentId: "ag-1",
          status: "completed",
        },
      };
      t.afterSubmit(() => {
        t.publish("PreToolUse", pre);
        t.publish("PreToolUse", { tool_name: "Read", tool_input: { file_path: "/x" } });
        t.publish("PostToolUse", post);
        t.publish("Stop");
      });
      const calls: AgentCall[] = [];

      await t.agents.turn(name, "PIECE agents/a.md", (call) => calls.push(call));

      const expected = [
        agentCallOf({ kind: "PreToolUse", payload: pre }),
        agentCallOf({ kind: "PostToolUse", payload: post }),
      ];
      expect(expected.every((call) => call?.piece === "agents/a.md")).toBe(true);
      expect(calls).toEqual(expected);
    });

    describe("a build agent's own steps", () => {
      const agentPre = {
        tool_name: "Agent",
        tool_use_id: "tu-1",
        tool_input: { prompt: "PIECE agents/a.md\nKIND agent", subagent_type: "x" },
      };
      const fullReport = `Wrote agents/a.md. ${"r".repeat(3_000)}`;
      const agentPost = {
        ...agentPre,
        tool_response: {
          agentType: "flowdeck-build:piece-auditor",
          agentId: "ag-1",
          status: "completed",
          content: [{ type: "text", text: fullReport }],
        },
      };
      const inner = { agent_id: "ag-1", agent_type: "flowdeck-build:piece-auditor" };
      const read = {
        ...inner,
        tool_name: "Read",
        tool_use_id: "r-1",
        tool_input: { file_path: "/x" },
      };
      const readDone = { ...read, tool_response: { type: "text" }, duration_ms: 3 };
      const check = {
        ...inner,
        tool_name: "Bash",
        tool_use_id: "b-1",
        tool_input: { command: "x" },
      };
      const checkFailed = { ...check, error: "exit 1" };
      const publishAll = (t: ReturnType<typeof harness>) => {
        t.publish("PreToolUse", agentPre);
        t.publish("PreToolUse", read);
        t.publish("PreToolUse", { tool_name: "Read", tool_input: { file_path: "/top" } });
        t.publish("PostToolUse", readDone);
        t.publish("PreToolUse", check);
        t.publish("PostToolUseFailure", checkFailed);
        t.publish("PostToolUseFailure", { tool_name: "Bash", error: "top level" });
        t.publish("PostToolUse", agentPost);
        t.publish("Stop");
      };

      it("passes every step that carries an agent id to onStep, unchanged and in order", async () => {
        const t = harness();
        await t.agents.open(spec);
        t.afterSubmit(() => publishAll(t));
        const steps: unknown[] = [];

        await t.agents.turn(
          name,
          "PIECE agents/a.md",
          () => undefined,
          (event) => steps.push(event),
        );

        expect(steps).toEqual([
          { kind: "PreToolUse", payload: read },
          { kind: "PostToolUse", payload: readDone },
          { kind: "PreToolUse", payload: check },
          { kind: "PostToolUseFailure", payload: checkFailed },
        ]);
      });

      it("gives the finish call the agent's full report, with the call agentCallOf makes", async () => {
        const t = harness();
        await t.agents.open(spec);
        t.afterSubmit(() => publishAll(t));
        const calls: unknown[][] = [];

        await t.agents.turn(
          name,
          "PIECE agents/a.md",
          (...args) => calls.push(args),
          () => undefined,
        );

        expect(calls).toEqual([
          [agentCallOf({ kind: "PreToolUse", payload: agentPre })],
          [agentCallOf({ kind: "PostToolUse", payload: agentPost }), fullReport],
        ]);
      });

      it("ends the turn as before when no one listens for steps", async () => {
        const t = harness();
        await t.agents.open(spec);
        t.afterSubmit(() => publishAll(t));
        const calls: AgentCall[] = [];

        const result = await t.agents.turn(name, "PIECE agents/a.md", (call) => calls.push(call));

        expect(result).toEqual({ kind: "stopped" });
        expect(calls.map((call) => call.status)).toEqual([undefined, "completed"]);
      });
    });
  });

  describe("attach", () => {
    it("attaches to a session left going without starting Claude, and sends the next turn there", async () => {
      const t = harness();
      await t.agents.open(spec);
      const restarted = t.make();

      await expect(restarted.open({ ...spec, attach: true })).resolves.toBeUndefined();

      expect(t.hosts.get(name)?.starts).toBe(1);
      expect(t.socketPaths).toEqual([socketPath()]);
      t.afterSubmit(() => t.publish("Stop"));
      await expect(restarted.turn(name, "PIECE agents/a.md", () => undefined)).resolves.toEqual({
        kind: "stopped",
      });
      expect(t.socketPaths).toEqual([socketPath(), socketPath()]);
      expect(t.hosts.get(name)?.inputs(name)).toContainEqual({ typed: "PIECE agents/a.md" });
    });

    it("stops the hook socket a first turn bound after its session was closed, and fails the turn", async () => {
      const t = harness();
      await t.agents.open(spec);
      const restarted = t.make();
      await restarted.open({ ...spec, attach: true });
      const stopsBefore = t.eventStops();
      const release = t.holdEvents();

      const turning = restarted.turn(name, "PIECE agents/a.md", () => undefined);
      await vi.waitFor(() => expect(t.socketPaths).toHaveLength(2));
      await restarted.close(name);
      release();

      await expect(turning).resolves.toEqual({ kind: "failed", reason: buildSessionGoneReason });
      expect(t.eventStops()).toBe(stopsBefore + 1);
    });
  });

  describe("alive and close", () => {
    it("is alive once open, and not after close", async () => {
      const t = harness();
      await t.agents.open(spec);

      expect(await t.agents.alive(name)).toBe(true);
      await t.agents.close(name);

      expect(await t.agents.alive(name)).toBe(false);
    });

    it("close stops the tmux session and the session's hook socket", async () => {
      const t = harness();
      await t.agents.open(spec);

      await t.agents.close(name);

      expect(await t.hosts.get(name)?.list()).toEqual([]);
      expect(t.eventStops()).toBe(1);
    });

    it("reaches a session it did not open through the tmux socket named after it", async () => {
      const t = harness();
      await t.agents.open(spec);
      const restarted = t.make();
      t.socketNames.length = 0;

      expect(await restarted.alive(name)).toBe(true);
      await restarted.close(name);

      expect(t.socketNames.every((socketName) => socketName === name)).toBe(true);
      expect(t.socketNames.length).toBeGreaterThan(0);
      expect(await t.hosts.get(name)?.list()).toEqual([]);
    });

    const closingOn = async (sessions: FakeSessionHost) => {
      await sessions.start(name, "/repo", "claude");
      return new ClaudeBuildAgents({
        home,
        sessions: () => sessions,
        cli: (host) => new ClaudeCli({ sessions: host }),
        events: async () => ({ events: new FakeEventSource(), stop: async () => undefined }),
      });
    };

    it("counts a session another close already ended as closed", async () => {
      const sessions = new RacingStopHost();
      const agents = await closingOn(sessions);

      await expect(Promise.all([agents.close(name), agents.close(name)])).resolves.toBeDefined();
      expect(await sessions.list()).toEqual([]);
    });

    it("reports a close that fails while the session is still running", async () => {
      const sessions = new FailingStopHost();
      const agents = await closingOn(sessions);

      await expect(agents.close(name)).rejects.toThrow("kill failed");
      expect(await sessions.list()).toEqual([name]);
    });
  });
});

const fixture = (file: string) =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/hooks/${file}.json`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;

const settings = buildSessionSettings({
  guardCommand: "true",
  hookCommand: hookCommand({
    nodePath: process.execPath,
    hookScriptPath: fileURLToPath(new URL("../../../bin/flowdeck-hook.ts", import.meta.url)),
  }),
});

type BuildHookEvent = keyof typeof settings.hooks;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openBuildSession(sessionId: string) {
  const home = await mkdtemp(join(tmpdir(), "fd-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const host = new ClaudeLikeHost();
  let socketPath = "";
  const agents = new ClaudeBuildAgents({
    home,
    sessions: () => host,
    cli: (sessions) => new ClaudeCli({ sessions, pollIntervalMs: 1, readyTimeoutMs: 200 }),
    alivePollMs: 5,
    events: async (path) => {
      socketPath = path;
      await mkdir(dirname(path), { recursive: true });
      const server = new HookSocketServer({ socketPath: path });
      await server.start();
      return { events: server, stop: () => server.stop() };
    },
  });
  await agents.open({
    sessionName: name,
    claudeSessionId: sessionId,
    workspaceDir: join(home, "workspace"),
    sessionSlugs: ["s1"],
    kitDir: join(home, "kit"),
    settingsPath: join(home, "build-settings.json"),
  });
  cleanups.push(() => agents.close(name));
  const submitted = new Promise<void>((resolve) => host.afterSubmit(resolve));

  const fire = (event: BuildHookEvent, payload: Record<string, unknown>) => {
    const command = settings.hooks[event]?.[0]?.hooks[0]?.command;
    if (command === undefined) throw new Error(`the build settings have no ${event} hook`);
    return new Promise<void>((resolve, reject) => {
      const child = spawn("sh", ["-c", command], {
        env: { ...process.env, FLOWDECK_SOCK: socketPath },
        stdio: ["pipe", "ignore", "inherit"],
      });
      child.on("error", reject);
      child.on("exit", () => resolve());
      child.stdin.end(JSON.stringify(payload));
    });
  };

  const calls: AgentCall[] = [];
  const steps: BuildStepEvent[] = [];
  const turn = () =>
    agents.turn(
      name,
      "PIECE sessions/s1/plugin/agents/s1.md",
      (call) => calls.push(call),
      (step) => steps.push(step),
    );

  return { submitted, fire, turn, calls, steps };
}

const stopOf = (sessionId: string) => ({ session_id: sessionId, hook_event_name: "Stop" });

describe("build session hooks through the real hook script and HookSocketServer", () => {
  it("ends the turn failed with Claude Code's message when the build's StopFailure hook fires", async () => {
    const payload = fixture("stop-failure");
    const session = await openBuildSession(String(payload["session_id"]));

    const turning = session.turn();
    await session.submitted;
    await session.fire("StopFailure", payload);

    await expect(turning).resolves.toEqual({
      kind: "failed",
      reason: payload["last_assistant_message"],
    });
  });

  it("gives a build agent's failed step to onStep when the build's PostToolUseFailure hook fires", async () => {
    const payload = fixture("post-tool-use-failure");
    const sessionId = String(payload["session_id"]);
    const session = await openBuildSession(sessionId);

    const turning = session.turn();
    await session.submitted;
    await session.fire("PostToolUseFailure", payload);
    await waitUntil(
      () => session.steps.length > 0,
      2000,
      () => "no PostToolUseFailure step reached onStep",
    );
    await session.fire("Stop", stopOf(sessionId));

    await expect(turning).resolves.toEqual({ kind: "stopped" });
    expect(session.steps).toMatchObject([
      {
        kind: "PostToolUseFailure",
        payload: {
          tool_use_id: payload["tool_use_id"],
          error: payload["error"],
          duration_ms: payload["duration_ms"],
        },
      },
    ]);
  });

  it("reports a failed main-thread Agent call to onCall when the build's PostToolUseFailure hook fires", async () => {
    const payload = fixture("post-tool-use-failure-agent");
    const sessionId = String(payload["session_id"]);
    const session = await openBuildSession(sessionId);

    const turning = session.turn();
    await session.submitted;
    await session.fire("PostToolUseFailure", payload);
    await waitUntil(
      () => session.calls.length > 0,
      2000,
      () => "no failed Agent call reached onCall",
    );
    await session.fire("Stop", stopOf(sessionId));

    await expect(turning).resolves.toEqual({ kind: "stopped" });
    expect(session.calls).toMatchObject([
      {
        toolUseId: "toolu_probe_agent",
        piece: "sessions/s1/plugin/agents/s1.md",
        status: "failed",
      },
    ]);
    expect(session.steps).toEqual([]);
  });
});
