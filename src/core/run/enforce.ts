import type { FlowData } from "../compiler/flow-data.js";
import { containerStartLine } from "../compiler/flowdeck-plugin.js";
import { markerOf } from "./agent-calls.js";
import type { NodeType } from "../flow/schema.js";
import type { Variable, VariableValues } from "../flow/variables.js";
import { registry } from "../nodes/registry.js";
import {
  loopRoundOf,
  resumeCommand,
  type ContainerEnd,
  type EventLine,
  type RunState,
} from "./run-folder.js";
import { reportOf } from "./activity.js";
import { checkedValue, runValues } from "./run-variables.js";
import { gateOnly, handsOnByReport } from "./session-states.js";
import { agentOutcomes } from "./workspace-reader.js";
import { sessionWorktree } from "./workspace.js";

export type WorkspaceCall = {
  tool: string;
  prompt?: string;
  inSubagent: boolean;
  sessionId?: string;
};

export type EnforceContext = {
  ws: string;
  stopped: boolean;
  place?: { cwd: string; branch: string | undefined };
};

export type Decision = {
  kind: "allow" | "deny";
  reason?: string;
  state: RunState | undefined;
};

type Step = FlowData["steps"][number];

const stop = "stop";

const stepOf = (flow: FlowData, id: string | null): Step | undefined =>
  flow.steps.find((step) => step.node === id);

const entriesOf = (flow: FlowData, slug: string): string[] => {
  const steps = flow.steps.filter((step) => step.container === slug);
  const pointedAt = new Set(steps.flatMap((step) => step.next));
  return steps
    .filter((step) => step.parent === null && !pointedAt.has(step.node))
    .map((step) => step.node);
};

const containerEntries = (flow: FlowData, slugs: readonly string[]): string[] =>
  slugs.filter((slug) => slug !== stop).flatMap((slug) => entriesOf(flow, slug));

const containerOf = (flow: FlowData, slug: string) =>
  flow.containers.find((each) => each.slug === slug);

function after(flow: FlowData, step: Step): string[] {
  if (step.next.length > 0) return step.next;
  const parent = stepOf(flow, step.parent);
  if (parent !== undefined) return after(flow, parent);
  if (handsOnByReport(flow, step.container)) return [];
  return containerEntries(flow, containerOf(flow, step.container)?.next ?? []);
}

function entryGate(flow: FlowData, slug: string): string | undefined {
  const seen = new Set<string>();
  const queue = entriesOf(flow, slug);
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    if (seen.has(id)) continue;
    seen.add(id);
    const step = stepOf(flow, id);
    if (step?.type === "gate") return id;
    queue.push(...(step?.next ?? []));
  }
  return undefined;
}

function agentsFrom(flow: FlowData, ids: readonly string[]): string[] {
  const found = new Set<string>();
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const step = stepOf(flow, id);
    if (step === undefined) return;
    const gate = gateOnly(flow, step.container) ? entryGate(flow, step.container) : undefined;
    if (gate !== undefined) found.add(gate);
    else if (step.type === "agent") found.add(id);
    else after(flow, step).forEach(visit);
  };
  ids.forEach(visit);
  return [...found];
}

export const firstSteps = (flow: FlowData): string[] =>
  agentsFrom(flow, containerEntries(flow, flow.start));

export function nextSteps(flow: FlowData, node: string): string[] {
  const step = stepOf(flow, node);
  return step === undefined ? [] : agentsFrom(flow, after(flow, step));
}

const outPorts = (step: Step): number =>
  step.branch === undefined
    ? (registry[step.type as NodeType]?.ports ?? []).filter((port) => port.direction === "out")
        .length
    : Object.keys(step.branch.paths).length + (step.branch.else === undefined ? 0 : 1);

type TakenPath = (step: Step) => string[] | undefined;

type Walk = { taken: TakenPath; decided: (loop: string) => boolean };

function leaves(flow: FlowData, step: Step, walk: Walk): boolean {
  const onward = step.next.filter((id) => stepOf(flow, id)?.parent !== step.node);
  if (onward.length > 0) return onward.every((id) => endsAt(flow, id, walk));
  const parent = stepOf(flow, step.parent);
  if (parent === undefined) return true;
  if (parent.type === "loop" && !walk.decided(parent.node)) return false;
  return leaves(flow, parent, walk);
}

function endsAt(flow: FlowData, id: string, walk: Walk): boolean {
  const step = stepOf(flow, id);
  if (step === undefined || step.type === "agent") return false;
  if (step.type === "output") return true;
  if (step.type === "branch") {
    const path = walk.taken(step);
    if (path !== undefined) {
      return path.length === 0
        ? leaves(flow, { ...step, next: [] }, walk)
        : path.every((to) => endsAt(flow, to, walk));
    }
    const unwired = step.next.length < outPorts(step);
    return (
      (unwired && leaves(flow, { ...step, next: [] }, walk)) ||
      step.next.some((to) => endsAt(flow, to, walk))
    );
  }
  const body = step.next.filter((to) => stepOf(flow, to)?.parent === step.node);
  return body.length > 0 ? body.every((to) => endsAt(flow, to, walk)) : leaves(flow, step, walk);
}

const fencedJson = /```json[^\n]*\n([\s\S]*?)```/g;

export function answerOf(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const block = [...(reportOf(payload) ?? "").matchAll(fencedJson)].at(-1)?.[1];
  if (block === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(block);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const branchFlag = (name: string): Variable => ({
  name,
  type: "true/false",
  options: [],
  mode: "mandatory",
});

const takenPath =
  (values: Readonly<Record<string, string | boolean>>): TakenPath =>
  ({ branch }) => {
    if (branch === undefined) return undefined;
    const value = values[branch.variable];
    if (branch.else === undefined) {
      const checked = checkedValue(branchFlag(branch.variable), value);
      return checked.ok ? branch.paths[String(checked.value)] : undefined;
    }
    if (typeof value !== "string") return undefined;
    return Object.hasOwn(branch.paths, value) ? branch.paths[value] : branch.else;
  };

const loopDecided = (flow: FlowData, events: readonly EventLine[]) => {
  const rounds = events.flatMap((line) => loopRoundOf(line) ?? []);
  return (loop: string): boolean => {
    const decisions = rounds.filter(({ node }) => node === loop).map(({ decision }) => decision);
    if (decisions.at(-1) === "done") return true;
    const continues = decisions.length - decisions.lastIndexOf("done") - 1;
    const cap = flow.loops.find(({ node }) => node === loop)?.cap;
    return cap !== undefined && continues >= cap;
  };
};

function walksToStop(
  flow: FlowData,
  slug: string,
  events: readonly EventLine[],
  file: VariableValues,
  decided: Walk["decided"],
): boolean {
  const own = new Set(
    flow.steps.filter((step) => step.container === slug).map((step) => step.node),
  );
  const outcomes = agentOutcomes(events);
  const walk = { taken: takenPath(runValues(flow.variables ?? [], file)), decided };
  if (gateOnly(flow, slug)) return entriesOf(flow, slug).every((id) => endsAt(flow, id, walk));
  const last = outcomes.filter(({ node }) => own.has(node)).at(-1);
  const step = stepOf(flow, last?.node ?? null);
  return last?.event === "PostToolUse" && step !== undefined && leaves(flow, step, walk);
}

export const reachedStop = (
  flow: FlowData,
  slug: string,
  events: readonly EventLine[],
  file: VariableValues,
): boolean => walksToStop(flow, slug, events, file, loopDecided(flow, events));

export function openLoop(
  flow: FlowData,
  slug: string,
  events: readonly EventLine[],
  file: VariableValues,
): string | undefined {
  const decided = loopDecided(flow, events);
  let open: string | undefined;
  const noting = (loop: string): boolean => {
    const done = decided(loop);
    if (!done) open ??= loop;
    return done;
  };
  return walksToStop(flow, slug, events, file, noting) ? undefined : open;
}

const allow = (state: RunState | undefined): Decision => ({ kind: "allow", state });

const deny = (state: RunState, reason: string): Decision => ({ kind: "deny", reason, state });

const labelled = (flow: FlowData, ids: readonly string[]): string =>
  ids.length === 0
    ? "none"
    : ids.map((id) => `${id} (${stepOf(flow, id)?.label ?? id})`).join(", ");

function misplaced(
  flow: FlowData,
  state: RunState,
  step: Step,
  context: EnforceContext,
): string | undefined {
  const container = flow.containers.find((each) => each.slug === step.container);
  if (container?.worktree == null || context.place === undefined) return undefined;
  const worktree = sessionWorktree(context.ws, container.worktree);
  const branch = state.branches[container.slug];
  const { cwd, branch: found } = context.place;
  const inWorktree = cwd === worktree || cwd.startsWith(`${worktree}/`);
  if (inWorktree && (branch === undefined || found === branch)) return undefined;
  return `Step ${step.node} runs in ${worktree} on branch ${branch ?? "(unknown)"}, but this session is in ${cwd} on branch ${found ?? "(none)"}; cd into the worktree and check out the branch first`;
}

function wrongSession(
  flow: FlowData,
  state: RunState,
  step: Step,
  call: WorkspaceCall,
  ws: string,
): string | undefined {
  const container = flow.containers.find((each) => each.slug === step.container);
  const from = call.sessionId ?? "(none)";
  if (container?.worktree == null) {
    if (state.sessionId === null) {
      return `No hub session is recorded for run ${state.ticket}, so workspace step ${step.node} cannot run yet; dispatch it from the hub's Claude session`;
    }
    if (call.sessionId === state.sessionId) return undefined;
    return `Step ${step.node} runs only in the run's hub session ${state.sessionId}, but this session is ${from}; resume that session with \`${resumeCommand(ws, state.sessionId)}\`, or stop the run with /flowdeck:stop and resume it from /flowdeck:status`;
  }
  return containerSessionRefusal(ws, state, container.slug, call.sessionId, `Step ${step.node}`);
}

export function containerSessionRefusal(
  ws: string,
  state: RunState,
  slug: string,
  sessionId: string | undefined,
  subject: string,
): string | undefined {
  const recorded = state.sessions?.[slug];
  if (recorded === undefined) {
    return `${subject} runs in container ${slug}'s own session, which has not been started; start it with ${containerStartLine(ws, slug)}`;
  }
  if (sessionId === recorded.sessionId) return undefined;
  return `${subject} runs in container ${slug}'s session ${recorded.name} (${recorded.sessionId}), but this session is ${sessionId ?? "(none)"}; leave it to that session`;
}

const parked = (state: RunState, slug: string): RunState =>
  state.parked?.includes(slug) === true
    ? state
    : { ...state, parked: [...(state.parked ?? []), slug] };

export function decide(
  flow: FlowData,
  state: RunState | undefined,
  call: WorkspaceCall,
  context: EnforceContext,
): Decision {
  if (state === undefined) return allow(state);
  const dispatch = call.tool === "Agent" && !call.inSubagent;
  const caller = Object.entries(state.sessions ?? {}).find(
    ([, session]) => session.sessionId === call.sessionId,
  )?.[0];
  const inContainer = caller !== undefined;
  const audience = inContainer ? "the workspace session" : "the user";
  if (context.stopped && (dispatch || call.inSubagent)) {
    return inContainer
      ? deny(
          parked(state, caller),
          `Run ${state.ticket} is stopped; end your turn and tell the workspace session, which can resume it from /flowdeck:status`,
        )
      : deny(
          state,
          `Run ${state.ticket} is stopped; end your turn and tell the user, who can resume it from /flowdeck:status`,
        );
  }
  if (!dispatch) return allow(state);
  if (state.status === "failed") {
    return deny(
      state,
      `Run ${state.ticket} failed at step ${state.failed ?? "unknown"}; stop and tell ${audience}`,
    );
  }
  const marker = markerOf(call.prompt ?? "");
  if (!("nodeId" in marker)) {
    return deny(
      state,
      "Every step dispatch must start with a first line NODE <id> naming its step",
    );
  }
  const node = marker.nodeId;
  const step = flow.steps.find((each) => each.node === node && each.type === "agent");
  if (step === undefined) return deny(state, `NODE ${node} is not an Agent step of this flow`);
  const retry = state.step === node && state.failed === node;
  if (!retry && !state.frontier.includes(node)) {
    return deny(
      state,
      `Step ${node} is not next; the steps allowed next are: ${labelled(flow, state.frontier)}`,
    );
  }
  const session = wrongSession(flow, state, step, call, context.ws);
  if (session !== undefined) return deny(state, session);
  const place = misplaced(flow, state, step, context);
  if (place !== undefined) return deny(state, place);
  if (!retry) return allow(state);
  const count = (state.retries[node] ?? 0) + 1;
  if (count > flow.retries) {
    return deny(
      { ...state, status: "failed", failed: node },
      `Step ${node} failed ${count} times in a row; run ${state.ticket} has failed; stop and tell ${audience}`,
    );
  }
  return allow({ ...state, retries: { ...state.retries, [node]: count } });
}

export function afterStep(
  flow: FlowData,
  state: RunState,
  { node, ok }: { node: string; ok: boolean },
): RunState {
  if (!ok) return { ...state, step: node, failed: node };
  const retries = Object.fromEntries(Object.entries(state.retries).filter(([id]) => id !== node));
  const added = unended(flow, state.ended ?? {}, nextSteps(flow, node));
  const frontier = [...new Set([...state.frontier.filter((id) => id !== node), ...added])];
  return { ...state, step: node, failed: null, frontier, retries };
}

function unended(flow: FlowData, ended: NonNullable<RunState["ended"]>, ids: string[]): string[] {
  if (Object.values(ended).includes("stopped")) return [];
  return ids.filter((id) => {
    const container = stepOf(flow, id)?.container;
    return container === undefined || ended[container] === undefined;
  });
}

export function endContainer(
  flow: FlowData,
  state: RunState,
  slug: string,
  end: ContainerEnd,
): RunState {
  const own = new Set(
    flow.steps.filter((step) => step.container === slug).map((step) => step.node),
  );
  const ended = { ...state.ended, [slug]: end };
  const handed = unended(
    flow,
    ended,
    agentsFrom(flow, containerEntries(flow, containerOf(flow, slug)?.next ?? [])),
  );
  const kept = end === "stopped" ? [] : state.frontier.filter((id) => !own.has(id));
  return { ...state, frontier: [...new Set([...kept, ...handed])], ended };
}
