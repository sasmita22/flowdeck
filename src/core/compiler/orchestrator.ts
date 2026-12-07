import { handoffFolderLine } from "../flow/handoff.js";
import type { Wire } from "../flow/schema.js";
import { referencedVariables, type Variable } from "../flow/variables.js";
import { agentPrompt, agentTurnNode, agentType, producedRows } from "../nodes/agent/execute.js";
import { branchExits, elsePort } from "../nodes/branch/ports.js";
import type { BranchSettings } from "../nodes/branch/settings.js";
import type { LoopDecision } from "../run/run-folder.js";
import { stopMarker } from "../run/stop-marker.js";
import {
  containerHubLine,
  containerReportLine,
  containerRoundLine,
  runVariableLine,
  runVariablesLine,
} from "./flowdeck-plugin.js";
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

export const producedInFlow = (containers: readonly { nodes: readonly ManifestNode[] }[]) =>
  containers.flatMap((container) =>
    container.nodes.flatMap((node) => producedRows(node.settings).map(({ variable }) => variable)),
  );

export const namesAskedAtStart = (
  variables: readonly Pick<Variable, "name" | "mode">[],
  produced: readonly string[],
): string[] =>
  variables
    .filter((variable) => variable.mode === "mandatory" && !produced.includes(variable.name))
    .map(({ name }) => name);

export function orchestratorSkill(
  manifest: OrchestratorManifest,
  scope: ScopeParts,
  variables: readonly Variable[] = [],
  producedElsewhere: readonly string[] = [],
): BuildFile {
  const { prefix, nodes, wires, orchestrator, kind, slug } = manifest;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const session = kind === "session";
  const ws = scope.workspace;
  const valuesLine = runVariablesLine(ws);
  const recordLine = (name: string) => `\`${runVariableLine(ws, name, "<value>")}\``;
  const askFor = (name: string) =>
    session
      ? `send the workspace session a question asking for \`${name}\`'s value, as the messaging rules in CLAUDE.md say, and record the value its reply gives with ${recordLine(name)}`
      : `ask the user for it in the chat and record the answer with ${recordLine(name)}`;
  const mandatory = new Set(
    variables.filter((variable) => variable.mode === "mandatory").map(({ name }) => name),
  );
  const askedAtStart = namesAskedAtStart(variables, [
    ...producedElsewhere,
    ...producedInFlow([manifest]),
  ]);

  const stopInstruction = (nodeId: string) =>
    session
      ? `send the workspace session \`${slug} stopped at NODE ${nodeId}: <what this step shows>\` as the report section says, then ${endWithMarker(nodeId)}`
      : endWithMarker(nodeId);
  const resultGoesTo = session
    ? `handed back to the workspace session, not a file any step writes; send \`${slug} finished\` as the report section says.`
    : "handed back to the user, not a file any step writes.";

  const dispatch = (node: ManifestNode) =>
    `\`${agentType(prefix, pieceOf(node))}\` with the prompt ${quoted(agentPrompt(agentTurnNode(node, variables, valuesLine)))}`;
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
        const needed = referencedVariables(text(settings.instructions)).filter((name) =>
          mandatory.has(name),
        );
        const checked =
          needed.length === 0
            ? dispatched
            : `first check the values \`${valuesLine}\` prints: ${needed.map((name) => `if \`${name}\` is unset, ${askFor(name)}`).join("; ")}. Then ${dispatched}`;
        const rows = producedRows(node.settings).map((row) => `\`${row.variable}\``);
        return rows.length === 0
          ? checked
          : `${checked} If its json answer does not set ${rows.join(", ")}, ${stopInstruction(node.id)}.`;
      }
      case "gate":
        return settings.stopWhen === "conditional"
          ? `hard rule: if ${text(settings.condition)}, stop the run at once: show ${text(settings.instruction)}, ${stopInstruction(node.id)}.`
          : `ask in the chat: ${quoted(text(settings.instruction))}, and wait for the answer before going on.`;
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
        const paths = `${branchExits(node.settings as BranchSettings, variables)
          .map(
            (exit) =>
              `${exit === elsePort ? "otherwise" : `if ${exit}`}, go to ${nodeList(outOf(wires, node.id, exit))}`,
          )
          .join("; ")}.`;
        const name = text(settings.variable);
        return `read \`${name}\` from what \`${valuesLine}\` prints; if it is unset, ${askFor(name)}; ${paths}`;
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

  const startLines = () => [
    "Before the first step, read the start block `open` printed, its lines just before `Next steps:`: each names a variable the run was not given.",
    "",
    `For each Mandatory variable it says to ask for, ask the user for its value in the chat and record it with \`${runVariableLine(ws, "<name>", "<value>")}\`; if that refuses, show its reason to the user and ask again.`,
    "",
    "For each Optional variable it says to confirm, show the user its default, or that it stays unset, and wait for their go-ahead before the first step; if they give another value instead, record it the same way.",
    "",
    ...(askedAtStart.length === 0
      ? []
      : [
          `Then check the values \`${valuesLine}\` prints, and for each of ${askedAtStart.map((name) => `\`${name}\``).join(", ")} that is still unset, ask the user for its value in the chat and record it with \`${runVariableLine(ws, "<name>", "<value>")}\`.`,
          "",
        ]),
  ];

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
      `The run's variable values are in its variables file, which \`${valuesLine}\` prints.`,
      "",
      ...(session ? [] : startLines()),
      handoffFolderLine(scope.kind),
      "",
      ...steps,
      "",
      ...(session ? [reportSection(slug, scope.workspace)] : []),
    ].join("\n"),
  };
}
