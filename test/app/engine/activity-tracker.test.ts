import { beforeEach, describe, expect, it } from "vitest";
import { createBuildActivity } from "../../../src/app/engine/activity-tracker.js";
import type { EnginePush } from "../../../src/app/engine/protocol.js";
import { previewOf, type ActivityEntry } from "../../../src/core/run/activity.js";
import type { BuildStepEvent } from "../../../src/ports/build-agents.js";
import { FakeBuildProgressStore } from "../../fakes/fake-build-progress-store.js";

describe("createBuildActivity", () => {
  it("records and pushes nothing for an Agent call that names no piece", () => {
    const store = new FakeBuildProgressStore();
    const pushes: EnginePush[] = [];
    const record = createBuildActivity({
      pendingId: "pending-1",
      now: () => 10,
      activity: store,
      publish: (push) => pushes.push(push),
    });

    record({ toolUseId: "toolu-1", agentType: "general-purpose" });
    record({ background: true, agentId: "a2acfd3c49ca63d33" });

    expect(store.buildActivity("pending-1")).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it("goes on from the activity the build-progress store already holds, numbering after it", () => {
    const backing = new Map();
    const before = new FakeBuildProgressStore({ backing });
    const start = before.startPendingBuild({
      flowId: "flow-1",
      version: 1,
      name: "nightly",
      origin: {},
      startedAt: 1,
    });
    if (start.kind !== "started") throw new Error("not started");
    createBuildActivity({
      pendingId: start.pendingId,
      now: () => 10,
      activity: before,
      publish: () => undefined,
    })({ piece: "s1", toolUseId: "t1", agentType: "A1" });
    const after = new FakeBuildProgressStore({ backing });

    createBuildActivity({
      pendingId: start.pendingId,
      now: () => 20,
      activity: after,
      publish: () => undefined,
    })({ piece: "s2", toolUseId: "t2", agentType: "A2" });

    expect(after.buildActivity(start.pendingId).map((entry) => [entry.id, entry.nodeId])).toEqual([
      [1, "s1"],
      [2, "s2"],
    ]);
  });

  describe("a build agent's own steps", () => {
    const pendingId = "pending-1";
    let store: FakeBuildProgressStore;
    let pushes: EnginePush[];
    let record: ReturnType<typeof createBuildActivity>;
    const step = (event: BuildStepEvent) => record.step(event);

    beforeEach(() => {
      store = new FakeBuildProgressStore();
      pushes = [];
      record = createBuildActivity({
        pendingId,
        now: () => 10,
        activity: store,
        publish: (push) => pushes.push(push),
      });
    });

    const latest = (): ActivityEntry[] => [
      ...new Map(store.buildActivity(pendingId).map((entry) => [entry.id, entry])).values(),
    ];
    const toolSteps = () =>
      latest().filter(
        (entry): entry is Extract<ActivityEntry, { kind: "tool" }> => entry.kind === "tool",
      );
    const start = (piece: string, toolUseId: string, agentType: string) =>
      record({ piece, toolUseId, agentType });
    const finish = (piece: string, toolUseId: string, agentType: string, agentId: string) =>
      record({ piece, toolUseId, agentType, agentId, status: "completed" });
    const inner = (agentId: string, agentType: string, toolUseId: string, at: number) => ({
      agent_id: agentId,
      agent_type: agentType,
      tool_name: "Read",
      tool_use_id: toolUseId,
      tool_input: { file_path: `/work/${toolUseId}.md` },
      flowdeck_hook_at: at,
    });
    const read = (agentId: string, agentType: string, toolUseId: string, at = 20) =>
      step({ kind: "PreToolUse", payload: inner(agentId, agentType, toolUseId, at) });
    const readDone = (agentId: string, agentType: string, toolUseId: string, at = 23) =>
      step({
        kind: "PostToolUse",
        payload: {
          ...inner(agentId, agentType, toolUseId, at),
          tool_response: "body",
          duration_ms: 3,
        },
      });

    it("credits a step to the one running piece of its agent type, with input, output and duration", () => {
      start("s1", "t1", "A1");
      start("s2", "t2", "A2");

      read("ag-1", "A1", "r1");
      readDone("ag-1", "A1", "r1");

      expect(toolSteps()).toEqual([
        expect.objectContaining({
          nodeId: "s1",
          tool: "Read",
          at: 20,
          input: previewOf(JSON.stringify({ file_path: "/work/r1.md" })),
          output: "body",
          result: "ok",
          durationMs: 3,
        }),
      ]);
    });

    it("ends a failed step as failed, with its error", () => {
      start("s1", "t1", "A1");

      read("ag-1", "A1", "b1");
      step({
        kind: "PostToolUseFailure",
        payload: { ...inner("ag-1", "A1", "b1", 25), error: "exit 1" },
      });

      expect(toolSteps()).toEqual([
        expect.objectContaining({ nodeId: "s1", result: "error", output: "exit 1" }),
      ]);
    });

    it("records no step whose agent type matches no started piece", () => {
      start("s1", "t1", "A1");

      read("ag-9", "A9", "r9");
      readDone("ag-9", "A9", "r9");

      expect(toolSteps()).toEqual([]);
    });

    it("holds the steps of pieces that share an agent type until each finish names its agent", () => {
      start("s1", "t1", "flowdeck-build:piece-auditor");
      start("s2", "t2", "flowdeck-build:piece-auditor");

      read("ag-1", "flowdeck-build:piece-auditor", "r1");
      readDone("ag-1", "flowdeck-build:piece-auditor", "r1");
      read("ag-2", "flowdeck-build:piece-auditor", "r2", 30);
      expect(toolSteps()).toEqual([]);

      finish("s2", "t2", "flowdeck-build:piece-auditor", "ag-2");
      expect(toolSteps().map((entry) => [entry.toolUseId, entry.nodeId])).toEqual([["r2", "s2"]]);

      finish("s1", "t1", "flowdeck-build:piece-auditor", "ag-1");
      expect(toolSteps().map((entry) => [entry.toolUseId, entry.nodeId, entry.result])).toEqual([
        ["r2", "s2", undefined],
        ["r1", "s1", "ok"],
      ]);
    });

    it("keeps one piece's steps off a later piece of the same agent type", () => {
      start("s1", "t1", "flowdeck-build:piece-auditor");
      read("ag-1", "flowdeck-build:piece-auditor", "r1");
      start("s2", "t2", "flowdeck-build:piece-auditor");
      read("ag-2", "flowdeck-build:piece-auditor", "r2");
      readDone("ag-1", "flowdeck-build:piece-auditor", "r1");
      read("ag-1", "flowdeck-build:piece-auditor", "r3");

      expect(toolSteps().map((entry) => [entry.toolUseId, entry.nodeId])).toEqual([
        ["r1", "s1"],
        ["r2", "s2"],
        ["r3", "s1"],
      ]);
    });

    it("puts the agent's report on its finish entry, as a preview", () => {
      const report = `Wrote s1. ${"r".repeat(3_000)}`;
      start("s1", "t1", "A1");

      record({ piece: "s1", toolUseId: "t1", agentType: "A1", status: "completed" }, report);

      expect(latest()).toEqual([
        expect.objectContaining({
          kind: "subagent",
          nodeId: "s1",
          state: "finished",
          report: previewOf(report),
        }),
      ]);
    });

    it("gives every entry a unique, rising id and sends each new or changed entry to the store and the page", () => {
      start("s1", "t1", "A1");
      read("ag-1", "A1", "r1");
      start("s2", "t2", "A2");
      readDone("ag-1", "A1", "r1");
      finish("s1", "t1", "A1", "ag-1");

      const appended = store.buildActivity(pendingId);
      const ids = [...new Set(appended.map((entry) => entry.id))];
      expect(ids).toEqual([...ids].sort((a, b) => a - b));
      expect(latest().map((entry) => [entry.kind, entry.nodeId])).toEqual([
        ["subagent", "s1"],
        ["tool", "s1"],
        ["subagent", "s2"],
      ]);
      expect(pushes).toEqual(
        appended.map((entry) => ({ push: "build-activity", pendingId, entry })),
      );
    });

    it("keeps the piece as the summary of its start entry", () => {
      start("s1", "t1", "A1");
      read("ag-1", "A1", "r1");

      expect(latest().find((entry) => entry.kind === "subagent")?.summary).toBe("s1");
    });

    it("keeps the full input and output of a cut step", () => {
      const longPath = `/work/${"p".repeat(3_000)}.md`;
      const longOutput = `${"o".repeat(3_000)}END`;
      start("s1", "t1", "A1");
      step({
        kind: "PreToolUse",
        payload: { ...inner("ag-1", "A1", "r1", 20), tool_input: { file_path: longPath } },
      });
      step({
        kind: "PostToolUse",
        payload: {
          ...inner("ag-1", "A1", "r1", 23),
          tool_input: { file_path: longPath },
          tool_response: longOutput,
        },
      });

      const [cutStep] = toolSteps();
      expect(store.buildStepTexts(pendingId, cutStep?.id ?? -1)).toEqual([
        { field: "input", text: JSON.stringify({ file_path: longPath }) },
        { field: "output", text: longOutput },
      ]);
    });

    it("keeps the full report of an agent whose report was cut", () => {
      const report = `Wrote s1. ${"r".repeat(3_000)}`;
      start("s1", "t1", "A1");
      record({ piece: "s1", toolUseId: "t1", agentType: "A1", status: "completed" }, report);

      const [finished] = latest();
      expect(store.buildStepTexts(pendingId, finished?.id ?? -1)).toEqual([
        { field: "report", text: report },
      ]);
    });

    it("keeps no full text for a step and a report that were not cut", () => {
      start("s1", "t1", "A1");
      read("ag-1", "A1", "r1");
      readDone("ag-1", "A1", "r1");
      record({ piece: "s1", toolUseId: "t1", agentType: "A1", status: "completed" }, "short");

      for (const entry of latest()) {
        expect(store.buildStepTexts(pendingId, entry.id)).toEqual([]);
      }
    });
  });
});
