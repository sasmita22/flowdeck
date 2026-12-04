import { describe, expect, it } from "vitest";
import { lower } from "../../../src/core/compiler/lower.js";
import { orchestratorPath, orchestratorSkill } from "../../../src/core/compiler/orchestrator.js";
import { pieceNames } from "../../../src/core/compiler/pieces.js";
import { scopeLine } from "../../../src/core/compiler/scope-line.js";
import { agentPrompt } from "../../../src/core/nodes/agent/execute.js";
import { order } from "../../../src/core/flow/order.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import {
  agent,
  branch,
  flow,
  fork,
  gate,
  join,
  loop,
  output,
  thenWire,
  trigger,
  twoSessionWorkflow,
  wire,
} from "../../fixtures/flow-builders.js";
import { handoffFolderLine } from "../../../src/core/flow/handoff.js";

const scope = { build: "fix-login", repo: "carousell-web", workspace: "/fd/workspaces/b1" };

const testsPassed = {
  variable: "tests-passed",
  yesIf: "all tests pass",
  noIf: "a test fails",
};

const labelled = <T extends { label: string }>(node: T, label: string): T => ({ ...node, label });

const sample = (): Flow =>
  flow(
    [
      trigger("t"),
      labelled(agent("p", { settings: { instructions: "Plan it." } }), "Plan"),
      labelled(agent("a"), "Code"),
      gate("g", { settings: { instruction: "Check the plan" } }),
      gate("k", { settings: { instruction: "Pick a colour" } }),
      loop("l", { settings: { condition: "tests pass", cap: 4, onCap: "ask" } }),
      labelled(agent("la", { parent: "l" }), "Fix"),
      branch("b", "proceed"),
      fork("f"),
      labelled(agent("x"), "Check"),
      labelled(agent("y"), "Check"),
      join("j", { settings: { wait: "first" } }),
      gate("h", {
        settings: { stopWhen: "conditional", condition: "tests fail", instruction: "report" },
      }),
      output("o"),
    ],
    [
      thenWire("t", "p"),
      thenWire("p", "a"),
      thenWire("a", "g"),
      thenWire("g", "k"),
      thenWire("k", "l"),
      thenWire("l", "la"),
      thenWire("l", "b"),
      wire("b", "yes", "f", "in"),
      wire("b", "no", "h", "in"),
      thenWire("f", "x"),
      thenWire("f", "y"),
      thenWire("x", "j"),
      thenWire("y", "j"),
      thenWire("j", "o"),
      thenWire("h", "o"),
    ],
  );

const manifestOf = (input: Flow) => {
  const { manifest } = lower(input, { name: scope.build, values: {} });
  const session = manifest.containers.find((container) => container.kind === "session");
  if (session === undefined) throw new Error("the flow has no session container");
  const pieces = pieceNames(input);
  return {
    ...session,
    nodes: session.nodes.map((node) => {
      const piece = pieces.get(node.id);
      return piece === undefined ? node : { ...node, piece };
    }),
  };
};

const skill = (input: Flow = sample()) => orchestratorSkill(manifestOf(input), scope);

const frontmatter = (content: string) => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  expect(match).not.toBeNull();
  return Object.fromEntries(
    (match?.[1] ?? "").split("\n").map((line) => {
      const at = line.indexOf(": ");
      return [line.slice(0, at), JSON.parse(line.slice(at + 2)) as unknown];
    }),
  );
};

const stepLines = (content: string) => content.split("\n").filter((line) => /^\d+\. /.test(line));

const lineOf = (content: string, nodeId: string) =>
  stepLines(content).find((line) => line.includes(`NODE ${nodeId} `)) ?? "";

describe("orchestratorSkill", () => {
  it("writes the session's plugin/skills/run/SKILL.md named run, its description opening with the scope line", () => {
    const { path, content } = skill();
    const fields = frontmatter(content);

    expect(path).toBe("sessions/main/plugin/skills/run/SKILL.md");
    expect(fields.name).toBe("run");
    expect(String(fields.description).startsWith(scopeLine(scope))).toBe(true);
  });

  it("says in its description that a session container's start command types it, not only a person", () => {
    const description = String(frontmatter(skill().content).description);

    expect(description).toContain(
      "by the start command the workspace's CLAUDE.md lists for a session container",
    );
    expect(description).not.toContain("without the Flowdeck app");
  });

  it("lists every node of the session once, in the order the runner uses, each with its node marker", () => {
    const ids = stepLines(skill().content).map((line) => /NODE (\S+) /.exec(line)?.[1]);

    expect(ids).toEqual(
      order(sample()).filter((id) => !id.startsWith("workspace-") && !id.startsWith("canvas-")),
    );
    expect(ids).toEqual(manifestOf(sample()).nodes.map((node) => node.id));
  });

  it("points a session container's hand-off files at the run's folder, never the repository folder", () => {
    const { content } = skill();

    expect(content).toContain(handoffFolderLine("session"));
    expect(content).not.toContain("`carousell-web/`");
    expect(content).not.toContain("this session's own folder");
  });

  it("points the workspace's hand-off files at the run's folder, never the repository folder", () => {
    const workspace = lower(sample(), { name: scope.build, values: {} }).manifest.containers.find(
      (container) => container.kind === "workspace",
    );
    expect(workspace).toBeDefined();
    if (workspace === undefined) return;

    const { content } = orchestratorSkill(workspace, { ...scope, kind: "workspace" });

    expect(content).toContain(handoffFolderLine("workspace"));
    expect(content).not.toContain("`carousell-web/`");
    expect(content).not.toContain("`workspace/`");
  });

  it("hands work only to agents: no step reads a skill or runs a command, and no line names a Prompt", () => {
    const { content } = skill();

    expect(lineOf(content, "p")).toContain("dispatch `fix-login-main:plan`");
    expect(content).not.toMatch(/by path and follow it|check its exit code|Prompt/);
  });

  it("dispatches an Agent node by its full name with its node marker, and waits", () => {
    const line = lineOf(skill().content, "a");

    expect(line).toContain("dispatch `fix-login-main:code`");
    expect(line).toContain(JSON.stringify("NODE a\nGo"));
    expect(line).toContain("wait");
  });

  it("says the run's choices are the Run choices text after the run command, and what to do with none", () => {
    const { content } = skill();
    const header = content.split("\n").find((line) => line.includes("Run choices:")) ?? "";

    expect(header).toContain("`/fix-login-main:run`");
    expect(header).toMatch(/with none, ask at every Always Gate and use the build summary/i);
    expect(stepLines(content)).not.toContain(header);
  });

  it("goes on past an Always Gate in auto mode, else asks in the chat showing its Instruction and waits", () => {
    expect(lineOf(skill().content, "g")).toBe(
      '4. NODE g (g): if the run\'s choices say auto mode, go on without asking; otherwise ask in the chat: "Check the plan", and wait for the answer before going on. Then go on to NODE k.',
    );
    expect(lineOf(skill().content, "k")).toMatch(
      /if the run's choices say auto mode, go on without asking; otherwise ask in the chat: "Pick a colour", and wait for the answer before going on\./,
    );
    expect(skill().content).not.toContain("may be skipped");
  });

  it("writes no Ask or Hard stop line: no answer options, and a Conditional Gate never asks in the chat", () => {
    const content = skill().content;

    expect(content).not.toContain("options:");
    expect(lineOf(content, "h")).not.toMatch(/ask in the chat/i);
  });

  it("repeats a Loop up to its cap", () => {
    const content = skill().content;

    expect(lineOf(content, "l")).toMatch(/repeat.*NODE la.*tests pass.*at most 4 rounds/);
  });

  it("reads a Branch's variable that no Agent produces from the run's choices, then the build summary, and names both ways", () => {
    const line = lineOf(skill().content, "b");

    expect(line).toMatch(/proceed.*run's choices.*build summary.*yes.*NODE f.*no.*NODE h/i);
    expect(line).not.toMatch(/ask/i);
    expect(line).not.toMatch(/json answer/);
    expect(line).not.toMatch(/decided/i);
  });

  it("reads a Branch's variable from the latest Agent producing it, then the run's choices, then the build summary, never asking", () => {
    const line = lineOf(
      skill(
        flow(
          [
            trigger("t"),
            labelled(agent("c", { settings: { produces: [testsPassed] } }), "Check"),
            branch("b", "tests-passed"),
            labelled(agent("y"), "Ship"),
            labelled(agent("n"), "Fix"),
            output("o"),
          ],
          [
            thenWire("t", "c"),
            thenWire("c", "b"),
            wire("b", "yes", "y", "in"),
            wire("b", "no", "n", "in"),
            thenWire("y", "o"),
            thenWire("n", "o"),
          ],
        ),
      ).content,
      "b",
    );

    expect(line).toMatch(/tests-passed.*json answer.*NODE c.*run's choices.*build summary/i);
    expect(line).not.toMatch(/ask/i);
    expect(line).not.toMatch(/missing|malformed/i);
    expect(line).toMatch(/yes.*NODE y.*no.*NODE n/);
  });

  it("stops the run at a producing Agent whose json answer does not set what it produces", () => {
    const line = lineOf(
      skill(
        flow(
          [trigger("t"), labelled(agent("c", { settings: { produces: [testsPassed] } }), "Check")],
          [thenWire("t", "c")],
        ),
      ).content,
      "c",
    );

    expect(line).toMatch(
      /If its json answer does not set `tests-passed`, end your reply with the line `STOPPED NODE c` and end your turn\./,
    );
  });

  it("stops the run at a producing Fork branch Agent the same way, and leaves other Agents without the line", () => {
    const forked = sample();
    const content = skill({
      ...forked,
      nodes: forked.nodes.map((node) =>
        node.id === "x" && node.type === "agent"
          ? { ...node, settings: { ...node.settings, produces: [testsPassed] } }
          : node,
      ),
    }).content;

    expect(lineOf(content, "x")).toMatch(/^\d+\. NODE x \(Check\): a branch of NODE f/);
    expect(lineOf(content, "x")).toMatch(
      /If its json answer does not set `tests-passed`, end your reply with the line `STOPPED NODE x` and end your turn\./,
    );
    expect(lineOf(content, "y")).not.toContain("STOPPED NODE");
    expect(lineOf(content, "a")).not.toContain("STOPPED NODE");
  });

  it("dispatches an Agent that produces variables with the produce lines of agentPrompt", () => {
    const line = lineOf(
      skill(
        flow(
          [trigger("t"), labelled(agent("c", { settings: { produces: [testsPassed] } }), "Check")],
          [thenWire("t", "c")],
        ),
      ).content,
      "c",
    );

    expect(line).toContain(JSON.stringify(agentPrompt({ id: "c", produces: [testsPassed] })));
    expect(line).toMatch(/fenced code block tagged json/);
    expect(line).toContain('\\"tests-passed\\": true if all tests pass, false if a test fails');
  });

  it("dispatches every Fork branch agent by full name in one message", () => {
    const line = lineOf(skill().content, "f");

    expect(line).toMatch(/one message/);
    expect(line).toContain("`fix-login-main:check`");
    expect(line).toContain("`fix-login-main:check-2`");
    expect(line).toContain(JSON.stringify("NODE x\nGo"));
    expect(line).toContain(JSON.stringify("NODE y\nGo"));
  });

  it("states the join mode", () => {
    const firstJoin = lineOf(skill().content, "j");
    const allFlow = sample();
    const allJoin = lineOf(
      skill({
        ...allFlow,
        nodes: allFlow.nodes.map((node) =>
          node.type === "join" ? { ...node, settings: { ...node.settings, wait: "all" } } : node,
        ),
      }).content,
      "j",
    );

    expect(firstJoin).toMatch(/first.*others are ignored/i);
    expect(allJoin).toMatch(/every branch has returned/i);
  });

  it("states a Conditional Gate as a hard rule on its condition", () => {
    expect(lineOf(skill().content, "h")).toMatch(/hard rule.*tests fail/i);
  });

  it("leaves a Conditional Gate's line as it was, with no word of the run's choices", () => {
    expect(lineOf(skill().content, "h")).toMatch(
      /^\d+\. NODE h \(h\): hard rule: if tests fail, stop the run at once: show report, end your reply with the line `STOPPED NODE h` and end your turn\. Then go on to NODE o\.$/,
    );
  });

  it("tells a Conditional Gate to show its Instruction and end its reply with the line naming its node", () => {
    expect(lineOf(skill().content, "h")).toContain(
      "show report, end your reply with the line `STOPPED NODE h` and end your turn.",
    );
  });

  it("tells a Loop that fails at its cap to end its reply with the line naming its node, and one that asks not to", () => {
    const failing = sample();
    const failingLoop = lineOf(
      skill({
        ...failing,
        nodes: failing.nodes.map((node) =>
          node.type === "loop" ? { ...node, settings: { ...node.settings, onCap: "fail" } } : node,
        ),
      }).content,
      "l",
    );

    expect(failingLoop).toContain(
      "at the cap, stop the run as failed: end your reply with the line `STOPPED NODE l` and end your turn.",
    );
    expect(lineOf(skill().content, "l")).not.toContain("STOPPED NODE");
  });

  it("states a Stop's output as the run's result handed back to the user, not a file a step writes", () => {
    const stopped = flow(
      [
        trigger("t"),
        labelled(output("o", { settings: { name: "summary", type: "markdown" } }), "Done"),
      ],
      [thenWire("t", "o")],
    );
    const line = lineOf(skill(stopped).content, "o");

    expect(line).toMatch(/^\d+\. NODE o \(Done\): /);
    expect(line).toContain("the run ends here");
    expect(line).toContain("`summary` (markdown)");
    expect(line).toContain("handed back to the user");
    expect(line).toContain("not a file any step writes");
    expect(line).not.toContain("is ready");
  });

  it("refuses a library node, which is expanded before the build", () => {
    const manifest = {
      prefix: "fix-login",
      orchestrator: "run",
      wires: [],
      nodes: [
        {
          id: "lib",
          type: "library" as const,
          label: "android-app",
          settings: { libraryId: "lib-1", label: "android-app", overrides: {} },
        },
      ],
    };

    expect(() => orchestratorSkill(manifest, scope)).toThrow(
      "library nodes are expanded before the build",
    );
  });

  it("changes when a wire changes, and is the same for the same flow", () => {
    const base = sample();
    const rewired = {
      ...base,
      wires: base.wires.map((item) =>
        item.kind === "then" && item.from.node === "b" && item.from.port === "yes"
          ? { ...item, to: { node: "h", port: "in" } }
          : item.kind === "then" && item.from.node === "b" && item.from.port === "no"
            ? { ...item, to: { node: "f", port: "in" } }
            : item,
      ),
    };

    expect(skill()).toStrictEqual(skill());
    expect(skill(rewired).content).not.toBe(skill().content);
  });

  it("names every agent and skill with this build's prefix", () => {
    const named = [...skill().content.matchAll(/`([a-z0-9-]+):([a-z0-9-]+)`/g)];

    expect(named.length).toBeGreaterThan(0);
    for (const [, prefix] of named) expect(prefix).toBe("fix-login-main");
  });
});

describe("an orchestrator per container", () => {
  const containers = () =>
    lower(twoSessionWorkflow(), { name: "fix-login", values: {} }).manifest.containers ?? [];

  const rootOf = (container: { kind: string; slug: string }) =>
    container.kind === "workspace" ? "workspace" : `sessions/${container.slug}`;

  const markers = (content: string) =>
    content.split("\n").flatMap((line) => /^\d+\. NODE (\S+) /.exec(line)?.[1] ?? []);

  it("places the orchestrator under the container root it is given", () => {
    expect(orchestratorPath("workspace")).toBe("workspace/plugin/skills/run/SKILL.md");
    expect(orchestratorPath("sessions/ios")).toBe("sessions/ios/plugin/skills/run/SKILL.md");
  });

  it("writes one orchestrator per container, each at its own root", () => {
    const paths = containers().map((container) => orchestratorSkill(container, scope).path);

    expect(paths).toEqual(containers().map((container) => orchestratorPath(rootOf(container))));
    expect(paths).toEqual([
      "workspace/plugin/skills/run/SKILL.md",
      "sessions/android/plugin/skills/run/SKILL.md",
      "sessions/ios/plugin/skills/run/SKILL.md",
    ]);
  });

  it("walks only its own container's nodes: the ios orchestrator names no android node", () => {
    const ios = containers().find((container) => container.slug === "ios");
    expect(ios).toBeDefined();
    if (ios === undefined) return;

    const content = orchestratorSkill(ios, scope).content;

    expect(markers(content)).toEqual(["session-2-start", "session-2-plan", "session-2-stop"]);
    expect(content).not.toContain("session-1-");
    expect(content).not.toContain("fix-login-android");
    expect(content).toContain("fix-login-ios:plan");
  });
});
