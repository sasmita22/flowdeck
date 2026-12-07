import { describe, expect, it } from "vitest";
import { lower } from "../../../src/core/compiler/lower.js";
import { orchestratorPath, orchestratorSkill } from "../../../src/core/compiler/orchestrator.js";
import { pieceNames } from "../../../src/core/compiler/pieces.js";
import { scopeLine } from "../../../src/core/compiler/scope-line.js";
import { agentPrompt, agentTurnNode } from "../../../src/core/nodes/agent/execute.js";
import { order } from "../../../src/core/flow/order.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  fork,
  gate,
  join,
  loop,
  output,
  thenWire,
  trigger,
  twoSessionWorkflow,
  wire,
  workspaceFlow,
} from "../../fixtures/flow-builders.js";
import { handoffFolderLine } from "../../../src/core/flow/handoff.js";
import {
  containerRoundLine,
  runVariableLine,
  runVariablesLine,
} from "../../../src/core/compiler/flowdeck-plugin.js";
import type { Variable } from "../../../src/core/flow/variables.js";

const scope = { build: "fix-login", repo: "carousell-web", workspace: "/fd/workspaces/b1" };

const testsPassed = {
  variable: "tests-passed",
  trueIf: "all tests pass",
  falseIf: "a test fails",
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
      wire("b", "true", "f", "in"),
      wire("b", "false", "h", "in"),
      thenWire("f", "x"),
      thenWire("f", "y"),
      thenWire("x", "j"),
      thenWire("y", "j"),
      thenWire("j", "o"),
      thenWire("h", "o"),
    ],
  );

const manifestOf = (input: Flow) => {
  const { manifest } = lower(input, { name: scope.build });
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

const skill = (input: Flow = sample()) =>
  orchestratorSkill(manifestOf(input), scope, input.settings.variables);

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
    const workspace = lower(sample(), { name: scope.build }).manifest.containers.find(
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

  it("never mentions run choices or auto mode, in a session container or the workspace", () => {
    const workspace = lower(sample(), { name: scope.build }).manifest.containers.find(
      (container) => container.kind === "workspace",
    );
    if (workspace === undefined) throw new Error("the flow has no workspace container");

    for (const { content } of [
      skill(),
      orchestratorSkill(workspace, { ...scope, kind: "workspace" }),
    ]) {
      expect(content).not.toMatch(/run choices|auto mode|auto-mode|name=value/i);
    }
  });

  it("asks in the chat at an Always Gate, showing its Instruction, and waits, with no way to skip it", () => {
    expect(lineOf(skill().content, "g")).toBe(
      '4. NODE g (g): ask in the chat: "Check the plan", and wait for the answer before going on. Then go on to NODE k.',
    );
    expect(lineOf(skill().content, "k")).toMatch(
      /: ask in the chat: "Pick a colour", and wait for the answer before going on\./,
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

  it("reads a Branch's variable that no Agent produces from what the variables line prints, and names both ways", () => {
    const line = lineOf(skill().content, "b");

    expect(line).toContain("`proceed`");
    expect(line).toContain(runVariablesLine(scope.workspace));
    expect(line).toMatch(/if true, go to NODE f; if false, go to NODE h\./);
    expect(line).not.toMatch(/\b(yes|no)\b/i);
    expect(line).not.toMatch(/json answer/);
    expect(line).not.toMatch(/build summary/);
    expect(line).not.toMatch(/decided/i);
  });

  it("reads a Branch's variable that an Agent produces from what the variables line prints, not from the Agent's json answer", () => {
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
            wire("b", "true", "y", "in"),
            wire("b", "false", "n", "in"),
            thenWire("y", "o"),
            thenWire("n", "o"),
          ],
        ),
      ).content,
      "b",
    );

    expect(line).toContain("`tests-passed`");
    expect(line).toContain(runVariablesLine(scope.workspace));
    expect(line).not.toMatch(/json answer/);
    expect(line).not.toMatch(/build summary/);
    expect(line).not.toMatch(/missing|malformed/i);
    expect(line).toMatch(/if true, go to NODE y; if false, go to NODE n\./);
    expect(line).not.toMatch(/\b(yes|no)\b/i);
  });

  it("names a Branch's exit for every option of its enum variable and its otherwise exit", () => {
    const line = lineOf(
      skill(
        flow(
          [
            trigger("t"),
            branch("b", "kind"),
            labelled(agent("x"), "Fix"),
            labelled(agent("y"), "Build"),
            labelled(agent("z"), "Skip"),
            output("o"),
          ],
          [
            thenWire("t", "b"),
            wire("b", "bug", "x", "in"),
            wire("b", "feature", "y", "in"),
            wire("b", "else", "z", "in"),
            thenWire("x", "o"),
            thenWire("y", "o"),
            thenWire("z", "o"),
          ],
          {
            ...flowSettings,
            variables: [
              { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
            ],
          },
        ),
      ).content,
      "b",
    );

    expect(line).toMatch(
      /; if bug, go to NODE x[^;]*; if feature, go to NODE y[^;]*; otherwise, go to NODE z[^;]*\.$/,
    );
    expect(line).not.toMatch(/\belse\b/);
    expect(line).not.toMatch(/\b(yes|no|true|false)\b/i);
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
      /If its json answer does not set `tests-passed`, send the workspace session `main stopped at NODE c: <what this step shows>` as the report section says, then end your reply with the line `STOPPED NODE c` and end your turn\./,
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
      /If its json answer does not set `tests-passed`, send the workspace session `main stopped at NODE x: <what this step shows>` as the report section says, then end your reply with the line `STOPPED NODE x` and end your turn\./,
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

    expect(line).toContain(
      JSON.stringify(
        agentPrompt(
          agentTurnNode(
            { id: "c", settings: { instructions: "", model: "", produces: [testsPassed] } },
            [],
          ),
        ),
      ),
    );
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
      /^\d+\. NODE h \(h\): hard rule: if tests fail, stop the run at once: show report, send the workspace session `main stopped at NODE h: <what this step shows>` as the report section says, then end your reply with the line `STOPPED NODE h` and end your turn\. Then go on to NODE o\.$/,
    );
  });

  it("tells a Conditional Gate to show its Instruction and end its reply with the line naming its node", () => {
    expect(lineOf(skill().content, "h")).toContain(
      "show report, send the workspace session `main stopped at NODE h: <what this step shows>` as the report section says, then end your reply with the line `STOPPED NODE h` and end your turn.",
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
      "at the cap, stop the run as failed: send the workspace session `main stopped at NODE l: <what this step shows>` as the report section says, then end your reply with the line `STOPPED NODE l` and end your turn.",
    );
    expect(lineOf(skill().content, "l")).not.toContain("STOPPED NODE");
  });

  it("states a Stop's output as the run's result handed back to the workspace session, not a file a step writes", () => {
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
    expect(line).toContain("handed back to the workspace session");
    expect(line).toContain("send `main finished` as the report section says");
    expect(line).toContain("not a file any step writes");
    expect(line).not.toContain("is ready");
  });

  it("refuses a library node, which is expanded before the build", () => {
    const manifest = {
      kind: "session" as const,
      slug: "main",
      prefix: "fix-login",
      orchestrator: "run",
      wires: [],
      nodes: [
        {
          id: "lib",
          type: "library" as const,
          label: "android-app",
          settings: { libraryId: "lib-1", label: "android-app", overrides: {}, outputs: {} },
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
        item.kind === "then" && item.from.node === "b" && item.from.port === "true"
          ? { ...item, to: { node: "h", port: "in" } }
          : item.kind === "then" && item.from.node === "b" && item.from.port === "false"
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
    lower(twoSessionWorkflow(), { name: "fix-login" }).manifest.containers ?? [];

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

describe("a session container's report to the workspace session", () => {
  const report = [
    "## Report to the workspace session",
    "",
    "End every run of this skill with one line to the workspace session, sent with SendMessage to the name `node '/fd/workspaces/b1/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs' hub '/fd/workspaces/b1'` prints, then end your turn. Look the name up for each message: it changes whenever the workspace session restarts.",
    "",
    "- `main finished`: the run reached its Stop step, or a path with no step left to go on to. First record it with `node '/fd/workspaces/b1/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs' report '/fd/workspaces/b1' 'main' finished`, which prints the name to send it to.",
    "- `main stopped at NODE <id>: <what the step shows>`: a step's line told you to stop the run. First record it with `node '/fd/workspaces/b1/.claude/skills/flowdeck/hooks/flowdeck-workspace-run.cjs' report '/fd/workspaces/b1' 'main' stopped`, which prints the name to send it to.",
    "- `main refused: <reason>`: a call was refused, and its reason says to tell the workspace session.",
    "",
  ].join("\n");

  const stopsAt = (nodeId: string) =>
    `send the workspace session \`main stopped at NODE ${nodeId}: <what this step shows>\` as the report section says, then end your reply with the line \`STOPPED NODE ${nodeId}\` and end your turn`;

  const finishedAt = (content: string) =>
    stepLines(content).filter((line) => line.includes("`main finished`"));

  const hardGate = (id: string) =>
    gate(id, {
      settings: { stopWhen: "conditional", condition: "tests fail", instruction: "why" },
    });

  it("ends the run skill with the report, after every step", () => {
    const { content } = skill();

    expect(content.endsWith(`\n\n${report}`)).toBe(true);
  });

  it("reports finished from a Branch container's Stop, whichever path ran", () => {
    const { content } = skill(
      flow(
        [
          trigger("t"),
          labelled(agent("r"), "Review"),
          branch("b", "proceed"),
          labelled(agent("y"), "Fix"),
          labelled(agent("n"), "Skip"),
          output("o"),
        ],
        [
          thenWire("t", "r"),
          thenWire("r", "b"),
          wire("b", "true", "y", "in"),
          wire("b", "false", "n", "in"),
          thenWire("y", "o"),
          thenWire("n", "o"),
        ],
      ),
    );

    expect(finishedAt(content)).toEqual([lineOf(content, "o")]);
    expect(content.endsWith(report)).toBe(true);
  });

  it("reports finished from a Loop container's Stop, not from the Loop's body", () => {
    const { content } = skill(
      flow(
        [
          trigger("t"),
          loop("l", { settings: { condition: "tests pass", cap: 3, onCap: "ask" } }),
          labelled(agent("la", { parent: "l" }), "Fix"),
          output("o"),
        ],
        [thenWire("t", "l"), thenWire("l", "la"), thenWire("l", "o")],
      ),
    );

    expect(finishedAt(content)).toEqual([lineOf(content, "o")]);
    expect(content.endsWith(report)).toBe(true);
  });

  it("tells a Loop to record every round's decision, the last one included", () => {
    const { content } = skill(
      flow(
        [
          trigger("t"),
          loop("l", { settings: { condition: "tests pass", cap: 3, onCap: "ask" } }),
          labelled(agent("la", { parent: "l" }), "Fix"),
          output("o"),
        ],
        [thenWire("t", "l"), thenWire("l", "la"), thenWire("l", "o")],
      ),
    );
    const done = containerRoundLine(scope.workspace, "main", "l", "done");
    const again = containerRoundLine(scope.workspace, "main", "l", "continue");

    expect(lineOf(content, "l")).toContain(
      `at most 3 rounds; at the cap, ask in the chat what to do. After each round, the last one included, record its decision: run \`${done}\` if tests pass, otherwise run \`${again}\`. Then go on to NODE o.`,
    );
  });

  it("asks a session container's only Gate itself and reports to the workspace session", () => {
    const { content } = skill(
      flow([trigger("t"), hardGate("g"), output("o")], [thenWire("t", "g"), thenWire("g", "o")]),
    );

    expect(lineOf(content, "g")).toContain(stopsAt("g"));
    expect(content.endsWith(report)).toBe(true);
  });

  it("reports a stop at a Gate in the middle of the container from the Gate's own line", () => {
    const { content } = skill(
      flow(
        [
          trigger("t"),
          labelled(agent("a1"), "Code"),
          hardGate("g"),
          labelled(agent("a2"), "Ship"),
          output("o"),
        ],
        [thenWire("t", "a1"), thenWire("a1", "g"), thenWire("g", "a2"), thenWire("a2", "o")],
      ),
    );

    expect(lineOf(content, "g")).toContain(stopsAt("g"));
    expect(lineOf(content, "a1")).not.toContain("stopped at NODE");
    expect(lineOf(content, "a2")).not.toContain("stopped at NODE");
  });

  it("reports finished only after a Gate that is the container's last step", () => {
    const { content } = skill(
      flow(
        [trigger("t"), labelled(agent("a1"), "Code"), hardGate("g"), output("o")],
        [thenWire("t", "a1"), thenWire("a1", "g"), thenWire("g", "o")],
      ),
    );
    const lines = stepLines(content);

    expect(lineOf(content, "a1")).not.toContain("finished");
    expect(lineOf(content, "g")).toContain(stopsAt("g"));
    expect(finishedAt(content)).toEqual([lineOf(content, "o")]);
    expect(lines.indexOf(lineOf(content, "o"))).toBeGreaterThan(
      lines.indexOf(lineOf(content, "g")),
    );
  });

  it("leaves a workspace container's Loop line without a round record", () => {
    const input = workspaceFlow(
      [
        trigger("t"),
        loop("l", { settings: { condition: "tests pass", cap: 3, onCap: "ask" } }),
        labelled(agent("la", { parent: "l" }), "Fix"),
        output("o"),
      ],
      [thenWire("t", "l"), thenWire("l", "la"), thenWire("l", "o")],
    );
    const container = lower(input, { name: scope.build }).manifest.containers.find(
      (each) => each.kind === "workspace",
    );
    if (container === undefined) throw new Error("the flow has no workspace container");

    expect(lineOf(orchestratorSkill(container, scope).content, "l")).toMatch(
      /^\d+\. NODE l \([^)]*\): repeat the steps inside it \(NODE la\) until tests pass, at most 3 rounds; at the cap, ask in the chat what to do\. Then go on to NODE o\.$/,
    );
  });

  it("leaves the workspace container's run skill to the hub, with no report and the user as its reader", () => {
    const input = workspaceFlow(
      [trigger("t"), labelled(agent("a1"), "Code"), hardGate("g"), output("o")],
      [thenWire("t", "a1"), thenWire("a1", "g"), thenWire("g", "o")],
    );
    const container = lower(input, { name: scope.build }).manifest.containers.find(
      (each) => each.kind === "workspace",
    );
    if (container === undefined) throw new Error("the flow has no workspace container");
    const { content } = orchestratorSkill(container, scope);

    expect(content).not.toContain("## Report to the workspace session");
    expect(lineOf(content, "g")).toContain(
      "end your reply with the line `STOPPED NODE g` and end your turn.",
    );
    expect(lineOf(content, "g")).not.toContain("workspace session");
    expect(lineOf(content, "o")).toContain("handed back to the user");
    expect(content).not.toContain("finished`");
  });
});

describe("run-time variable values", () => {
  const ws = scope.workspace;
  const declared: Variable[] = [
    { name: "ticket", type: "text", options: [], mode: "mandatory" },
    { name: "env", type: "text", options: [], mode: "optional", default: "dev" },
    { name: "approved", type: "true/false", options: [], mode: "mandatory" },
  ];
  const approvedRow = { variable: "approved", trueIf: "it is fine", falseIf: "it is not" };

  const workspaceContainer = () => {
    const input = workspaceFlow(
      [
        trigger("t"),
        labelled(
          agent("c", {
            settings: { instructions: "Review {{env}}.", produces: [approvedRow] },
          }),
          "Check",
        ),
        branch("b", "approved"),
        labelled(agent("y", { settings: { instructions: "Ship {{ticket}}." } }), "Ship"),
        labelled(agent("p", { settings: { instructions: "Tidy up." } }), "Tidy"),
        output("o"),
      ],
      [
        thenWire("t", "c"),
        thenWire("c", "b"),
        wire("b", "true", "y", "in"),
        wire("b", "false", "p", "in"),
        thenWire("y", "o"),
        thenWire("p", "o"),
      ],
      { ...flowSettings, variables: declared },
    );
    const container = lower(input, { name: scope.build }).manifest.containers.find(
      (each) => each.kind === "workspace",
    );
    if (container === undefined) throw new Error("the flow has no workspace container");
    return container;
  };
  const content = () => orchestratorSkill(workspaceContainer(), scope, declared).content;
  const headerLines = () =>
    content()
      .split("\n")
      .filter((line) => !/^\d+\. /.test(line));

  it("reads, before the first step, what is still missing from the start block open prints", () => {
    const line = headerLines().find((each) => each.includes("`open`")) ?? "";

    expect(line).toContain("start block");
  });

  it("asks the user for each missing Mandatory value of the start block and records it with the variable line", () => {
    const line =
      headerLines().find((each) => each.includes(runVariableLine(ws, "<name>", "<value>"))) ?? "";

    expect(line).toContain("Mandatory");
    expect(line).toMatch(/\bask\b/i);
    expect(line).not.toMatch(/run choices|name=value/i);
  });

  it("shows the user the Optional defaults and waits for their go-ahead before the first step", () => {
    const line = headerLines().find((each) => each.includes("Optional")) ?? "";

    expect(line).toContain("default");
    expect(line).toContain("go-ahead");
    expect(line).toContain("first step");
  });

  it("asks at the start for each Mandatory variable still unset that no Agent produces, and records it", () => {
    const line = headerLines().find((each) => each.includes("`ticket`")) ?? "";

    expect(line).toMatch(/ask/i);
    expect(line).toContain(runVariablesLine(ws));
    expect(line).toContain(runVariableLine(ws, "<name>", "<value>"));
    expect(line).not.toContain("`approved`");
    expect(line).not.toContain("`env`");
  });

  it("has an Agent step whose instructions use a Mandatory variable ask for it when still unset, and record it, before dispatching", () => {
    const line = lineOf(content(), "y");

    expect(line).toContain("`ticket`");
    expect(line).toContain(runVariablesLine(ws));
    expect(line).toMatch(/ask/i);
    expect(line).toContain(runVariableLine(ws, "ticket", "<value>"));
    expect(line.indexOf(runVariablesLine(ws))).toBeLessThan(line.indexOf("dispatch"));
  });

  it("dispatches an Agent whose instructions use variables with the fill line of agentPrompt", () => {
    const node = workspaceContainer().nodes.find((each) => each.id === "y");
    if (node === undefined) throw new Error("the container has no node y");

    expect(lineOf(content(), "y")).toContain(
      JSON.stringify(agentPrompt(agentTurnNode(node, declared, runVariablesLine(ws)))),
    );
  });

  it("asks for nothing at an Agent step whose instructions use only an Optional variable", () => {
    expect(lineOf(content(), "c")).not.toMatch(/\bask\b/i);
  });

  it("leaves an Agent step that uses no variable without the variables line", () => {
    expect(lineOf(content(), "p")).not.toContain(runVariablesLine(ws));
  });

  it("has a Branch on a Mandatory variable read it from the variables line", () => {
    const line = lineOf(content(), "b");

    expect(line).toContain("`approved`");
    expect(line).toContain(runVariablesLine(ws));
    expect(line).toMatch(/if true, go to NODE y; if false, go to NODE p\./);
  });
});
