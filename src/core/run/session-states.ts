import type { FlowData } from "../compiler/flow-data.js";
import type { EventLine, RunState } from "./run-folder.js";
import { containerSessionName } from "./session-names.js";
import { latestOutcomes } from "./workspace-reader.js";

export const sessionStates = ["not-started", "running", "waiting", "done", "failed"] as const;

export type SessionState = (typeof sessionStates)[number];

export type ContainerSessionState = { slug: string; name: string; state: SessionState };

const isSession = (flow: FlowData, slug: string): boolean =>
  flow.containers.find((each) => each.slug === slug)?.kind === "session";

const holds = (flow: FlowData, slug: string, type: string): boolean =>
  flow.steps.some((step) => step.container === slug && step.type === type);

export const gateOnly = (flow: FlowData, slug: string): boolean =>
  isSession(flow, slug) && !holds(flow, slug, "agent") && holds(flow, slug, "gate");

export const handsOnByReport = (flow: FlowData, slug: string): boolean =>
  isSession(flow, slug) && (holds(flow, slug, "agent") || holds(flow, slug, "gate"));

const agentsEnded = (flow: FlowData, events: readonly EventLine[]): Set<string> => {
  const latest = latestOutcomes(events);
  const unfinished = new Set(
    flow.steps
      .filter((step) => step.type === "agent" && latest.get(step.node) !== "PostToolUse")
      .map((step) => step.container),
  );
  return new Set(
    flow.containers.map((container) => container.slug).filter((slug) => !unfinished.has(slug)),
  );
};

export function finishedContainers(
  flow: FlowData,
  events: readonly EventLine[],
  ended: RunState["ended"] = {},
): Set<string> {
  const done = agentsEnded(flow, events);
  return new Set(
    flow.containers
      .map((container) => container.slug)
      .filter((slug) => slug in ended || (done.has(slug) && !handsOnByReport(flow, slug))),
  );
}

export function containerSessionStates(
  flow: FlowData,
  state: RunState,
  events: readonly EventLine[],
  alive: ReadonlySet<string>,
  prefix: string,
  workspaceId: string,
): ContainerSessionState[] {
  const finished = finishedContainers(flow, events, state.ended);
  const pastLastAgent = agentsEnded(flow, events);
  const stepsOf = (slug: string) =>
    flow.steps.filter((step) => step.container === slug).map((step) => step.node);
  const stateOf = (slug: string, name: string): SessionState => {
    const steps = stepsOf(slug);
    if (state.failed !== null && steps.includes(state.failed)) return "failed";
    if (finished.has(slug)) return "done";
    if (state.sessions?.[slug] === undefined) return "not-started";
    if (!alive.has(name)) return "failed";
    return pastLastAgent.has(slug) || steps.some((node) => state.frontier.includes(node))
      ? "running"
      : "waiting";
  };
  return flow.containers
    .filter((container) => container.kind === "session")
    .map(({ slug }) => {
      const name = state.sessions?.[slug]?.name ?? containerSessionName(prefix, workspaceId, slug);
      return { slug, name, state: stateOf(slug, name) };
    });
}

export const renderSessionStates = (states: readonly ContainerSessionState[]): string =>
  states.map(({ name, state }) => `${name} ${state}\n`).join("");

const stateLine = new RegExp(`^(fd-[A-Za-z0-9_-]+) (${sessionStates.join("|")})$`);

export const parseSessionStates = (text: string): { name: string; state: SessionState }[] =>
  text.split("\n").flatMap((line) => {
    const [, name, word] = stateLine.exec(line) ?? [];
    const state = sessionStates.find((each) => each === word);
    return name === undefined || state === undefined ? [] : [{ name, state }];
  });
