import { feedOf, foldHookEvent, previewOf, type ActivityEntry } from "../../core/run/activity.js";
import type { AgentCall } from "../../core/run/agent-calls.js";
import type { BuildStepEvent } from "../../ports/build-agents.js";
import type { BuildProgressStore } from "../../ports/build-progress-store.js";
import type { EnginePush } from "./protocol.js";

type BuildActivityOptions = {
  pendingId: string;
  now: () => number;
  activity: Pick<
    BuildProgressStore,
    "appendBuildActivity" | "buildActivity" | "appendBuildStepText"
  >;
  publish: (push: EnginePush) => void;
};

type BuildActivity = {
  (call: AgentCall, report?: string): void;
  step(event: BuildStepEvent): void;
};

type SubagentEntry = Extract<ActivityEntry, { kind: "subagent" }>;

const latestById = (entries: readonly ActivityEntry[]): ActivityEntry[] => [
  ...new Map(entries.map((entry) => [entry.id, entry])).values(),
];

export function createBuildActivity({
  pendingId,
  now,
  activity,
  publish,
}: BuildActivityOptions): BuildActivity {
  let feed = feedOf(latestById(activity.buildActivity(pendingId)));
  const running = new Map<string, number>();
  const held = new Map<string, BuildStepEvent[]>();

  const save = (entries: readonly ActivityEntry[]) => {
    for (const entry of entries) {
      activity.appendBuildActivity(pendingId, entry);
      publish({ push: "build-activity", pendingId, entry });
    }
  };
  const put = (entry: ActivityEntry) => {
    const known = feed.entries.some((existing) => existing.id === entry.id);
    feed = {
      nextId: Math.max(feed.nextId, entry.id + 1),
      entries: known
        ? feed.entries.map((existing) => (existing.id === entry.id ? entry : existing))
        : [...feed.entries, entry],
    };
    save([entry]);
  };
  const fold = (event: BuildStepEvent) => {
    const folded = foldHookEvent(feed, [], event);
    feed = folded.feed;
    save(folded.changed);
    for (const { entryId, field, text } of folded.cut) {
      activity.appendBuildStepText(pendingId, entryId, field, text);
    }
  };
  const pieces = (matches: (entry: SubagentEntry) => boolean) =>
    feed.entries.filter(
      (entry): entry is SubagentEntry => entry.kind === "subagent" && matches(entry),
    );

  const record = (call: AgentCall, report?: string): void => {
    const { piece } = call;
    if (piece === undefined) return;
    const key = call.toolUseId ?? piece;
    const started = call.status === undefined;
    const id = (started ? undefined : running.get(key)) ?? feed.nextId;
    if (started) running.set(key, id);
    else running.delete(key);
    const agentId = call.agentId ?? pieces((entry) => entry.id === id)[0]?.agentId;
    put({
      id,
      nodeId: piece,
      at: now(),
      summary: piece,
      kind: "subagent",
      agentType: call.agentType ?? "general-purpose",
      state: started ? "running" : "finished",
      ...(call.toolUseId === undefined ? {} : { toolUseId: call.toolUseId }),
      ...(agentId === undefined ? {} : { agentId }),
      ...(report === undefined ? {} : { report: previewOf(report) }),
    });
    if (report !== undefined && previewOf(report) !== report) {
      activity.appendBuildStepText(pendingId, id, "report", report);
    }
    if (started || agentId === undefined) return;
    const waiting = held.get(agentId) ?? [];
    held.delete(agentId);
    for (const event of waiting) fold(event);
  };

  const step = (event: BuildStepEvent): void => {
    const agentId = event.payload["agent_id"];
    if (typeof agentId !== "string") return;
    if (pieces((entry) => entry.agentId === agentId).length > 0) return fold(event);
    const waiting = held.get(agentId);
    if (waiting !== undefined) {
      waiting.push(event);
      return;
    }
    const agentType = event.payload["agent_type"];
    const candidates = pieces(
      (entry) =>
        entry.state === "running" && entry.agentId === undefined && entry.agentType === agentType,
    );
    const [only, ...others] = candidates;
    if (only === undefined) return;
    if (others.length > 0) {
      held.set(agentId, [event]);
      return;
    }
    put({ ...only, agentId });
    fold(event);
  };

  return Object.assign(record, { step });
}
