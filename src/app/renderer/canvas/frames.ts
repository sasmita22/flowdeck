import { hostVariables, type LibraryLookup } from "../../../core/flow/libraries.js";
import type { Flow, Node, NodeType } from "../../../core/flow/schema.js";
import { branchHeightOf } from "../../../core/flow/wire-router.js";
import { defaultLabel as loopLabel } from "../../../core/nodes/loop/defaults.js";
import { nodeLook, tagWidth } from "../nodes/look.js";
import { nodeOutline, type OutlinedType } from "../nodes/outlines.js";
import { renderedWidth } from "./text-measure.js";

type Position = { x: number; y: number };

export type Bounds = { left: number; top: number; right: number; bottom: number };

export const FRAME_PADDING = 24;

export const BAR_LABEL_GAP = 6;

export const BAR_LABEL_LINE_HEIGHT = 16;

export const BAR_LABEL_RESERVE = BAR_LABEL_GAP + BAR_LABEL_LINE_HEIGHT;

export const FRAME_TITLE_TOP = 6;

export const FRAME_TITLE_LINE_HEIGHT = 15;

const labelCharWidth = 7;

export const labelFonts = {
  body: "600 13px var(--f-body)",
  caption: "11px var(--f-body)",
} as const;

const containerTitleFont = "600 11px var(--f-mono)";

const containerTitleTracking = 0.04 * 11;

type LabelFont = keyof typeof labelFonts;

const charWidths: Record<LabelFont, number> = { body: 7, caption: 5.2 };

export const CAPTION_GAP = 4;

export const CAPTION_LINE_HEIGHT = 14.85;

export const isContainer = (node: Pick<Node, "type">): boolean => node.type === "loop";

const containerSub = (node: Node): string | undefined => {
  if (node.type === "loop") return `max ${node.settings.cap}`;
  return undefined;
};

export const containerText = (type: "loop", label: string, sub: string | undefined): string =>
  [
    nodeLook(type).tag,
    ...(label.trim() === "" || label === loopLabel ? [] : [label]),
    ...(sub === undefined ? [] : [sub]),
  ].join(" · ");

const containerTitleWidth = (text: string): number => {
  const measured = renderedWidth(text, containerTitleFont);
  return measured === undefined
    ? text.length * labelCharWidth
    : measured + text.length * containerTitleTracking;
};

export const containerLabelWidth = (type: "loop", text: string): number =>
  Math.max(nodeLook(type).box.width, containerTitleWidth(text) + 2 * nodeOutline(type).padL);

export const labelTextWidth = (text: string, font: LabelFont): number =>
  renderedWidth(text, labelFonts[font]) ?? text.length * charWidths[font];

export const captionLines = (text: string, width: number): number => {
  const [first = "", ...rest] = text.split(" ");
  let lines = 1;
  let line = first;
  for (const word of rest) {
    const joined = `${line} ${word}`;
    if (labelTextWidth(joined, "caption") > width) {
      lines += 1;
      line = word;
    } else line = joined;
  }
  return lines;
};

export const SIDE_LABEL_GAP = 8;

export const sideLabelSpan = (label: string): number =>
  SIDE_LABEL_GAP + labelTextWidth(label, "body");

export const labelX = (type: OutlinedType): number =>
  nodeOutline(type).padL + tagWidth(nodeLook(type).tag) + 6;

export const textWidth = (type: OutlinedType, text: string): number => {
  const { padL } = nodeOutline(type);
  return labelX(type) + labelTextWidth(text, "body") + padL;
};

export const nodeWidth = ({
  type,
  label,
  sub,
}: {
  type: NodeType;
  label: string;
  sub?: string | undefined;
}): number => {
  if (type === "loop") return containerLabelWidth(type, containerText(type, label, sub));
  if (type === "fork" || type === "join" || type === "trigger" || type === "output")
    return nodeLook(type).box.width;
  return Math.max(nodeLook(type).box.width, textWidth(type, label), textWidth(type, sub ?? ""));
};

export const nodeSub = (node: Node): string | undefined =>
  node.type === "branch" ? node.settings.variable : containerSub(node);

export const widthOf = (node: Node): number =>
  nodeWidth({ type: node.type, label: node.label, sub: nodeSub(node) });

export type NodeHeights = ReadonlyMap<string, number>;

export const branchHeights = (flow: Flow, libraries: LibraryLookup): NodeHeights => {
  const variables = hostVariables(flow, libraries);
  return new Map(
    flow.nodes.flatMap((node) =>
      node.type === "branch" ? [[node.id, branchHeightOf(node, variables, flow.wires)]] : [],
    ),
  );
};

export const heightOf = (node: Node, heights: NodeHeights): number =>
  heights.get(node.id) ?? nodeLook(node.type).box.height;

export const boundsOf = (node: Node, heights: NodeHeights): Bounds => {
  const { x, y } = node.position;
  return { left: x, top: y, right: x + widthOf(node), bottom: y + heightOf(node, heights) };
};

export const padded = (all: readonly Bounds[]): Bounds => ({
  left: Math.min(...all.map(({ left }) => left)) - FRAME_PADDING,
  top: Math.min(...all.map(({ top }) => top)) - FRAME_PADDING,
  right: Math.max(...all.map(({ right }) => right)) + FRAME_PADDING,
  bottom: Math.max(...all.map(({ bottom }) => bottom)) + FRAME_PADDING,
});

export const bodyFrameBounds = (flow: Flow, scope: Node, heights: NodeHeights): Bounds =>
  padded(
    [scope, ...flow.nodes.filter((node) => node.parent === scope.id)].map((node) =>
      boundsOf(node, heights),
    ),
  );

const contains = ({ left, top, right, bottom }: Bounds, { x, y }: Position) =>
  x >= left && x <= right && y >= top && y <= bottom;

export const containerAt = (
  flow: Flow,
  point: Position,
  heights: NodeHeights,
): string | undefined =>
  flow.nodes.find(
    (node) =>
      isContainer(node) &&
      node.parent === undefined &&
      contains(bodyFrameBounds(flow, node, heights), point),
  )?.id;

export const hasSideLabel = (node: Node): boolean =>
  node.type === "trigger" || node.type === "output";

export const labelledBounds = (node: Node, heights: NodeHeights): Bounds => {
  const bounds = boundsOf(node, heights);
  return hasSideLabel(node)
    ? { ...bounds, right: bounds.right + sideLabelSpan(node.label) }
    : bounds;
};

const isBar = (node: Node) => node.type === "fork" || node.type === "join";

const branchesOf = (flow: Flow, bar: Node): Node[] => {
  const ids = new Set(
    flow.wires.flatMap(({ kind, from, to }) => {
      if (kind !== "then") return [];
      if (bar.type === "fork" && from.node === bar.id) return [to.node];
      if (bar.type === "join" && to.node === bar.id) return [from.node];
      return [];
    }),
  );
  return flow.nodes.filter((node) => ids.has(node.id));
};

export const barBounds = (
  flow: Flow,
  bar: Node,
  heights: NodeHeights,
  x = bar.position.x,
): Bounds | null => {
  const branches = branchesOf(flow, bar)
    .filter((node) => !isBar(node))
    .map((node) => boundsOf(node, heights));
  if (branches.length === 0) return null;
  const { width, height } = nodeLook(bar.type).box;
  const top = Math.min(...branches.map((branch) => branch.top));
  return {
    left: x,
    top,
    right: x + width,
    bottom: Math.max(top + height, ...branches.map(({ bottom }) => bottom)),
  };
};

type Span = Pick<Bounds, "left" | "right">;

export const barLabelSpan = (bar: Node, { left, right }: Span): Span => {
  const centre = (left + right) / 2;
  const half = labelTextWidth(bar.label, "body") / 2;
  return { left: centre - half, right: centre + half };
};

const labelledBarBounds = (flow: Flow, bar: Node, heights: NodeHeights): Bounds => {
  const bounds = labelledBounds(bar, heights);
  const drawnTop = (barBounds(flow, bar, heights) ?? bounds).top;
  const label = barLabelSpan(bar, bounds);
  return {
    left: Math.min(bounds.left, label.left + FRAME_PADDING),
    top: drawnTop - BAR_LABEL_RESERVE,
    right: Math.max(bounds.right, label.right - FRAME_PADDING),
    bottom: bounds.bottom,
  };
};

const memberBounds = (flow: Flow, node: Node, heights: NodeHeights): Bounds => {
  if (isContainer(node)) return bodyFrameBounds(flow, node, heights);
  return isBar(node) ? labelledBarBounds(flow, node, heights) : labelledBounds(node, heights);
};

export const flowContainerBounds = (
  flow: Flow,
  containerId: string,
  heights: NodeHeights,
): Bounds => {
  const members = new Set(
    flow.containers.find((container) => container.id === containerId)?.nodes ?? [],
  );
  return padded(
    flow.nodes
      .filter((node) => members.has(node.id))
      .map((node) => memberBounds(flow, node, heights)),
  );
};

export const flowContainerAt = (
  flow: Flow,
  point: Position,
  heights: NodeHeights,
): string | undefined =>
  flow.containers.find((container) =>
    contains(flowContainerBounds(flow, container.id, heights), point),
  )?.id;

export const centerOf = (node: Node, heights: NodeHeights): Position => ({
  x: node.position.x + widthOf(node) / 2,
  y: node.position.y + heightOf(node, heights) / 2,
});

export const bodyOf = (flow: Flow, containerId: string): Node[] =>
  flow.nodes.filter((node) => node.parent === containerId);

export const containerMoves = (
  flow: Flow,
  dragPositions: Readonly<Record<string, Position>>,
): Record<string, Position> => {
  const positions: Record<string, Position> = {};
  for (const container of flow.nodes.filter(isContainer)) {
    const to = dragPositions[container.id];
    if (to === undefined) continue;
    const dx = to.x - container.position.x;
    const dy = to.y - container.position.y;
    positions[container.id] = { ...to };
    for (const node of bodyOf(flow, container.id)) {
      positions[node.id] = { x: node.position.x + dx, y: node.position.y + dy };
    }
  }
  return positions;
};

const descendantsOf = (flow: Flow, ids: ReadonlySet<string>): Node[] => {
  const carried = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of flow.nodes) {
      if (node.parent !== undefined && carried.has(node.parent) && !carried.has(node.id)) {
        carried.add(node.id);
        grew = true;
      }
    }
  }
  return flow.nodes.filter((node) => carried.has(node.id));
};

export const flowContainerMoves = (
  flow: Flow,
  containerId: string,
  to: Position,
  heights: NodeHeights,
): Record<string, Position> => {
  const container = flow.containers.find((candidate) => candidate.id === containerId);
  if (container === undefined || container.nodes.length === 0) return {};
  const { left, top } = flowContainerBounds(flow, containerId, heights);
  const dx = to.x - left;
  const dy = to.y - top;
  return Object.fromEntries(
    descendantsOf(flow, new Set(container.nodes)).map((node) => [
      node.id,
      { x: node.position.x + dx, y: node.position.y + dy },
    ]),
  );
};

export const followed = (
  flow: Flow,
  dragPositions: Readonly<Record<string, Position>>,
): Record<string, Position> => ({ ...containerMoves(flow, dragPositions), ...dragPositions });

export const withPositions = (flow: Flow, positions: Readonly<Record<string, Position>>): Flow => ({
  ...flow,
  nodes: flow.nodes.map((node) => {
    const position = positions[node.id];
    return position === undefined ? node : { ...node, position: { ...position } };
  }),
});
