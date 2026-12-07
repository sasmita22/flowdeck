import { z } from "zod";
import type { StoreApi } from "zustand/vanilla";
import { blueprintSessionName } from "../../../core/compiler/blueprint-session.js";
import { flowProblems } from "../../../core/compiler/flow-problems.js";
import {
  checkEdit,
  editProblems,
  newProblems,
  nextConnectionId,
  type BlueprintEdit,
} from "../../../core/flow/blueprint-edits.js";
import {
  searchBlueprints,
  toolCallSchema,
  toolInputs,
  type ToolCall,
} from "../../../core/flow/blueprint-tools.js";
import { flowSummarySchema, openedFlowSchema } from "../../../core/flow/flow-store.js";
import { labelIn, libraryRefusal } from "../../../core/flow/library-checks.js";
import type { Flow, Node } from "../../../core/flow/schema.js";
import type { FlowdeckBridge } from "../../preload/bridge.js";
import {
  addConnection,
  addNode,
  addWire,
  deleteConnections,
  deleteNodes,
  moveNodes,
  updateNode,
  updateSettings,
  type Command,
} from "../canvas/commands.js";
import { branchHeights } from "../canvas/frames.js";
import { tidyMoves } from "../canvas/layout.js";
import {
  defaultCanvasSize,
  nextNodeId,
  placeInContainer,
  placeNode,
  selectDirty,
  type CanvasState,
} from "../canvas/store.js";
import type { NavState } from "../nav-store.js";
import type { SaveState } from "../save-store.js";

type ToolHandlerBridge = Pick<
  FlowdeckBridge,
  "openFlow" | "listFlows" | "onToolCall" | "onToolTurnEnd" | "answerToolCall"
>;

type Answer = { ok: true; [key: string]: unknown } | { ok: false; reason: string };

const refuse = (reason: string): Answer => ({ ok: false, reason });

const notReady = "the canvas is not ready";

const offBlueprint =
  "Edits go only to the blueprint this agent was opened on, and only while it is open in the editor.";

const changedWhileLaying =
  "The blueprint changed while it was being laid out; nothing moved. Call tidy_layout again.";

const firstPosition = { x: 80, y: 80 };

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const targetOf = (input: unknown): string | undefined => {
  const parsed = toolInputs.read_blueprint.safeParse(input);
  return parsed.success ? parsed.data.blueprint : undefined;
};

export function createToolHandler({
  bridge,
  canvas,
  save,
  nav,
}: {
  bridge: ToolHandlerBridge;
  canvas: StoreApi<CanvasState>;
  save: StoreApi<SaveState>;
  nav: StoreApi<Pick<NavState, "page">>;
}): void {
  const isOpen = (blueprint: string | undefined) =>
    blueprint === undefined || blueprint === save.getState().flowId;

  const isOwnOpenBlueprint = (session: string) => {
    const { flowId } = save.getState();
    return (
      nav.getState().page.name === "editor" &&
      flowId !== null &&
      session === blueprintSessionName(flowId)
    );
  };

  let structural = false;
  let lastWasTidy = false;
  let askGroup: Command | undefined;

  const layoutOf = (flow: Flow) =>
    tidyMoves(flow, canvas.getState().canvasSize ?? defaultCanvasSize, canvas.getState().libraries);

  const bumpFit = () => canvas.setState(({ fitSeq }) => ({ fitSeq: fitSeq + 1 }));

  const readSaved = async (flowId: string) => {
    const reply = await bridge.openFlow({ flowId });
    return reply === null ? null : openedFlowSchema.parse(reply);
  };

  const listSaved = async () => z.array(flowSummarySchema).parse(await bridge.listFlows());

  const commandFor = (
    flow: Flow,
    edit: Exclude<BlueprintEdit, { tool: "tidy_layout" }>,
  ): { command: Command; nodeId?: string; connectionId?: string } => {
    switch (edit.tool) {
      case "add_node": {
        const nodeId = nextNodeId(edit.type, flow);
        const { type, label, parent, settings } = edit;
        const container = flow.containers.find(({ id }) => id === parent)?.id;
        const body = container === undefined ? parent : undefined;
        const heights = branchHeights(flow, canvas.getState().libraries);
        const position =
          container === undefined
            ? placeNode(flow, type, firstPosition, heights, body)
            : placeInContainer(flow, type, container, heights);
        const node = { id: nodeId, type, label, position, settings };
        return {
          command: addNode(
            (body === undefined ? node : { ...node, parent: body }) as Node,
            container,
          ),
          nodeId,
        };
      }
      case "wire":
        return { command: addWire(edit.wire) };
      case "change_node": {
        const node = flow.nodes.find(({ id }) => id === edit.nodeId) as Node;
        const { label = node.label, settings = node.settings } = edit;
        return { command: updateNode({ ...node, label, settings } as Node) };
      }
      case "delete_node":
        return { command: deleteNodes(flow, [edit.nodeId]) };
      case "add_connection": {
        const connectionId = nextConnectionId(flow);
        return {
          command: addConnection({ id: connectionId, between: edit.between }),
          connectionId,
        };
      }
      case "delete_connection":
        return { command: deleteConnections(flow, [edit.connectionId]) };
      case "set_variables":
        return { command: updateSettings(edit.settings) };
    }
  };

  const tidyLayout = async (session: string, before: Flow): Promise<Answer> => {
    const moves = await layoutOf(before);
    if (!isOwnOpenBlueprint(session)) return refuse(offBlueprint);
    if (canvas.getState().flow !== before) return refuse(changedWhileLaying);
    if (moves.length > 0) {
      if (!canvas.getState().applyAgent(moveNodes(moves))) return refuse(notReady);
      askGroup = canvas.getState().undoStack.at(-1);
      bumpFit();
    }
    lastWasTidy = true;
    const { flow: after, libraries } = canvas.getState();
    return { ok: true, problems: newProblems(before, after, libraries) };
  };

  const tidyAtTurnEnd = () => {
    const { flow: snapshot, undoStack } = canvas.getState();
    const group = undoStack.at(-1);
    const due = structural && !lastWasTidy && group !== undefined && group === askGroup;
    canvas.getState().endAgentGroup();
    structural = false;
    lastWasTidy = false;
    askGroup = undefined;
    if (!due) return;
    layoutOf(snapshot).then(
      (moves) => {
        if (moves.length === 0 || nav.getState().page.name !== "editor") return;
        canvas.getState().foldIntoTop(group, snapshot, moves);
      },
      (error: unknown) => canvas.getState().tidyFailed(error),
    );
  };

  const libraryUse = (
    before: Flow,
    edit: Exclude<BlueprintEdit, { tool: "tidy_layout" }>,
  ): { nodeId: string; libraryId: string; refused: (name: string) => string } | undefined => {
    if (edit.tool === "add_node" && edit.type === "library") {
      const into = edit.parent === undefined ? "" : ` into ${labelIn(before, edit.parent)}`;
      return {
        nodeId: nextNodeId("library", before),
        libraryId: String(edit.settings.libraryId),
        refused: (name) => `Can't add ${name}${into}`,
      };
    }
    if (edit.tool !== "change_node" || edit.settings === undefined) return undefined;
    const node = before.nodes.find(({ id }) => id === edit.nodeId);
    if (node?.type !== "library" || edit.settings.libraryId === node.settings.libraryId) {
      return undefined;
    }
    return {
      nodeId: node.id,
      libraryId: String(edit.settings.libraryId),
      refused: (name) => `Can't use ${name} here`,
    };
  };

  const applyEdit = async (session: string, name: string, input: unknown): Promise<Answer> => {
    if (!isOwnOpenBlueprint(session)) return refuse(offBlueprint);
    const { flow: before, libraries, openFlowId } = canvas.getState();
    const check = checkEdit(before, name, input, libraries);
    if (!check.ok) return check;
    if (check.edit.tool === "tidy_layout") return tidyLayout(session, before);
    const { command, nodeId, connectionId } = commandFor(before, check.edit);
    const use = libraryUse(before, check.edit);
    const reason =
      use &&
      libraryRefusal({
        before,
        after: command.do(before),
        nodeId: use.nodeId,
        libraryId: use.libraryId,
        libraries,
        openFlowId,
      });
    if (use !== undefined && reason !== undefined) {
      return refuse(`${use.refused(libraries(use.libraryId)?.name ?? "library")}: ${reason}`);
    }
    if (!canvas.getState().applyAgent(command)) return refuse(notReady);
    askGroup = canvas.getState().undoStack.at(-1);
    structural ||= check.edit.tool === "add_node" || check.edit.tool === "wire";
    lastWasTidy = false;
    const touched = nodeId ?? (check.edit.tool === "change_node" ? check.edit.nodeId : undefined);
    const problems = editProblems(
      before,
      canvas.getState().flow,
      touched === undefined ? [] : [touched],
      libraries,
    );
    if (connectionId !== undefined) return { ok: true, connectionId, problems };
    return nodeId === undefined ? { ok: true, problems } : { ok: true, nodeId, problems };
  };

  const readBlueprint = async (input: unknown): Promise<Answer> => {
    const blueprint = targetOf(input);
    if (blueprint === undefined || isOpen(blueprint)) {
      const { flow, libraries } = canvas.getState();
      return {
        ok: true,
        flow,
        unsaved: selectDirty(canvas.getState()),
        problems: flowProblems(flow, libraries),
      };
    }
    const saved = await readSaved(blueprint);
    if (saved?.flow == null) return refuse(`No blueprint "${blueprint}".`);
    return { ok: true, ...saved, problems: flowProblems(saved.flow, canvas.getState().libraries) };
  };

  const searchSaved = async (input: unknown): Promise<Answer> => {
    const parsed = toolInputs.search_blueprints.safeParse(input);
    if (!parsed.success) return refuse(z.prettifyError(parsed.error));
    const summaries = await listSaved();
    const entries = await Promise.all(
      summaries.map(async (summary) => {
        const flow = (await readSaved(summary.flowId))?.flow;
        return flow == null ? [] : [{ summary, name: summary.name, flow }];
      }),
    );
    const found = searchBlueprints(entries.flat(), parsed.data.query);
    return { ok: true, blueprints: found.map(({ summary }) => summary) };
  };

  const answer = async ({ session, name, input }: ToolCall): Promise<Answer> => {
    if (!canvas.getState().ready) return refuse(notReady);
    switch (name) {
      case "read_blueprint":
        return readBlueprint(input);
      case "list_blueprints":
        return { ok: true, blueprints: await listSaved() };
      case "search_blueprints":
        return searchSaved(input);
      default:
        return applyEdit(session, name, input);
    }
  };

  bridge.onToolCall((raw) => {
    const call = toolCallSchema.safeParse(raw);
    if (!call.success) return;
    const reply = (result: Answer) => bridge.answerToolCall(call.data.requestId, result);
    answer(call.data).then(reply, (error: unknown) => reply(refuse(messageOf(error))));
  });

  bridge.onToolTurnEnd(tidyAtTurnEnd);
}
