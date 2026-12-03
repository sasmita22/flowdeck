import type { FlowData } from "../compiler/flow-data.js";
import { markerOf } from "./agent-calls.js";
import type { RunState } from "./run-folder.js";
import { sessionWorktree } from "./workspace.js";

export type WorkspaceCall = { tool: string; prompt?: string; inSubagent: boolean };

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

function after(flow: FlowData, step: Step): string[] {
  if (step.next.length > 0) return step.next;
  const parent = stepOf(flow, step.parent);
  if (parent !== undefined) return after(flow, parent);
  const container = flow.containers.find((each) => each.slug === step.container);
  return containerEntries(flow, container?.next ?? []);
}

function agentsFrom(flow: FlowData, ids: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const step = stepOf(flow, id);
    if (step === undefined) return;
    if (step.type === "agent") found.push(id);
    else after(flow, step).forEach(visit);
  };
  ids.forEach(visit);
  return found;
}

export const firstSteps = (flow: FlowData): string[] =>
  agentsFrom(flow, containerEntries(flow, flow.start));

export function nextSteps(flow: FlowData, node: string): string[] {
  const step = stepOf(flow, node);
  return step === undefined ? [] : agentsFrom(flow, after(flow, step));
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

export function decide(
  flow: FlowData,
  state: RunState | undefined,
  call: WorkspaceCall,
  context: EnforceContext,
): Decision {
  if (state === undefined) return allow(state);
  const dispatch = call.tool === "Agent" && !call.inSubagent;
  if (context.stopped && (dispatch || call.inSubagent)) {
    return deny(
      state,
      `Run ${state.ticket} is stopped; end your turn and tell the user, who can resume it from /flowdeck:status`,
    );
  }
  if (!dispatch) return allow(state);
  if (state.status === "failed") {
    return deny(
      state,
      `Run ${state.ticket} failed at step ${state.failed ?? "unknown"}; stop and tell the user`,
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
  const place = misplaced(flow, state, step, context);
  if (place !== undefined) return deny(state, place);
  if (!retry) return allow(state);
  const count = (state.retries[node] ?? 0) + 1;
  if (count > flow.retries) {
    return deny(
      { ...state, status: "failed", failed: node },
      `Step ${node} failed ${count} times in a row; run ${state.ticket} has failed; stop and tell the user`,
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
  const frontier = [
    ...new Set([...state.frontier.filter((id) => id !== node), ...nextSteps(flow, node)]),
  ];
  return { ...state, step: node, failed: null, frontier, retries };
}
