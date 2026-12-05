import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  activityEntrySchema,
  feedOf,
  foldHookEvent,
  isCut,
  previewOf,
  type ActivityEntry,
  type ActivityFeed,
  type ActivityHookEvent,
} from "../../../src/core/run/activity.js";
import { subagent as storedSubagent, tool as storedTool } from "../../fixtures/activity-entries.js";

const emptyFeed: ActivityFeed = { nextId: 1, entries: [] };

type HookInput = ActivityHookEvent;

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(new URL(`../../fixtures/hooks/${name}.json`, import.meta.url), "utf8"),
  ) as Record<string, unknown>;

const preToolUse = fixture("pre-tool-use");
const subagentStop = fixture("subagent-stop");

const stamp = 350;

const running = (
  id: number,
  nodeId: string,
  agentType = "h:review",
  toolUseId?: string,
): ActivityEntry => ({
  id,
  nodeId,
  at: 100,
  kind: "subagent",
  agentType,
  summary: nodeId,
  state: "running",
  ...(toolUseId === undefined ? {} : { toolUseId }),
});

const withCall = feedOf([running(1, "p2")]);

const pre = (fields: Record<string, unknown> = {}): HookInput => ({
  kind: "PreToolUse",
  payload: { ...preToolUse, flowdeck_hook_at: stamp, ...fields },
});

const step = (fields: Record<string, unknown> = {}): HookInput =>
  pre({ agent_id: "agent-1", agent_type: "h:review", ...fields });

const stopOf = (agentType: string, agentId = "agent-fixture-1"): HookInput => ({
  kind: "SubagentStop",
  payload: {
    ...subagentStop,
    flowdeck_hook_at: stamp,
    agent_type: agentType,
    agent_id: agentId,
  },
});

const agentDone = (
  toolUseId: string,
  agentId: string,
  prompt = "Go",
  at: number = stamp,
): HookInput => ({
  kind: "PostToolUse",
  payload: {
    flowdeck_hook_at: at,
    tool_name: "Agent",
    tool_input: { subagent_type: "h:review", prompt },
    tool_use_id: toolUseId,
    tool_response: { status: "completed", agentId, agentType: "h:review", content: [] },
  },
});

const fold = (inputs: readonly HookInput[], start: ActivityFeed = emptyFeed) =>
  inputs.reduce<{ feed: ActivityFeed; changes: (readonly ActivityEntry[])[] }>(
    ({ feed, changes }, input) => {
      const result = foldHookEvent(feed, input);
      return { feed: result.feed, changes: [...changes, result.changed] };
    },
    { feed: start, changes: [] },
  );

const summaryOf = (toolInput: Record<string, unknown>) => {
  const { changed } = foldHookEvent(withCall, step({ tool_input: toolInput }));
  return changed[0]?.summary;
};

describe("foldHookEvent", () => {
  it("adds a tool call made inside a subagent to the running Agent call's node, with its agent id", () => {
    const { feed, changed } = foldHookEvent(withCall, step({ tool_use_id: "toolu_sub" }));

    expect(changed).toEqual([
      {
        id: 2,
        nodeId: "p2",
        at: stamp,
        kind: "tool",
        tool: "Bash",
        summary: "ls",
        input: '{"command":"ls","description":"List files"}',
        agentId: "agent-1",
        toolUseId: "toolu_sub",
      },
    ]);
    expect(feed.nextId).toBe(3);
    expect(feed.entries).toEqual([...withCall.entries, ...changed]);
  });

  it.each([
    ["from the main session", pre()],
    ["with a stamp that is not a number", step({ flowdeck_hook_at: "350" })],
    ["with no stamp", step({ flowdeck_hook_at: undefined })],
  ])("adds nothing and keeps the next id for a PreToolUse %s", (_, input) => {
    const result = foldHookEvent(withCall, input);

    expect(result.changed).toEqual([]);
    expect(result.feed.nextId).toBe(withCall.nextId);
    expect(result.feed.entries).toEqual(withCall.entries);
  });

  it("adds nothing for a main-session Agent call", () => {
    expect(
      foldHookEvent(
        emptyFeed,
        pre({ tool_name: "Agent", tool_input: { description: "Look", prompt: "Go" } }),
      ).changed,
    ).toEqual([]);
  });

  it("finishes each running subagent at its own finished Agent call, by call id", () => {
    const { changes, feed } = fold(
      [
        agentDone("toolu_2", "agent-2"),
        agentDone("toolu_1", "agent-1"),
        agentDone("toolu_1", "agent-1"),
      ],
      feedOf([
        { ...running(1, "p2", "general-purpose", "toolu_1"), summary: "First" },
        { ...running(2, "p2", "general-purpose", "toolu_2"), summary: "Second" },
      ]),
    );

    expect(changes[0]).toMatchObject([
      {
        id: 2,
        state: "finished",
        summary: "Second",
        agentId: "agent-2",
      },
    ]);
    expect(changes[1]).toMatchObject([
      {
        id: 1,
        state: "finished",
        summary: "First",
        agentId: "agent-1",
      },
    ]);
    expect(changes[2]).toEqual([]);
    expect(feed.entries).toHaveLength(2);
    expect(feed.nextId).toBe(3);
  });

  it("finishes on a SubagentStop only the entry with its agent id, never the first of its type", () => {
    const { changes } = fold(
      [stopOf("general-purpose", "agent-elsewhere")],
      feedOf([running(1, "p2", "general-purpose")]),
    );

    expect(changes[0]).toEqual([]);
  });
});

describe("Activity by node", () => {
  describe("two parallel calls of one piece", () => {
    it("finishes each call by its own call id and agent id", () => {
      const { changes, feed } = fold(
        [agentDone("toolu_b2", "agent-b2", "NODE b2\nGo", 1200)],
        feedOf([
          running(1, "b1", "h:review", "toolu_b1"),
          running(2, "b2", "h:review", "toolu_b2"),
        ]),
      );

      expect(changes[0]).toMatchObject([
        {
          id: 2,
          nodeId: "b2",
          state: "finished",
          agentId: "agent-b2",
        },
      ]);
      expect(feed.entries.find((entry) => entry.id === 1)).toMatchObject({ state: "running" });
    });

    it("moves an entry to the node its finished call's marker names", () => {
      const { changes } = fold(
        [agentDone("toolu_x", "agent-x", "NODE b2\nGo", 1200)],
        feedOf([running(1, "f", "h:review", "toolu_x")]),
      );

      expect(changes[0]).toMatchObject([{ id: 1, nodeId: "b2", agentId: "agent-x" }]);
    });
  });

  it("ignores a SubagentStop with no agent type", () => {
    const { changes } = fold(
      [
        {
          kind: "SubagentStop",
          payload: { flowdeck_hook_at: stamp, agent_id: "a2acfd3c49ca63d33", agent_type: "" },
        },
      ],
      feedOf([running(1, "p2", "general-purpose")]),
    );

    expect(changes[0]).toEqual([]);
  });

  it("ignores a tool event carrying an agent id while no Agent call is in flight", () => {
    expect(foldHookEvent(emptyFeed, pre({ agent_id: "a2acfd3c49ca63d33" }))).toEqual({
      feed: emptyFeed,
      changed: [],
      cut: [],
    });
  });
});

describe("a tool step's input, output, result and duration", () => {
  const postToolUse = fixture("post-tool-use");
  const without = (record: Record<string, unknown>, ...keys: string[]) =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
  const bashOutput = { stdout: "README.md\n", stderr: "", interrupted: false };

  const foldSteps = (inputs: readonly HookInput[]) => fold(inputs, withCall);

  const post = (fields: Record<string, unknown> = {}): HookInput => ({
    kind: "PostToolUse",
    payload: {
      ...postToolUse,
      agent_id: "agent-1",
      agent_type: "h:review",
      tool_name: "Bash",
      tool_input: { command: "ls", description: "List files" },
      tool_use_id: "toolu_01FixturePreToolUse",
      flowdeck_hook_at: stamp + 40,
      ...fields,
    },
  });

  const readMissing = step({
    tool_name: "Read",
    tool_input: { file_path: "/tmp/fd-fixture/missing.txt" },
    tool_use_id: "toolu_01FixturePostToolUseFailure",
  });
  const readFailed: HookInput = {
    kind: "PostToolUseFailure",
    payload: { ...fixture("post-tool-use-failure"), flowdeck_hook_at: stamp + 5 },
  };

  it("keeps a long input as a preview", () => {
    const command = "x".repeat(2_500);
    const { changed } = foldHookEvent(withCall, step({ tool_input: { command } }));

    expect(changed).toMatchObject([{ input: previewOf(JSON.stringify({ command })) }]);
    expect(changed[0]).not.toHaveProperty("result");
    expect(changed[0]).not.toHaveProperty("output");
    expect(changed[0]).not.toHaveProperty("durationMs");
  });

  it("adds a same-id row with the output, an ok result and the reported duration when the call ends", () => {
    const { changes, feed } = foldSteps([step(), post()]);

    expect(changes[1]).toEqual([
      {
        id: 2,
        nodeId: "p2",
        at: stamp,
        kind: "tool",
        tool: "Bash",
        summary: "ls",
        input: '{"command":"ls","description":"List files"}',
        output: JSON.stringify(bashOutput),
        result: "ok",
        durationMs: 42,
        agentId: "agent-1",
        toolUseId: "toolu_01FixturePreToolUse",
      },
    ]);
    expect(feed.entries).toEqual([...withCall.entries, ...(changes[1] ?? [])]);
    expect(feed.nextId).toBe(3);
  });

  it("keeps a text output as it is, cut to a preview", () => {
    const text = "line\n".repeat(600);
    const { changes } = foldSteps([step(), post({ tool_response: text })]);

    expect(changes[1]).toMatchObject([{ id: 2, output: previewOf(text), result: "ok" }]);
  });

  it("times a call with no reported duration from its start to its end stamp", () => {
    const unreported = without(post().payload, "duration_ms");
    const { changes } = foldSteps([step(), { kind: "PostToolUse", payload: unreported }]);

    expect(changes[1]).toMatchObject([{ id: 2, result: "ok", durationMs: 40 }]);
  });

  it("adds a same-id row with an error result and the error text for a failed call", () => {
    const { feed } = foldSteps([readMissing]);

    expect(foldHookEvent(feed, readFailed)).toMatchObject({
      changed: [
        {
          id: 2,
          kind: "tool",
          tool: "Read",
          result: "error",
          output: "File does not exist. Note: your current working directory is /tmp/fd-fixture.",
          durationMs: 4,
        },
      ],
    });
  });

  it("ends a step started before the feed was rebuilt from its stored entries", () => {
    const { feed } = foldSteps([step()]);

    expect(foldHookEvent(feedOf(feed.entries), post()).changed).toMatchObject([
      { id: 2, kind: "tool", tool: "Bash", result: "ok", durationMs: 42 },
    ]);
  });

  it("changes nothing for an end with no running step of that call id", () => {
    const { feed } = foldSteps([step()]);

    expect(foldHookEvent(feed, post({ tool_use_id: "toolu_other" }))).toEqual({
      feed,
      changed: [],
      cut: [],
    });
  });

  it("leaves a step that never ended without output, result or duration", () => {
    const { feed } = foldSteps([step(), readMissing, post()]);
    const unended = feed.entries.find((entry) => entry.kind === "tool" && entry.tool === "Read");

    expect(unended).toBeDefined();
    expect(unended).not.toHaveProperty("output");
    expect(unended).not.toHaveProperty("result");
    expect(unended).not.toHaveProperty("durationMs");
  });

  describe("the full text of a cut field", () => {
    it("keeps a long output's preview and reports its full text", () => {
      const response = { stdout: "s".repeat(5_000) };
      const full = JSON.stringify(response);
      const { feed } = foldSteps([step()]);

      const ended = foldHookEvent(feed, post({ tool_response: response }));

      expect(ended.changed).toMatchObject([{ id: 2, output: previewOf(full) }]);
      expect(ended.changed[0]).toMatchObject({
        output: expect.stringMatching(/\n… cut, \d+ more characters$/) as unknown,
      });
      expect(ended.cut).toEqual([{ entryId: 2, field: "output", text: full }]);
    });

    it("reports a long input's full text", () => {
      const full = JSON.stringify({ command: "x".repeat(3_000) });

      const { cut } = foldHookEvent(withCall, step({ tool_input: { command: "x".repeat(3_000) } }));

      expect(cut).toEqual([{ entryId: 2, field: "input", text: full }]);
    });

    it("reports a failed call's long error as its output", () => {
      const error = "e".repeat(2_500);
      const { feed } = foldSteps([readMissing]);

      const { cut } = foldHookEvent(feed, {
        kind: "PostToolUseFailure",
        payload: { ...readFailed.payload, error },
      });

      expect(cut).toEqual([{ entryId: 2, field: "output", text: error }]);
    });

    it("reports nothing when no field was cut", () => {
      const { feed } = foldSteps([step()]);

      expect(foldHookEvent(withCall, step()).cut).toEqual([]);
      expect(foldHookEvent(feed, post()).cut).toEqual([]);
    });

    it("keeps text with lone surrogates as given", () => {
      const output = `${"a".repeat(1_999)}\uD800${"b".repeat(600)}\uDC00`;
      const { feed } = foldSteps([step()]);

      const { cut } = foldHookEvent(feed, post({ tool_response: output }));

      expect(cut).toEqual([{ entryId: 2, field: "output", text: output }]);
    });
  });
});

describe("a subagent's steps credited to its stage", () => {
  const postToolUseAgent = fixture("post-tool-use-agent");

  const lane = (id: number, nodeId: string, agentType = "h:review") =>
    running(id, nodeId, agentType, `toolu_${nodeId}`);
  const laneDone = (nodeId: string, agentId: string, content: unknown[] = []): HookInput => ({
    kind: "PostToolUse",
    payload: {
      ...postToolUseAgent,
      flowdeck_hook_at: 1200,
      tool_input: {
        subagent_type: "h:review",
        description: `Run ${nodeId}`,
        prompt: `NODE ${nodeId}\nGo`,
      },
      tool_use_id: `toolu_${nodeId}`,
      tool_response: { status: "completed", agentId, agentType: "h:review", content },
    },
  });
  const stepOf = (agentId: string, toolUseId: string, at: number): HookInput => ({
    kind: "PreToolUse",
    payload: { ...preToolUse, flowdeck_hook_at: at, agent_id: agentId, tool_use_id: toolUseId },
  });
  const typedStep = (agentId: string, agentType: string, toolUseId: string, at: number) => {
    const untyped = stepOf(agentId, toolUseId, at);
    return { ...untyped, payload: { ...untyped.payload, agent_type: agentType } };
  };
  const laneStop = (agentId: string, agentType: string): HookInput => ({
    kind: "SubagentStop",
    payload: { ...subagentStop, flowdeck_hook_at: 1200, agent_id: agentId, agent_type: agentType },
  });
  const foldLanes = (lanes: readonly ActivityEntry[], inputs: readonly HookInput[]) =>
    fold(inputs, feedOf(lanes));
  const entry = (feed: ActivityFeed, id: number) => feed.entries.find((known) => known.id === id);

  describe("link", () => {
    it("keeps the finished call's agent id and its report on the subagent entry", () => {
      const { changes } = foldLanes(
        [lane(1, "l1")],
        [
          laneDone("l1", "agent-x", [
            { type: "text", text: "Found two files." },
            { type: "text", text: "Both read." },
          ]),
        ],
      );

      expect(changes[0]).toMatchObject([
        { id: 1, kind: "subagent", agentId: "agent-x", report: "Found two files.\nBoth read." },
      ]);
    });

    it("keeps a long report as a preview", () => {
      const text = "r".repeat(2_500);
      const { changes } = foldLanes(
        [lane(1, "l1")],
        [laneDone("l1", "agent-x", [{ type: "text", text }])],
      );

      expect(changes[0]).toMatchObject([{ id: 1, report: previewOf(text) }]);
    });

    it("reports a long report's full text", () => {
      const text = "r".repeat(2_500);

      const { cut } = foldHookEvent(
        feedOf([lane(1, "l1")]),
        laneDone("l1", "agent-x", [{ type: "text", text }]),
      );

      expect(cut).toEqual([{ entryId: 1, field: "report", text }]);
    });

    it("credits a later step of a linked agent to its call's node, not to the other running call", () => {
      const { changes } = foldLanes(
        [lane(1, "l1"), lane(2, "l2")],
        [laneDone("l2", "agent-x"), stepOf("agent-x", "toolu_x1", 1300)],
      );

      expect(changes[1]).toMatchObject([{ id: 3, kind: "tool", nodeId: "l2", agentId: "agent-x" }]);
    });
  });

  describe("parallel lanes", () => {
    it("credits each lane's step to the one running call of its agent type, the never-linked lane included", () => {
      const { feed } = foldLanes(
        [lane(1, "l1", "h:a1"), lane(2, "l2", "h:a2")],
        [
          typedStep("agent-x", "h:a1", "toolu_x1", 1150),
          typedStep("agent-y", "h:a2", "toolu_y1", 1160),
          typedStep("agent-x", "h:a1", "toolu_x2", 1170),
          typedStep("agent-y", "h:a2", "toolu_y2", 1180),
          laneDone("l1", "agent-x"),
        ],
      );

      expect(entry(feed, 3)).toMatchObject({ nodeId: "l1", agentId: "agent-x" });
      expect(entry(feed, 4)).toMatchObject({ nodeId: "l2", agentId: "agent-y" });
      expect(entry(feed, 5)).toMatchObject({ nodeId: "l1", agentId: "agent-x" });
      expect(entry(feed, 6)).toMatchObject({ nodeId: "l2", agentId: "agent-y" });
      expect(entry(feed, 2)).not.toHaveProperty("agentId");
    });
  });

  describe('Join "first"', () => {
    it("links an agent with no finished call at SubagentStop to the one running call of its type", () => {
      const { changes, feed } = foldLanes(
        [lane(1, "l1", "h:a1"), lane(2, "l2", "h:a2")],
        [typedStep("agent-x", "h:a2", "toolu_x1", 1150), laneStop("agent-x", "h:a2")],
      );

      expect(changes[0]).toMatchObject([{ id: 3, nodeId: "l2", agentId: "agent-x" }]);
      expect(changes[1]).toEqual([
        expect.objectContaining({ id: 2, kind: "subagent", nodeId: "l2", agentId: "agent-x" }),
      ]);
      expect(entry(feed, 1)).not.toHaveProperty("agentId");
    });

    describe("after the other lane finished", () => {
      const afterJoin = (late: HookInput) =>
        fold(
          [laneDone("l1", "agent-x"), late],
          feedOf([lane(1, "l1", "h:a1"), lane(2, "l2", "h:a2")]),
        ).feed;

      it("drops a step from an unknown agent rather than crediting the cut-off lane", () => {
        const feed = afterJoin(stepOf("agent-bg", "toolu_bg", 1300));

        expect(feed.entries.filter((known) => known.kind === "tool")).toEqual([]);
      });

      it("still credits a late step of the cut-off lane's agent type to that lane", () => {
        const feed = afterJoin(typedStep("agent-y", "h:a2", "toolu_y9", 1300));

        expect(entry(feed, 3)).toMatchObject({ kind: "tool", nodeId: "l2", agentId: "agent-y" });
      });
    });
  });

  describe("nested agents", () => {
    const nestedCall: HookInput = {
      kind: "PreToolUse",
      payload: {
        ...preToolUse,
        flowdeck_hook_at: 1150,
        agent_id: "agent-x",
        agent_type: "h:review",
        tool_name: "Agent",
        tool_input: { subagent_type: "h:dig", description: "Dig", prompt: "Go" },
        tool_use_id: "toolu_nested",
      },
    };
    const nestedDone: HookInput = {
      kind: "PostToolUse",
      payload: {
        ...postToolUseAgent,
        flowdeck_hook_at: 1170,
        agent_id: "agent-x",
        tool_input: { subagent_type: "h:dig", description: "Dig", prompt: "Go" },
        tool_use_id: "toolu_nested",
        tool_response: { status: "completed", agentId: "agent-z", agentType: "h:dig", content: [] },
      },
    };
    const lanes = [lane(1, "l1", "h:a1"), running(2, "f", "h:review", "toolu_l2")];
    const nested = [nestedCall, nestedDone, stepOf("agent-z", "toolu_z1", 1180)];

    it("keeps an Agent step made inside a subagent as a step that names the nested agent", () => {
      const { changes } = foldLanes(lanes, nested);

      expect(changes[0]).toMatchObject([
        { id: 3, kind: "tool", tool: "Agent", nodeId: "f", agentId: "agent-x" },
      ]);
      expect(changes[1]).toMatchObject([
        { id: 3, kind: "tool", tool: "Agent", agentId: "agent-x", childAgentId: "agent-z" },
      ]);
      expect(changes[2]).toMatchObject([{ id: 4, kind: "tool", nodeId: "f", agentId: "agent-z" }]);
    });

    it("names the nested agent on its step when the feed was rebuilt while it ran", () => {
      const { feed } = foldLanes(lanes, [nestedCall]);

      expect(foldHookEvent(feedOf(feed.entries), nestedDone).changed).toMatchObject([
        { id: 3, kind: "tool", tool: "Agent", childAgentId: "agent-z" },
      ]);
    });

    it("moves the nested agent's steps along when the subagent that started it is re-credited", () => {
      const { changes } = foldLanes(lanes, [...nested, laneDone("l2", "agent-x")]);

      expect(changes[3]).toHaveLength(3);
      expect(changes[3]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 2, kind: "subagent", nodeId: "l2" }),
          expect.objectContaining({ id: 3, kind: "tool", nodeId: "l2", childAgentId: "agent-z" }),
          expect.objectContaining({ id: 4, kind: "tool", nodeId: "l2", agentId: "agent-z" }),
        ]),
      );
    });

    it("credits a nested agent's step to the node of the step that started it", () => {
      const { changes } = foldLanes(lanes, [
        ...nested,
        laneDone("l2", "agent-x"),
        stepOf("agent-z", "toolu_z2", 1210),
      ]);

      expect(changes[4]).toMatchObject([{ id: 5, kind: "tool", nodeId: "l2", agentId: "agent-z" }]);
    });

    it("keeps a nested agent stopped before its step ends off the call, and the call's agent's later steps on it", () => {
      const sameTypeNested: HookInput = {
        ...nestedCall,
        payload: {
          ...nestedCall.payload,
          tool_input: { subagent_type: "h:review", description: "Dig", prompt: "Go" },
        },
      };
      const { changes, feed } = foldLanes(
        [lane(1, "l1")],
        [
          typedStep("agent-x", "h:review", "toolu_x1", 1110),
          sameTypeNested,
          typedStep("agent-n", "h:review", "toolu_n1", 1160),
          laneStop("agent-n", "h:review"),
          typedStep("agent-x", "h:review", "toolu_x2", 1180),
        ],
      );

      expect(changes[3]).toEqual([]);
      expect(changes[4]).toMatchObject([{ id: 5, kind: "tool", nodeId: "l1", agentId: "agent-x" }]);
      expect(entry(feed, 1)).not.toHaveProperty("agentId");
    });
  });
});

describe("entry summary", () => {
  it("prefers file_path over command", () => {
    expect(summaryOf({ file_path: "/repo/a.ts", command: "cat a.ts" })).toBe("/repo/a.ts");
  });

  it("uses pattern when it is the only known field", () => {
    expect(summaryOf({ pattern: "src/**" })).toBe("src/**");
  });

  it("is empty when no known field is present", () => {
    expect(summaryOf({ url: "https://example.com" })).toBe("");
  });

  it("cuts a long value to 80 characters ending in an ellipsis", () => {
    const summary = summaryOf({ command: "x".repeat(200) });

    expect(summary).toHaveLength(80);
    expect(summary).toBe(`${"x".repeat(79)}…`);
  });

  it("keeps a value of exactly 80 characters whole", () => {
    expect(summaryOf({ command: "y".repeat(80) })).toBe("y".repeat(80));
  });
});

describe("the activity entry schema", () => {
  const tool: ActivityEntry = {
    id: 1,
    nodeId: "p2",
    at: 350,
    kind: "tool",
    tool: "Bash",
    summary: "ls",
  };
  const subagent: ActivityEntry = {
    id: 2,
    nodeId: "p2",
    at: 360,
    kind: "subagent",
    agentType: "general-purpose",
    summary: "Look",
    state: "running",
  };

  it("round-trips a tool entry and a subagent entry", () => {
    expect(activityEntrySchema.parse(tool)).toEqual(tool);
    expect(activityEntrySchema.parse(subagent)).toEqual(subagent);
  });

  it("rejects an entry of an unknown kind", () => {
    expect(activityEntrySchema.safeParse({ ...tool, kind: "file" }).success).toBe(false);
  });

  it("still parses entries stored before steps carried input and output", () => {
    const stored = [storedTool(1), storedSubagent(2, "running"), storedSubagent(3, "finished")];

    expect(stored.map((entry) => activityEntrySchema.parse(entry))).toEqual(stored);
  });

  it("keeps a tool step's input, output, result, duration, agents and call id", () => {
    const traced = {
      ...tool,
      input: '{"command":"ls"}',
      output: "a.txt",
      result: "error",
      durationMs: 42,
      agentId: "agent-1",
      childAgentId: "agent-2",
      toolUseId: "toolu_1",
    };

    expect(activityEntrySchema.parse(traced)).toEqual(traced);
  });

  it("keeps a subagent's id and report", () => {
    const reported = { ...subagent, agentId: "agent-1", report: "Found two files." };

    expect(activityEntrySchema.parse(reported)).toEqual(reported);
  });

  it("rejects a tool step whose result is neither ok nor error", () => {
    expect(activityEntrySchema.safeParse({ ...tool, result: "partial" }).success).toBe(false);
  });
});

describe("previewOf", () => {
  it("keeps text of up to 2,000 characters unchanged", () => {
    const text = "a".repeat(2_000);

    expect(previewOf(text)).toBe(text);
  });

  it("cuts longer text at 2,000 characters and says how much was cut", () => {
    const text = "a".repeat(2_000) + "b".repeat(537);

    expect(previewOf(text)).toBe(`${"a".repeat(2_000)}\n… cut, 537 more characters`);
  });
});

describe("isCut", () => {
  it("is true for a preview that was cut", () => {
    expect(isCut(previewOf("a".repeat(2_001)))).toBe(true);
  });

  it("is false for text that was not cut", () => {
    expect(isCut("a".repeat(2_000))).toBe(false);
  });

  it("is false for text that only mentions the marker before its end", () => {
    expect(isCut("\n… cut, 5 more characters and then more")).toBe(false);
  });
});

describe("the files a node wrote", () => {
  it.each(["Write", "Edit", "MultiEdit", "NotebookEdit"])(
    "keeps the whole path of a %s call, however long",
    (tool) => {
      const path = `/repo/${"deep/".repeat(30)}file.ts`;
      const { changed } = foldHookEvent(
        withCall,
        step({ tool_name: tool, tool_input: { file_path: path } }),
      );

      expect(changed).toMatchObject([{ kind: "tool", tool, path }]);
      expect(changed[0]?.summary.length).toBeLessThanOrEqual(80);
    },
  );

  it("keeps no path for a tool that only reads", () => {
    const { changed } = foldHookEvent(
      withCall,
      step({ tool_name: "Read", tool_input: { file_path: "/repo/a.ts" } }),
    );

    expect(changed).toHaveLength(1);
    expect(changed[0]).not.toHaveProperty("path");
  });
});

describe("feedOf", () => {
  it("continues numbering after the stored entries", () => {
    const stored: ActivityEntry[] = [
      { id: 4, nodeId: "p1", at: 1, kind: "turn", summary: "a" },
      { id: 2, nodeId: "p1", at: 1, kind: "turn", summary: "b" },
    ];

    expect(feedOf(stored).nextId).toBe(5);
    expect(feedOf([]).nextId).toBe(1);
  });
});
