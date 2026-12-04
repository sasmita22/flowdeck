import { describe, expect, it } from "vitest";
import { entryText } from "../../../../src/app/renderer/inspector/store.js";
import type { ActivityEntry } from "../../../../src/core/run/activity.js";
import { subagent, tool } from "../../../fixtures/activity-entries.js";

describe("entryText", () => {
  const base = { id: 1, nodeId: "p1", at: 1 };

  it.each<[ActivityEntry, string]>([
    [tool(1), "Bash ls"],
    [subagent(1, "running"), "general-purpose Run a1 running"],
    [{ ...base, kind: "turn", summary: "Wrote it." }, "Turn ended: Wrote it."],
    [
      { ...base, kind: "failure", summary: "Script exited with code 3" },
      "Failed: Script exited with code 3",
    ],
    [
      { ...base, kind: "context", summary: "Context compacted at 162k tokens" },
      "Context compacted at 162k tokens",
    ],
    [
      { ...base, kind: "pr", url: "https://x/pull/1", summary: "https://x/pull/1" },
      "Opened https://x/pull/1",
    ],
    [
      {
        ...base,
        kind: "kept",
        summary: "Kept the branch flowdeck/abcd1234: it holds this run's commits.",
      },
      "Kept the branch flowdeck/abcd1234: it holds this run's commits.",
    ],
  ])("says %j as %j", (entry, text) => {
    expect(entryText(entry)).toBe(text);
  });

  const traced: Extract<ActivityEntry, { kind: "tool" }> = {
    ...base,
    kind: "tool",
    tool: "Bash",
    summary: "ls",
    input: '{"command":"ls"}',
  };

  it.each<[ActivityEntry, string]>([
    [{ ...traced, output: "a.ts", result: "ok", durationMs: 1234 }, "Bash ls · ok · 1.2s"],
    [
      { ...traced, output: "no such file", result: "error", durationMs: 1234 },
      "Bash ls · error · 1.2s",
    ],
    [traced, "Bash ls · running"],
  ])("says a traced step %j as %j", (entry, text) => {
    expect(entryText(entry)).toBe(text);
  });

  it("says a step with no result has none once its run or stage has ended, and keeps a result", () => {
    expect(entryText(traced, { ended: true })).toBe("Bash ls · no result");
    expect(entryText({ ...traced, result: "ok", durationMs: 1234 }, { ended: true })).toBe(
      "Bash ls · ok · 1.2s",
    );
    expect(entryText(tool(1), { ended: true })).toBe("Bash ls");
  });
});
