import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFakeClaude } from "../../e2e/fake-claude.js";
import { ClaudeCli } from "../../src/adapters/claude/claude-cli.js";
import { TmuxSessionHost } from "../../src/adapters/tmux/tmux-session-host.js";
import { shellQuote } from "../../src/core/compiler/hook-settings.js";
import { lower } from "../../src/core/compiler/lower.js";
import { orchestratorSkill } from "../../src/core/compiler/orchestrator.js";
import { pieceNames } from "../../src/core/compiler/pieces.js";
import type { Flow } from "../../src/core/flow/schema.js";
import {
  agent,
  branch,
  flow,
  fork,
  gate,
  join as joinNode,
  output,
  thenWire,
  trigger,
  wire,
} from "../fixtures/flow-builders.js";
import { killTmuxServer } from "../fixtures/live-claude.js";

type HookEvent = {
  hook_event_name: string;
  tool_input?: { prompt?: string };
  tool_response?: { content?: { text?: string }[] };
  last_assistant_message?: string;
};

const labelled = <T extends { label: string }>(node: T, label: string): T => ({ ...node, label });

const forkFlow = (): Flow =>
  flow(
    [
      labelled(trigger("t"), "Start"),
      labelled(fork("f"), "Fork"),
      labelled(agent("a"), "A"),
      labelled(agent("b"), "B"),
      labelled(joinNode("j"), "Join"),
      labelled(agent("c"), "C"),
      labelled(output("o"), "Stop"),
    ],
    [
      thenWire("t", "f"),
      thenWire("f", "a"),
      thenWire("f", "b"),
      thenWire("a", "j"),
      thenWire("b", "j"),
      thenWire("j", "c"),
      thenWire("c", "o"),
    ],
  );

const conditionalGateFlow = (): Flow =>
  flow(
    [
      labelled(trigger("t"), "Start"),
      labelled(agent("a"), "A"),
      labelled(
        gate("h", { settings: { stopWhen: "conditional", condition: "tests fail" } }),
        "Guard",
      ),
      labelled(agent("b"), "B"),
      labelled(output("o"), "Stop"),
    ],
    [thenWire("t", "a"), thenWire("a", "h"), thenWire("h", "b"), thenWire("b", "o")],
  );

const producingFlow = (): Flow =>
  flow(
    [
      labelled(trigger("t"), "Start"),
      labelled(
        agent("c", {
          settings: { produces: [{ variable: "x", yesIf: "it holds", noIf: "it does not" }] },
        }),
        "Check",
      ),
      labelled(output("o"), "Stop"),
    ],
    [thenWire("t", "c"), thenWire("c", "o")],
  );

const branchFlow = (): Flow =>
  flow(
    [
      labelled(trigger("t"), "Start"),
      labelled(branch("b", "go"), "Go?"),
      labelled(agent("y"), "Ship"),
      labelled(agent("n"), "Hold"),
      labelled(output("o"), "Stop"),
    ],
    [
      thenWire("t", "b"),
      wire("b", "yes", "y", "in"),
      wire("b", "no", "n", "in"),
      thenWire("y", "o"),
      thenWire("n", "o"),
    ],
  );

const alwaysGateFlow = (): Flow =>
  flow(
    [
      labelled(trigger("t"), "Start"),
      labelled(gate("g", { settings: { stopWhen: "always", instruction: "Check it" } }), "Ask"),
      labelled(agent("a"), "A"),
      labelled(output("o"), "Stop"),
    ],
    [thenWire("t", "g"), thenWire("g", "a"), thenWire("a", "o")],
  );

const runSkillOf = (input: Flow) => {
  const scope = { build: "fork", repo: "repo", workspace: "/fd/workspaces/fork" };
  const { manifest } = lower(input, { name: scope.build, values: {} });
  const session = manifest.containers.find((container) => container.kind === "session");
  if (session === undefined) throw new Error("the flow has no session container");
  const pieces = pieceNames(input);
  const nodes = session.nodes.map((node) => {
    const piece = pieces.get(node.id);
    return piece === undefined ? node : { ...node, piece };
  });
  return orchestratorSkill(
    { ...session, nodes, orchestrator: "plugin/skills/run/SKILL.md" },
    scope,
  );
};

const labelOf = (event: HookEvent) => {
  const node = /^NODE (\S+)/.exec(event.tool_input?.prompt ?? "")?.[1];
  return node === undefined ? event.hook_event_name : `${event.hook_event_name} ${node}`;
};

const recordingSocket = (events: HookEvent[]) =>
  createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => (text += chunk));
    socket.on("end", () => {
      for (const line of text.split("\n")) {
        if (line.trim() !== "") events.push(JSON.parse(line) as HookEvent);
      }
    });
  });

const answeringSocket = (events: HookEvent[]) =>
  createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
      const lines = text.split("\n");
      text = lines.pop() ?? "";
      for (const line of lines.filter((entry) => entry.trim() !== "")) {
        events.push(JSON.parse(line) as HookEvent);
        socket.write("{}\n");
      }
    });
  });

describe("the fake Claude session", () => {
  const name = `fd-test-fake-session-${process.pid}`;
  let dir: string | undefined;
  let hooks: Server | undefined;

  afterEach(async () => {
    hooks?.close();
    hooks = undefined;
    await killTmuxServer(name);
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("shows the input box Claude's readiness check looks for", async () => {
    dir = await mkdtemp(join(tmpdir(), "fd-fake-session-"));
    const bin = join(dir, "bin");
    await writeFakeClaude(bin);
    const sessions = new TmuxSessionHost({ socketName: name });
    const command = [
      process.execPath,
      join(bin, "fake-claude.cjs"),
      "session",
      "--session-id",
      randomUUID(),
    ]
      .map(shellQuote)
      .join(" ");
    const sock = join(dir, "hooks.sock");
    hooks = createServer((socket) => socket.resume());
    await new Promise<void>((listening) => hooks?.listen(sock, listening));
    await sessions.start(name, dir, command, { FLOWDECK_SOCK: sock });

    const cli = new ClaudeCli({ sessions, readyTimeoutMs: 2000 });

    await expect(cli.waitUntilReady(name)).resolves.toBeUndefined();
  });

  describe("as the claude command", () => {
    const fakeIn = async () => {
      dir = await mkdtemp(join(tmpdir(), "fd-fake-session-"));
      const bin = join(dir, "bin");
      await writeFakeClaude(bin);
      return bin;
    };
    const linesOf = async (path: string) =>
      (await readFile(path, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const agents = (bin: string) =>
      spawnSync(process.execPath, [join(bin, "fake-claude.cjs"), "agents", "--json"], {
        encoding: "utf8",
      });

    it("answers agents --json with the agents.json beside it", async () => {
      const bin = await fakeIn();
      const listed = [{ sessionId: "s-hub", name: "hub-name" }];
      await writeFile(join(bin, "agents.json"), JSON.stringify(listed));

      const result = agents(bin);

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(listed);
    });

    it("answers agents --json with an empty list when there is no agents.json", async () => {
      const result = agents(await fakeIn());

      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([]);
    });

    const startIn = async (bin: string, session: string[], env: Record<string, string>) => {
      const command = [
        process.execPath,
        join(bin, "fake-claude.cjs"),
        ...session,
        "--name",
        name,
        "--settings",
        join(dir ?? "", "settings.json"),
        "--plugin-dir",
        join(dir ?? "", "plugin"),
        "--add-dir",
        join(dir ?? "", "workspace"),
        "--append-system-prompt",
        "Rules.",
      ]
        .map(shellQuote)
        .join(" ");
      const sessions = new TmuxSessionHost({ socketName: name });
      await sessions.start(name, dir ?? "", command, env);
      return sessions;
    };

    it.each([
      ["--session-id", ["--session-id", "s-alpha"]],
      ["--resume", ["--resume", "s-alpha"]],
    ])("records a start with %s, its argv and its session variables", async (_flag, session) => {
      const bin = await fakeIn();
      const env = {
        FD_SESSION_BETA_TMUX: "fd-mt-beta",
        FD_SESSION_GAMMA_TMUX: "fd-mt-gamma",
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      };

      await startIn(bin, session, env);

      await expect.poll(async () => (await linesOf(join(bin, "starts.jsonl"))).length).toBe(1);
      const [start] = await linesOf(join(bin, "starts.jsonl"));
      expect(start?.["argv"]).toEqual(expect.arrayContaining([...session, "--name", name]));
      expect(start?.["argv"]).toEqual(
        expect.arrayContaining(["--plugin-dir", "--add-dir", "--append-system-prompt"]),
      );
      expect(start?.["env"]).toEqual(env);
    });

    it("records each prompt the session receives with its name", async () => {
      const bin = await fakeIn();
      const sessions = await startIn(bin, ["--session-id", "s-alpha"], {});
      const cli = new ClaudeCli({ sessions, readyTimeoutMs: 5000 });
      await cli.waitUntilReady(name);

      await cli.sendPrompt(name, "/alpha:run");

      await expect
        .poll(async () => linesOf(join(bin, "prompts.jsonl")))
        .toEqual([{ name, prompt: "/alpha:run" }]);
    });
  });

  const runFake = async (
    input: Flow,
    agentFiles: Record<string, string> = {},
    { prompt = "/fork:run", claudeMd }: { prompt?: string; claudeMd?: string } = {},
  ) => {
    dir = await mkdtemp(join(tmpdir(), "fd-fake-session-"));
    const bin = join(dir, "bin");
    await writeFakeClaude(bin);
    if (claudeMd !== undefined) await writeFile(join(dir, "CLAUDE.md"), claudeMd);
    const skill = runSkillOf(input);
    await mkdir(dirname(join(dir, skill.path)), { recursive: true });
    await writeFile(join(dir, skill.path), skill.content);
    const pieces = pieceNames(input);
    for (const [nodeId, text] of Object.entries(agentFiles)) {
      const agents = join(dir, "plugin", "agents");
      await mkdir(agents, { recursive: true });
      await writeFile(join(agents, `${pieces.get(nodeId) ?? nodeId}.md`), text);
    }
    const sessions = new TmuxSessionHost({ socketName: name });
    const command = [
      process.execPath,
      join(bin, "fake-claude.cjs"),
      "session",
      "--session-id",
      randomUUID(),
      "--plugin-dir",
      join(dir, "plugin"),
      prompt,
    ]
      .map(shellQuote)
      .join(" ");
    const sock = join(dir, "hooks.sock");
    const events: HookEvent[] = [];
    hooks = recordingSocket(events);
    await new Promise<void>((listening) => hooks?.listen(sock, listening));

    await sessions.start(name, dir, command, { FLOWDECK_SOCK: sock });

    await expect
      .poll(() => events.some((event) => event.hook_event_name === "Stop"), { timeout: 10_000 })
      .toBe(true);
    return events;
  };

  it("dispatches a Fork's branches as one batch before the steps after the Join", async () => {
    const events = await runFake(forkFlow());

    expect(
      events.filter((event) => event.hook_event_name !== "UserPromptSubmit").map(labelOf),
    ).toEqual([
      "PreToolUse a",
      "PreToolUse b",
      "PostToolUse a",
      "PostToolUse b",
      "PreToolUse c",
      "PostToolUse c",
      "Stop",
    ]);
  });

  it("stops at a Conditional Gate after a node holding the met verb", async () => {
    const events = await runFake(conditionalGateFlow(), { a: "fake: met" });

    expect(
      events.filter((event) => event.hook_event_name !== "UserPromptSubmit").map(labelOf),
    ).toEqual(["PreToolUse a", "PostToolUse a", "Stop"]);
    expect(events.at(-1)?.last_assistant_message?.split("\n").at(-1)).toBe("STOPPED NODE h");
  });

  describe("a session Agent that produces a variable", () => {
    const replyOf = (events: HookEvent[]) =>
      events.find(
        (event) => event.hook_event_name === "PostToolUse" && labelOf(event) === "PostToolUse c",
      )?.tool_response?.content?.[0]?.text;

    it("returns the fenced json setting it when the Agent holds a set line", async () => {
      const events = await runFake(producingFlow(), { c: "Check it.\nfake: set x yes\n" });

      expect(replyOf(events)).toBe('Done.\n```json\n{"x": true}\n```');
    });

    it("returns a reply setting nothing when the Agent holds no set line", async () => {
      const events = await runFake(producingFlow(), { c: "Check it.\n" });

      expect(replyOf(events)).toBe("Fake report from c.");
    });
  });

  describe("a session Branch", () => {
    const summary = "# Build fork\n\n- Variable go: false\n";
    const dispatched = (events: HookEvent[]) =>
      events.filter((event) => event.hook_event_name === "PreToolUse").map(labelOf);

    it("takes the path the run's choices pick over the build summary", async () => {
      const events = await runFake(
        branchFlow(),
        {},
        { prompt: "/fork:run Run choices: auto mode, go=yes", claudeMd: summary },
      );

      expect(dispatched(events)).toEqual(["PreToolUse y"]);
    });

    it("takes the build summary's path when the run has no choices", async () => {
      const events = await runFake(branchFlow(), {}, { claudeMd: summary });

      expect(dispatched(events)).toEqual(["PreToolUse n"]);
    });
  });

  describe("a session Always Gate", () => {
    const settled = () => new Promise((done) => setTimeout(done, 500));

    it("stops and pauses without auto mode in the run's choices", async () => {
      const events = await runFake(alwaysGateFlow());
      await settled();

      expect(
        events.filter((event) => event.hook_event_name !== "UserPromptSubmit").map(labelOf),
      ).toEqual(["Stop"]);
    });

    it("goes on in auto mode", async () => {
      const events = await runFake(
        alwaysGateFlow(),
        {},
        { prompt: "/fork:run Run choices: auto mode" },
      );

      expect(
        events.filter((event) => event.hook_event_name !== "UserPromptSubmit").map(labelOf),
      ).toEqual(["PreToolUse a", "PostToolUse a", "Stop"]);
    });
  });

  describe("a workspace turn whose Agent sets variables", () => {
    const replyTo = async (agentFile: string) => {
      dir = await mkdtemp(join(tmpdir(), "fd-fake-session-"));
      const bin = join(dir, "bin");
      await writeFakeClaude(bin);
      const agents = join(dir, "plugin", "agents");
      await mkdir(agents, { recursive: true });
      await writeFile(join(agents, "check.md"), agentFile);
      const sessions = new TmuxSessionHost({ socketName: name });
      const command = [
        process.execPath,
        join(bin, "fake-claude.cjs"),
        "--session-id",
        randomUUID(),
        "--plugin-dir",
        join(dir, "plugin"),
      ]
        .map(shellQuote)
        .join(" ");
      const sock = join(dir, "hooks.sock");
      const events: HookEvent[] = [];
      hooks = answeringSocket(events);
      await new Promise<void>((listening) => hooks?.listen(sock, listening));
      await sessions.start(name, dir, command, { FLOWDECK_SOCK: sock });
      const cli = new ClaudeCli({ sessions, readyTimeoutMs: 5000 });
      await cli.waitUntilReady(name);

      await cli.sendPrompt(
        name,
        'Use the Agent tool with subagent_type "fork:check" and the prompt "NODE check\\nGo".',
      );

      await expect
        .poll(() => events.some((event) => event.hook_event_name === "Stop"), { timeout: 10_000 })
        .toBe(true);
      return events.find((event) => event.hook_event_name === "Stop")?.last_assistant_message;
    };

    it.each([
      ["yes", true],
      ["no", false],
    ])("ends the turn with a fenced json for set approved %s", async (word, value) => {
      const reply = await replyTo(`Check it.\nfake: set approved ${word}\n`);

      expect(reply).toBe(`Done.\n\`\`\`json\n{"approved": ${String(value)}}\n\`\`\``);
    });

    it("combines several set lines into one object", async () => {
      const reply = await replyTo("Check it.\nfake: set approved yes\nfake: set docs no\n");

      expect(reply).toBe('Done.\n```json\n{"approved": true, "docs": false}\n```');
    });

    it("sets nothing when the Agent holds no set line", async () => {
      const reply = await replyTo("Check it.\n");

      expect(reply).toBe("ok");
    });
  });
});
