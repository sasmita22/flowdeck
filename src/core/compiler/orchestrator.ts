import { handoffFolderLine } from "../flow/handoff.js";
import type { Wire } from "../flow/schema.js";
import { agentPrompt, agentTurnNode, agentType, producedRows } from "../nodes/agent/execute.js";
import { producersOf } from "../nodes/branch/execute.js";
import type { LoopDecision } from "../run/run-folder.js";
import { stopMarker } from "../run/stop-marker.js";
import { containerHubLine, containerReportLine, containerRoundLine } from "./flowdeck-plugin.js";
import type { BuildFile, ManifestContainer, ManifestNode } from "./lower.js";
import { pieceOf } from "./pieces.js";
import { scopeLine, type ScopeParts } from "./scope-line.js";

type OrchestratorManifest = Pick<ManifestContainer, "kind" | "slug"> & {
  prefix: string;
  nodes: ManifestNode[];
  wires: Wire[];
  orchestrator: string;
};

export const orchestratorPath = (root: string): string => `${root}/plugin/skills/run/SKILL.md`;

type Settings = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value : "");

const nodeList = (ids: readonly string[]) => ids.map((id) => `NODE ${id}`).join(", ");

const quoted = (value: string) => JSON.stringify(value);

const endWithMarker = (nodeId: string) =>
  `end your reply with the line \`${stopMarker(nodeId)}\` and end your turn`;

const reportHeading = "## Report to the workspace session";

export const reportSection = (slug: string, ws: string): string =>
  [
    reportHeading,
    "",
    `End every run of this skill with one line to the workspace session, sent with SendMessage to the name \`${containerHubLine(ws)}\` prints, then end your turn. Look the name up for each message: it changes whenever the workspace session restarts.`,
    "",
    `- \`${slug} finished\`: the run reached its Stop step, or a path with no step left to go on to. First record it with \`${containerReportLine(ws, slug, "finished")}\`, which prints the name to send it to.`,
    `- \`${slug} stopped at NODE <id>: <what the step shows>\`: a step's line told you to stop the run. First record it with \`${containerReportLine(ws, slug, "stopped")}\`, which prints the name to send it to.`,
    `- \`${slug} refused: <reason>\`: a call was refused, and its reason says to tell the workspace session.`,
    "",
  ].join("\n");

type StepNode = Pick<ManifestNode, "id" | "type" | "parent">;

export const outOf = (wires: readonly Wire[], id: string, port?: string): string[] =>
  wires
    .filter(
      (wire) =>
        wire.kind === "then" &&
        wire.from.node === id &&
        (port === undefined || wire.from.port === port),
    )
    .map((wire) => wire.to.node);

export const into = (wires: readonly Wire[], id: string): string[] =>
  wires.filter((wire) => wire.kind === "then" && wire.to.node === id).map((wire) => wire.from.node);

export const inside = (nodes: readonly StepNode[], id: string): string[] =>
  nodes.filter((node) => node.parent === id).map((node) => node.id);

export const forkOf = (
  nodes: readonly StepNode[],
  wires: readonly Wire[],
  id: string,
): string | undefined =>
  into(wires, id).find((from) => nodes.find((node) => node.id === from)?.type === "fork");

export function orchestratorSkill(manifest: OrchestratorManifest, scope: ScopeParts): BuildFile {
  const { prefix, nodes, wires, orchestrator, kind, slug } = manifest;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const session = kind === "session";

  const stopInstruction = (nodeId: string) =>
    session
      ? `send the workspace session \`${slug} stopped at NODE ${nodeId}: <what this step shows>\` as the report section says, then ${endWithMarker(nodeId)}`
      : endWithMarker(nodeId);
  const resultGoesTo = session
    ? `handed back to the workspace session, not a file any step writes; send \`${slug} finished\` as the report section says.`
    : "handed back to the user, not a file any step writes.";

  const dispatch = (node: ManifestNode) =>
    `\`${agentType(prefix, pieceOf(node))}\` with the prompt ${quoted(agentPrompt(agentTurnNode(node)))}`;
  const branchCall = (id: string) => {
    const node = byId.get(id);
    return node?.type === "agent" ? dispatch(node) : `NODE ${id}`;
  };

  const step = (node: ManifestNode): string => {
    const settings = node.settings as Settings;
    switch (node.type) {
      case "trigger":
        return "the run starts here.";
      case "agent": {
        const fork = forkOf(nodes, wires, node.id);
        const dispatched =
          fork === undefined
            ? `dispatch ${dispatch(node)}, and wait for it to return.`
            : `a branch of NODE ${fork}, dispatched there; wait for it to return.`;
        const produced = producedRows(node.settings).map((row) => `\`${row.variable}\``);
        return produced.length === 0
          ? dispatched
          : `${dispatched} If its json answer does not set ${produced.join(", ")}, ${stopInstruction(node.id)}.`;
      }
      case "gate":
        return settings.stopWhen === "conditional"
          ? `hard rule: if ${text(settings.condition)}, stop the run at once: show ${text(settings.instruction)}, ${stopInstruction(node.id)}.`
          : `if the run's choices say auto mode, go on without asking; otherwise ask in the chat: ${quoted(text(settings.instruction))}, and wait for the answer before going on.`;
      case "loop": {
        const atCap =
          settings.onCap === "ask"
            ? "ask in the chat what to do"
            : `stop the run as failed: ${stopInstruction(node.id)}`;
        const repeat = `repeat the steps inside it (${nodeList(inside(nodes, node.id))}) until ${text(settings.condition)}, at most ${String(settings.cap)} rounds; at the cap, ${atCap}.`;
        if (!session) return repeat;
        const round = (decision: LoopDecision) =>
          `\`${containerRoundLine(scope.workspace, slug, node.id, decision)}\``;
        return `${repeat} After each round, the last one included, record its decision: run ${round("done")} if ${text(settings.condition)}, otherwise run ${round("continue")}.`;
      }
      case "branch": {
        const paths = `if yes, go to ${nodeList(outOf(wires, node.id, "yes"))}; if no, go to ${nodeList(outOf(wires, node.id, "no"))}.`;
        const name = text(settings.variable);
        const producers = [...producersOf(nodes, name)];
        const fallback = `read it from the run's choices; if they do not set it, read it from the build summary in CLAUDE.md`;
        if (producers.length === 0) {
          return `to get the value of \`${name}\`, ${fallback}; ${paths}`;
        }
        return `read \`${name}\` from the json answer the latest of ${nodeList(producers)} that ran before this step returned (true is yes, false is no); if none of them ran, ${fallback}; ${paths}`;
      }
      case "fork":
        return `dispatch every branch in one message, in parallel: ${outOf(wires, node.id).map(branchCall).join("; ")}.`;
      case "join":
        return settings.wait === "first"
          ? `continue with the first branch result that returns (${nodeList(into(wires, node.id))}); the others are ignored.`
          : `continue once every branch has returned (${nodeList(into(wires, node.id))}).`;
      case "library":
        throw new Error("library nodes are expanded before the build");
      case "output":
        return `the run ends here; its result is \`${text(settings.name)}\` (${text(settings.type)}), ${resultGoesTo}`;
    }
  };

  const next = (node: ManifestNode) => {
    if (node.type === "branch" || node.type === "fork") return "";
    const children = new Set(inside(nodes, node.id));
    const after = outOf(wires, node.id).filter((id) => !children.has(id));
    return after.length === 0 ? "" : ` Then go on to ${nodeList(after)}.`;
  };

  const description = `${scopeLine(scope)} Runs this container's flow one step at a time. Use when /${prefix}:run is typed: by hand in plain Claude Code, or by the start command the workspace's CLAUDE.md lists for a session container.`;
  const steps = nodes.map(
    (node, index) => `${index + 1}. NODE ${node.id} (${node.label}): ${step(node)}${next(node)}`,
  );
  return {
    path: orchestrator,
    content: [
      "---",
      `name: ${quoted("run")}`,
      `description: ${quoted(description)}`,
      "---",
      `# Run ${prefix}`,
      "",
      "Run these steps in order. Agent and Fork steps only hand off: each goes to its agents; never do that work yourself. Do every other step as its line says. Wait for every step's result before the next.",
      "",
      `The run's choices, if any, are the \`Run choices:\` text after \`/${prefix}:run\`, for example \`Run choices: auto mode, go=yes\`. With none, ask at every Always Gate and use the build summary in CLAUDE.md.`,
      "",
      handoffFolderLine(scope.kind),
      "",
      ...steps,
      "",
      ...(session ? [reportSection(slug, scope.workspace)] : []),
    ].join("\n"),
  };
}
