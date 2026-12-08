import { describe, expect, it } from "vitest";
import type { Move } from "../../../../src/app/renderer/canvas/commands.js";
import {
  BAR_LABEL_RESERVE,
  bodyFrameBounds,
  boundsOf,
  branchHeights,
  FRAME_PADDING,
  flowContainerBounds,
  labelledBounds,
  labelTextWidth,
  sideLabelSpan,
  type Bounds,
} from "../../../../src/app/renderer/canvas/frames.js";
import { LAYER_GAP, tidyMoves } from "../../../../src/app/renderer/canvas/layout.js";
import { toViewEdges } from "../../../../src/app/renderer/canvas/view.js";
import { labelPoint, textSpan } from "../../../../src/app/renderer/canvas/wire-route.js";
import {
  rightExitOffset,
  rightExits,
  staleExits,
  wireEnds,
} from "../../../../src/core/flow/wire-router.js";
import { branchExits } from "../../../../src/core/nodes/branch/ports.js";
import {
  createCanvasStore,
  selectNodeIssues,
  type CanvasState,
} from "../../../../src/app/renderer/canvas/store.js";
import { unknownLibraries, type LibraryLookup } from "../../../../src/core/flow/libraries.js";
import type { Flow, Node } from "../../../../src/core/flow/schema.js";
import { flowContainerOf } from "../../../../src/core/flow/structure.js";
import { featureLibrary } from "../../../fixtures/feature-library.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";
import {
  agent,
  bareFlow,
  branch,
  flow,
  flowSettings,
  fork,
  inOneSession,
  join,
  loop,
  onMainFlow,
  onWorkspaceMainFlow,
  output,
  sessionContainer,
  sessionLibrary,
  thenWire,
  trigger,
  wire,
  workspaceContainer,
} from "../../../fixtures/flow-builders.js";
import {
  barLabelBox,
  box,
  canvas,
  clearancePairs,
  drawnBoxes,
  frameTitleBox,
  overlaps,
  tidied,
  type Point,
} from "./canvas-geometry.js";

const canvasWidths = [860, 1000, 1200, 1400, 1600];

const heightsIn = (current: Flow) => branchHeights(current, unknownLibraries);

const steps = (count: number) => Array.from({ length: count }, (_, index) => `s${index + 1}`);

const thenChain = (ids: readonly string[]) =>
  ids.slice(1).map((id, index) => thenWire(ids[index] ?? "", id));

const chain = (ids: readonly string[]): Flow =>
  inOneSession(
    ids.map((id) => agent(id)),
    thenChain(ids),
  );

const chainedSessions = (sizes: readonly number[]): Flow => {
  const sessions = sizes.map((size, index) => {
    const id = `session-${index + 1}`;
    return { id, agents: steps(size).map((step) => `${id}-${step}`) };
  });
  const last = sessions.at(-1)?.id ?? "";
  return flow(
    [
      ...sessions.flatMap(({ agents }) => agents.map((id) => agent(id))),
      trigger("canvas-start"),
      output("canvas-stop"),
    ],
    [
      ...sessions.flatMap(({ agents }) => thenChain(agents)),
      ...sessions
        .slice(1)
        .map(({ id }, index) => wire(sessions[index]?.id ?? "", "flow-out", id, "flow-in")),
      wire("canvas-start", "out", "session-1", "flow-in"),
      wire(last, "flow-out", "canvas-stop", "in"),
    ],
    flowSettings,
    { containers: sessions.map(({ id, agents }) => sessionContainer(agents, { id })) },
  );
};

const library = (id: string) => ({
  id,
  label: id,
  position: { x: 0, y: 0 },
  type: "library",
  settings: { libraryId: "shared", label: "Shared", overrides: {} },
});

const frameThenLibraries = (
  container: { id: string; nodes: string[] },
  libraries: readonly string[],
  tail: readonly ReturnType<typeof output>[],
): Flow =>
  flow(
    [...container.nodes.map((id) => agent(id)), ...libraries.map(library), ...tail],
    [
      ...thenChain(container.nodes),
      wire(container.id, "flow-out", libraries[0] ?? "", "in"),
      ...thenChain([...libraries, ...tail.map(({ id }) => id)]),
    ],
    flowSettings,
    { containers: [container] },
  );

const overlappingPairs = (current: Flow): string[] => {
  const boxes = [...drawnBoxes(current)];
  return boxes.flatMap(([id, bounds], index) =>
    boxes
      .slice(index + 1)
      .filter(([, other]) => overlaps(bounds, other))
      .map(([otherId]) => `${id}/${otherId}`),
  );
};

const isInside = (current: Flow, id: string, scope: string): boolean => {
  const parent = current.nodes.find((node) => node.id === id)?.parent;
  return parent !== undefined && (parent === scope || isInside(current, parent, scope));
};

const frameIntruders = (current: Flow): string[] => {
  const boxes = drawnBoxes(current);
  const frames = current.nodes.filter((node) => node.type === "loop");
  return frames.flatMap((frame) => {
    const bounds = bodyFrameBounds(current, frame, heightsIn(current));
    return current.nodes
      .filter((node) => node.id !== frame.id && !isInside(current, node.id, frame.id))
      .filter((node) => !isInside(current, frame.id, node.id))
      .filter((node) => overlaps(box(boxes, node.id), bounds))
      .map((node) => `${node.id} in ${frame.id}`);
  });
};

const span = (current: Flow): number => {
  const boxes = [...drawnBoxes(current).values()];
  return Math.max(...boxes.map(({ right }) => right)) - Math.min(...boxes.map(({ left }) => left));
};

const rowsOf = (current: Flow, ids: readonly string[]): number =>
  new Set(ids.map((id) => Math.round(positionOf(current, id).y))).size;

const startGap = (current: Flow, frameId: string): number => {
  const start = nodeOf(current, "canvas-start");
  return (
    flowContainerBounds(current, frameId, heightsIn(current)).left -
    (boundsOf(start, heightsIn(current)).right + sideLabelSpan(start.label))
  );
};

const topOf = (current: Flow, id: string): string => {
  const parent = nodeOf(current, id).parent;
  return parent === undefined ? id : topOf(current, parent);
};

const union = (a: Bounds, b: Bounds): Bounds => ({
  left: Math.min(a.left, b.left),
  top: Math.min(a.top, b.top),
  right: Math.max(a.right, b.right),
  bottom: Math.max(a.bottom, b.bottom),
});

const membersOf = (current: Flow, containerId: string): string[] =>
  current.containers.find(({ id }) => id === containerId)?.nodes ?? [];

const packedRows = (current: Flow, containerId: string) => {
  const boxes = drawnBoxes(current);
  const items = membersOf(current, containerId)
    .map((id) => {
      const node = nodeOf(current, id);
      const drawn = box(boxes, id);
      const isFrame = node.type === "loop";
      return {
        id,
        bounds: isFrame ? union(drawn, bodyFrameBounds(current, node, heightsIn(current))) : drawn,
      };
    })
    .sort((a, b) => a.bounds.top - b.bounds.top);
  const rows: { bottom: number; items: typeof items }[] = [];
  for (const item of items) {
    const last = rows.at(-1);
    if (last !== undefined && item.bounds.top - last.bottom < LAYER_GAP) {
      last.items.push(item);
      last.bottom = Math.max(last.bottom, item.bounds.bottom);
    } else rows.push({ bottom: item.bounds.bottom, items: [item] });
  }
  const rowOf = new Map(rows.flatMap((row, index) => row.items.map(({ id }) => [id, index])));
  const firstOf = rows.map((row) => {
    const leftmost = row.items.reduce((a, b) => (b.bounds.left < a.bounds.left ? b : a));
    return new Set(
      row.items.filter(({ bounds }) => bounds.left < leftmost.bounds.right).map(({ id }) => id),
    );
  });
  return { rows, rowOf, firstOf };
};

const unlevelledBlocks = (current: Flow, containerId: string): string[] => {
  const boxes = drawnBoxes(current);
  const middle = (id: string) => (box(boxes, id).top + box(boxes, id).bottom) / 2;
  const { rows, rowOf } = packedRows(current, containerId);
  const blockOf = new Map<string, string>();
  for (const row of rows) {
    let right = -Infinity;
    let block = "";
    for (const { id, bounds } of [...row.items].sort((a, b) => a.bounds.left - b.bounds.left)) {
      if (bounds.left >= right) block = id;
      blockOf.set(id, block);
      right = Math.max(right, bounds.right);
    }
  }
  const isPlainNode = (id: string) =>
    current.nodes.some((node) => node.id === id && node.type !== "fork" && node.type !== "join");
  const receivers = new Map<string, { from: string; to: string }[]>();
  for (const { from, to, kind } of current.wires) {
    if (kind !== "then" || !isPlainNode(from.node) || !isPlainNode(to.node)) continue;
    const [source, target] = [topOf(current, from.node), topOf(current, to.node)];
    const [sourceBlock, targetBlock] = [blockOf.get(source), blockOf.get(target)];
    if (sourceBlock === undefined || targetBlock === undefined || sourceBlock === targetBlock)
      continue;
    if (rowOf.get(source) !== rowOf.get(target)) continue;
    if (box(boxes, to.node).left <= box(boxes, from.node).left) continue;
    receivers.set(targetBlock, [
      ...(receivers.get(targetBlock) ?? []),
      { from: from.node, to: to.node },
    ]);
  }
  return [...receivers]
    .filter(([, wires]) => !wires.some(({ from, to }) => Math.abs(middle(from) - middle(to)) < 1))
    .map(
      ([block, wires]) => `${block}: ${wires.map(({ from, to }) => `${from} -> ${to}`).join(", ")}`,
    );
};

const backwardOrStrayWires = (current: Flow, containerId: string): string[] => {
  const members = new Set(membersOf(current, containerId));
  const { rowOf, firstOf } = packedRows(current, containerId);
  const boxes = drawnBoxes(current);
  const isNode = (id: string) => current.nodes.some((node) => node.id === id);
  const thenWires = current.wires.filter(({ kind }) => kind === "then");
  const incoming = (id: string) => thenWires.filter(({ to }) => to.node === id).length;
  return thenWires
    .filter(({ from, to }) => isNode(from.node) && isNode(to.node))
    .filter(
      ({ from, to }) =>
        members.has(topOf(current, from.node)) && members.has(topOf(current, to.node)),
    )
    .filter(({ from, to }) => {
      const source = rowOf.get(topOf(current, from.node)) ?? -1;
      const target = rowOf.get(topOf(current, to.node)) ?? -1;
      if (target < source) return true;
      if (target === source) return box(boxes, to.node).left <= box(boxes, from.node).left;
      if (nodeOf(current, from.node).type === "branch" || incoming(to.node) >= 2) return false;
      return target !== source + 1 || !firstOf[target]?.has(topOf(current, to.node));
    })
    .map(({ from, to }) => `${from.node} -> ${to.node}`);
};

const nodeOf = (current: Flow, id: string): Node => {
  const found = current.nodes.find((node) => node.id === id);
  if (found === undefined) throw new Error(`no node ${id}`);
  return found;
};

const positionOf = (current: Flow, id: string) => nodeOf(current, id).position;

const hasSideLabel = (node: Node): boolean => node.type === "trigger" || node.type === "output";

const gapsAlong = (current: Flow, ids: readonly string[]) => {
  const boxes = drawnBoxes(current);
  const rightOf = (id: string): number => {
    const node = nodeOf(current, id);
    const { right } = box(boxes, id);
    return hasSideLabel(node) ? right + sideLabelSpan(node.label) : right;
  };
  return ids.slice(1).map((id, index) => {
    const previous = ids[index] ?? "";
    return { between: `${previous} -> ${id}`, gap: box(boxes, id).left - rightOf(previous) };
  });
};

const expectSpaced = (current: Flow, ids: readonly string[]) => {
  for (const { between, gap } of gapsAlong(current, ids))
    expect(gap, between).toBeGreaterThanOrEqual(LAYER_GAP);
};

const withStartLabel = (source: Flow, label: string): Flow => ({
  ...source,
  nodes: source.nodes.map((node) => (node.id === "start" ? { ...node, label } : node)),
});

const wideCanvas = { width: 4000, height: 1000 };

const parallelSection = () =>
  onMainFlow(
    [agent("a"), fork("F"), agent("b1"), agent("b2"), join("J"), agent("c")],
    [
      thenWire("a", "F"),
      thenWire("F", "b1"),
      thenWire("F", "b2"),
      thenWire("b1", "J"),
      thenWire("b2", "J"),
      thenWire("J", "c"),
    ],
  );

const parallelAndLoop = () =>
  onMainFlow(
    [
      agent("a"),
      fork("F"),
      agent("b1"),
      agent("b2"),
      join("J"),
      loop("L"),
      agent("x", { parent: "L" }),
      agent("y", { parent: "L" }),
      agent("c"),
    ],
    [
      thenWire("a", "F"),
      thenWire("F", "b1"),
      thenWire("F", "b2"),
      thenWire("b1", "J"),
      thenWire("b2", "J"),
      thenWire("J", "x"),
      thenWire("x", "y"),
      thenWire("y", "c"),
    ],
  );

const nestedFrames = () =>
  onMainFlow(
    [
      agent("a"),
      loop("E"),
      agent("e1", { parent: "E" }),
      { ...loop("L"), parent: "E" },
      agent("l1", { parent: "L" }),
      agent("l2", { parent: "L" }),
      agent("b"),
    ],
    [thenWire("a", "e1"), thenWire("e1", "l1"), thenWire("l1", "l2"), thenWire("l2", "b")],
  );

const sessionOnly = (source: Flow): Flow => {
  const inSession = new Set(
    source.nodes
      .filter((node) => flowContainerOf(source, node.id)?.kind === "session")
      .map((node) => node.id),
  );
  return inOneSession(
    source.nodes.filter((node) => inSession.has(node.id)),
    source.wires.filter((wire) => inSession.has(wire.from.node) && inSession.has(wire.to.node)),
  );
};

const sectioned = (forkAfter: readonly number[], branchCount: number) => {
  const nodes: unknown[] = [];
  const wires: unknown[] = [];
  let previous = "";
  const step = (id: string) => {
    nodes.push(agent(id));
    if (previous !== "") wires.push(thenWire(previous, id));
    previous = id;
  };
  for (const [index, id] of steps(30).entries()) {
    step(id);
    if (index === 19) {
      nodes.push(loop("L"), agent("x", { parent: "L" }), agent("y", { parent: "L" }));
      wires.push(thenWire(previous, "x"), thenWire("x", "y"));
      previous = "y";
    }
    if (!forkAfter.includes(index + 1)) continue;
    const [forkId, joinId] = [`F${index + 1}`, `J${index + 1}`];
    nodes.push(fork(forkId), join(joinId));
    wires.push(thenWire(previous, forkId));
    for (const branch of Array.from({ length: branchCount }, (_, b) => `${forkId}b${b + 1}`)) {
      nodes.push(agent(branch));
      wires.push(thenWire(forkId, branch), thenWire(branch, joinId));
    }
    previous = joinId;
  }
  return sessionOnly(onMainFlow(nodes, wires));
};

type Dropped = Parameters<CanvasState["drop"]>[0];

const droppedInSession = (
  types: readonly Dropped[],
  wires: readonly (readonly [string, string])[],
): Flow => {
  const store = createCanvasStore();
  const { left, bottom } = flowContainerBounds(
    store.getState().flow,
    "session-1",
    heightsIn(store.getState().flow),
  );
  for (const [index, type] of types.entries())
    store.getState().drop(type, { x: left + 40 + index * 5, y: bottom - 20 });
  for (const [from, to] of wires)
    if (!store.getState().connect({ node: from, port: "out" }, { node: to, port: "in" }))
      throw new Error(`refused ${from} -> ${to}: ${store.getState().message ?? ""}`);
  return store.getState().flow;
};

const startToAgent = ["trigger-2", "agent-1"] as const;

const forkToAgent = ["fork-1", "agent-2"] as const;

const inSession = (
  shape: string,
  types: readonly Dropped[],
  wires: readonly (readonly [string, string])[],
) => ({ shape, scope: "session-1", flow: () => droppedInSession(types, wires) });

const unfinishedForkAndSpareAgent = inSession(
  "an unfinished Fork and a spare Agent",
  ["fork", "agent", "agent", "agent"],
  [startToAgent, forkToAgent],
);

const unfinishedBars: { shape: string; scope: string; flow: () => Flow }[] = [
  inSession(
    "an unfinished Fork beside an Agent wired from the session Start",
    ["fork", "agent", "agent"],
    [startToAgent, forkToAgent],
  ),
  inSession(
    "an unfinished Fork wired after the Agent the session Start sends to",
    ["fork", "agent", "agent"],
    [startToAgent, forkToAgent, ["agent-1", "fork-1"]],
  ),
  unfinishedForkAndSpareAgent,
  inSession(
    "an unfinished Fork and a Gate",
    ["fork", "agent", "agent", "gate"],
    [startToAgent, forkToAgent, ["gate-1", "agent-1"]],
  ),
  inSession(
    "two unfinished Forks",
    ["fork", "agent", "agent", "fork", "agent"],
    [startToAgent, forkToAgent, ["fork-2", "agent-3"]],
  ),
  inSession(
    "an unfinished Join fed by two Agents",
    ["join", "agent", "agent", "agent"],
    [startToAgent, ["agent-2", "join-1"], ["agent-3", "join-1"]],
  ),
  inSession(
    "an unfinished Fork the session Start also sends to",
    ["agent", "fork", "agent"],
    [startToAgent, ["trigger-2", "fork-1"], ["fork-1", "agent-2"]],
  ),
  inSession(
    "a Fork sending to an unfinished Fork",
    ["agent", "fork", "fork", "agent"],
    [startToAgent, ["fork-1", "fork-2"], ["fork-2", "agent-2"]],
  ),
  inSession(
    "an unfinished Join fed by one Agent off the main flow",
    ["agent", "join", "agent"],
    [startToAgent, ["agent-2", "join-1"]],
  ),
  {
    shape: "an unfinished Fork beside the main flow",
    scope: "workspace-1",
    flow: () => onWorkspaceMainFlow([agent("a"), fork("F"), agent("x")], [thenWire("F", "x")]),
  },
];

const clearWidths = [...canvasWidths, 400];

const firstRowBars: { shape: string; flow: () => Flow }[] = [
  unfinishedForkAndSpareAgent,
  {
    shape: "a complete Parallel section not wired from the session Start",
    flow: () =>
      droppedInSession(
        ["fork", "agent", "agent", "join"],
        [
          ["fork-1", "agent-1"],
          ["fork-1", "agent-2"],
          ["agent-1", "join-1"],
          ["agent-2", "join-1"],
        ],
      ),
  },
];

const firstRowWidths = [320, ...clearWidths];

const barsOverTitles = (current: Flow): string[] => {
  const drawn = drawnBoxes(current);
  return current.containers.flatMap(({ id, nodes }) => {
    const title = frameTitleBox(flowContainerBounds(current, id, heightsIn(current)));
    return current.nodes
      .filter((node) => nodes.includes(node.id) && (node.type === "fork" || node.type === "join"))
      .filter((node) => overlaps(barLabelBox(box(drawn, node.id)), title))
      .map((node) => `${node.id} label over the ${id} title`);
  });
};

const barDepth = (current: Flow, barId: string, frameId: string): number =>
  box(drawnBoxes(current), barId).top -
  flowContainerBounds(current, frameId, heightsIn(current)).top;

const firstRowDepth = BAR_LABEL_RESERVE + FRAME_PADDING + 1;

const noFirstRowBar: {
  shape: string;
  flow: () => Flow;
  layouts: { widths: number[]; positions: Record<string, [number, number]> }[];
}[] = [
  {
    shape: "no bar",
    flow: () => droppedInSession(["agent", "agent"], [startToAgent, ["agent-1", "agent-2"]]),
    layouts: [
      {
        widths: [320],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [265, 222],
          "trigger-2": [222, 338],
          "output-2": [222, 536],
          "trigger-3": [0, 123],
          "output-3": [530, 123],
          "agent-1": [222, 604],
          "agent-2": [222, 802],
        },
      },
      {
        widths: [400],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [506, 24],
          "trigger-2": [339, 140],
          "output-2": [339, 338],
          "trigger-3": [0, 24],
          "output-3": [764, 24],
          "agent-1": [339, 406],
          "agent-2": [339, 604],
        },
      },
      {
        widths: [860, 1000, 1200, 1400, 1600],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [506, 24],
          "trigger-2": [59, 148],
          "output-2": [300, 140],
          "trigger-3": [0, 24],
          "output-3": [764, 24],
          "agent-1": [300, 208],
          "agent-2": [620, 208],
        },
      },
    ],
  },
  {
    shape: "a complete Parallel section below the first row",
    flow: () =>
      droppedInSession(
        ["fork", "agent", "agent", "join"],
        [
          ["trigger-2", "fork-1"],
          ["fork-1", "agent-1"],
          ["fork-1", "agent-2"],
          ["agent-1", "join-1"],
          ["agent-2", "join-1"],
        ],
      ),
    layouts: [
      {
        widths: [320],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [265, 222],
          "trigger-2": [44, 338],
          "output-2": [44, 536],
          "trigger-3": [0, 123],
          "output-3": [530, 123],
          "fork-1": [44, 617],
          "agent-1": [222, 685],
          "agent-2": [222, 617],
          "join-1": [542, 617],
        },
      },
      {
        widths: [400],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [506, 24],
          "trigger-2": [161, 140],
          "output-2": [161, 338],
          "trigger-3": [0, 24],
          "output-3": [764, 24],
          "fork-1": [161, 419],
          "agent-1": [339, 487],
          "agent-2": [339, 419],
          "join-1": [659, 419],
        },
      },
      {
        widths: [860, 1000, 1200, 1400, 1600],
        positions: {
          "trigger-1": [265, 24],
          "output-1": [506, 24],
          "trigger-2": [38, 148],
          "output-2": [284, 140],
          "trigger-3": [0, 24],
          "output-3": [764, 24],
          "fork-1": [284, 221],
          "agent-1": [462, 289],
          "agent-2": [462, 221],
          "join-1": [782, 221],
        },
      },
    ],
  },
];

const firstRowBarsOf = (current: Flow): string[] =>
  current.containers.flatMap(({ id, nodes }) =>
    current.nodes
      .filter((node) => nodes.includes(node.id) && (node.type === "fork" || node.type === "join"))
      .filter((node) => barDepth(current, node.id, id) <= firstRowDepth)
      .map((node) => `${node.id} in ${id}`),
  );

const longBarLabel = "Gather every finding from the security, performance and style reviews";

const withLongBarLabels = (current: Flow): Flow => ({
  ...current,
  nodes: current.nodes.map((node) =>
    node.type === "fork" || node.type === "join" ? { ...node, label: longBarLabel } : node,
  ),
});

const barLabelsOutsideFrames = (current: Flow): string[] => {
  const drawn = drawnBoxes(current);
  return current.containers.flatMap(({ id, nodes }) => {
    const frame = flowContainerBounds(current, id, heightsIn(current));
    return current.nodes
      .filter((node) => nodes.includes(node.id) && (node.type === "fork" || node.type === "join"))
      .filter((node) => {
        const bar = box(drawn, node.id);
        const centre = (bar.left + bar.right) / 2;
        const half = labelTextWidth(node.label, "body") / 2;
        return centre - half < frame.left || centre + half > frame.right;
      })
      .map((node) => `${node.id} label outside ${id}`);
  });
};

const containerIntruders = (current: Flow): string[] => {
  const boxes = drawnBoxes(current);
  return current.containers.flatMap(({ id }) => {
    const frame = flowContainerBounds(current, id, heightsIn(current));
    return current.nodes
      .filter((node) => flowContainerOf(current, node.id)?.id !== id)
      .filter((node) => {
        const drawn = box(boxes, node.id);
        const labelled = labelledBounds(node, heightsIn(current));
        return overlaps({ ...drawn, right: Math.max(drawn.right, labelled.right) }, frame);
      })
      .map((node) => `${node.id} in ${id}`);
  });
};

const parallelBarSessions = (): Flow => {
  const ids = ["session-1", "session-2"];
  const inside = (id: string) => ({
    start: `${id}-start`,
    stop: `${id}-stop`,
    bar: `${id}-fork`,
    agents: [`${id}-a1`, `${id}-a2`, `${id}-a3`],
  });
  return flow(
    [
      trigger("canvas-start"),
      output("canvas-stop"),
      ...ids.flatMap((id) => {
        const { start, stop, bar, agents } = inside(id);
        return [trigger(start), output(stop), fork(bar), ...agents.map((each) => agent(each))];
      }),
    ],
    ids.flatMap((id) => {
      const { start, stop, bar, agents } = inside(id);
      return [
        thenWire(start, stop),
        thenWire(start, agents[0] ?? ""),
        thenWire(bar, agents[1] ?? ""),
        wire("canvas-start", "out", id, "flow-in"),
        wire(id, "flow-out", "canvas-stop", "in"),
      ];
    }),
    flowSettings,
    {
      containers: ids.map((id) => {
        const { start, stop, bar, agents } = inside(id);
        return sessionContainer([start, stop, bar, ...agents], { id });
      }),
    },
  );
};

const frameClashes = (current: Flow): string[] => {
  const frames = current.containers.map(
    ({ id }) => [id, flowContainerBounds(current, id, heightsIn(current))] as const,
  );
  return frames.flatMap(([id, bounds], index) =>
    frames
      .slice(index + 1)
      .filter(([, other]) => overlaps(bounds, other))
      .map(([otherId]) => `${id}/${otherId}`),
  );
};

const noInstructions = { settings: { instructions: "" } };

const captionedColumn = () =>
  onMainFlow(
    [
      fork("F"),
      agent("b1", noInstructions),
      agent("b2", noInstructions),
      agent("b3", noInstructions),
      join("J"),
    ],
    [
      thenWire("F", "b1"),
      thenWire("F", "b2"),
      thenWire("F", "b3"),
      thenWire("b1", "J"),
      thenWire("b2", "J"),
      thenWire("b3", "J"),
    ],
  );

describe("tidyMoves with a grown Branch", () => {
  const eight = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const reviewOptions = ["bug", "feature", "chore", "docs", "test", "perf"];
  const libraries = libraryGiving([
    { name: "kind", type: "enum", options: reviewOptions, mode: "optional", role: "internal" },
  ]);

  const fannedOut = (variable: string, extra: unknown[] = []): Flow => {
    const nodes = [agent("A"), branch("B", variable), agent("P"), agent("Q"), ...extra];
    return flow(
      nodes,
      [thenWire("A", "B"), thenWire("A", "P"), thenWire("A", "Q")],
      {
        ...flowSettings,
        variables: [
          { name: "eight", type: "enum", options: eight, mode: "optional", role: "internal" },
        ],
      },
      { containers: [sessionContainer(nodes.map((node) => (node as { id: string }).id))] },
    );
  };

  const overlapsWith = (current: Flow, id: string, lookup: LibraryLookup) => {
    const boxes = drawnBoxes(current, lookup);
    const own = box(boxes, id);
    return [...boxes]
      .filter(([other, bounds]) => other !== id && overlaps(own, bounds))
      .map(([other]) => other);
  };

  it("lays out the nodes beside an 8-option Branch clear of its grown box", async () => {
    const after = await tidied(fannedOut("eight"), canvas);

    expect(box(drawnBoxes(after), "B").bottom - box(drawnBoxes(after), "B").top).toBe(146);
    expect(overlapsWith(after, "B", unknownLibraries)).toEqual([]);
  });

  it("lays out the nodes beside a Branch on a library's enum Output clear of its grown box", async () => {
    const source = fannedOut("review-kind", [reviewUse("review", { kind: "review-kind" })]);
    const after = await tidied(source, canvas, libraries);

    expect(
      box(drawnBoxes(after, libraries), "B").bottom - box(drawnBoxes(after, libraries), "B").top,
    ).toBe(48 + 14 * (reviewOptions.length - 1));
    expect(overlapsWith(after, "B", libraries)).toEqual([]);
  });
});

describe("tidyMoves with text drawn outside a node", () => {
  const kinds = [
    "bug",
    "performance-regression",
    "documentation",
    "feature",
    "chore",
    "test",
    "build",
    "ci",
  ];
  const wiredKinds = ["bug", "performance-regression", "documentation", "ci"];
  const tagLineHeight = 13 + 2;
  const tagPadding = 10 + 2;
  const portLabelOffset = 3;

  const labelledBranch = (): Flow => {
    const nodes = [agent("A"), branch("B", "kind"), ...wiredKinds.map((kind) => agent(kind))];
    return flow(
      nodes,
      [thenWire("A", "B"), ...wiredKinds.map((kind) => wire("B", kind, kind, "in"))],
      {
        ...flowSettings,
        variables: [
          { name: "kind", type: "enum", options: kinds, mode: "optional", role: "internal" },
        ],
      },
      { containers: [sessionContainer(nodes.map(({ id }) => id))] },
    );
  };

  const centredBox = ({ x, y }: Point, width: number, height: number): Bounds => ({
    left: x - width / 2,
    top: y - height / 2,
    right: x + width / 2,
    bottom: y + height / 2,
  });

  const exitLabels = (current: Flow, id: string): { name: string; bounds: Bounds }[] => {
    const node = nodeOf(current, id);
    if (node.type !== "branch") throw new Error(`${id} is not a Branch`);
    const exits = branchExits(node.settings, current.settings.variables ?? []);
    const stale = staleExits(exits, current.wires, id);
    const { right, top, bottom } = box(drawnBoxes(current), id);
    return rightExits(exits, stale).map((exit) => {
      const width = textSpan(exit);
      const y = (top + bottom) / 2 + rightExitOffset(exits, exit, stale);
      const left = right + portLabelOffset;
      return {
        name: `exit label ${exit}`,
        bounds: centredBox({ x: left + width / 2, y }, width, tagLineHeight),
      };
    });
  };

  const wireTags = (current: Flow, id: string): { name: string; bounds: Bounds }[] => {
    const boxes = drawnBoxes(current);
    const nodes = new Map(current.nodes.map((node) => [node.id, node]));
    return toViewEdges(current).flatMap((edge) => {
      if (edge.source !== id || edge.sourceHandle === undefined) return [];
      const port = edge.sourceHandle;
      const sender = nodes.get(edge.source);
      const receiver = nodes.get(edge.target);
      if (sender === undefined || receiver === undefined) return [];
      const ends = wireEnds(
        sender,
        receiver,
        port,
        box(boxes, sender.id),
        box(boxes, receiver.id),
        current.settings.variables ?? [],
        current.wires,
      );
      const at =
        edge.data !== undefined && "points" in edge.data
          ? labelPoint(edge.data.points)
          : { x: (ends.source.x + ends.target.x) / 2, y: (ends.source.y + ends.target.y) / 2 };
      return [
        {
          name: `wire tag ${port}`,
          bounds: centredBox(at, textSpan(port) + tagPadding, tagLineHeight),
        },
      ];
    });
  };

  const tagClashes = (current: Flow, id: string): string[] => {
    const covered = [
      ...exitLabels(current, id),
      ...[...drawnBoxes(current)].map(([name, bounds]) => ({ name, bounds })),
    ];
    return wireTags(current, id).flatMap((tag) =>
      covered
        .filter(({ bounds }) => overlaps(tag.bounds, bounds))
        .map(({ name }) => `${tag.name}/${name}`),
    );
  };

  it("leaves room right of a Branch for each wire tag to clear every exit label and node", async () => {
    const source = labelledBranch();
    const first = await tidied(source);
    expect(wireTags(first, "B").map(({ name }) => name)).toEqual(
      wiredKinds.map((kind) => `wire tag ${kind}`),
    );

    expect(tagClashes(first, "B")).toEqual([]);
    expect(await tidyMoves(first, canvas, unknownLibraries)).toEqual([]);
  });

  const shortInstructions = { settings: { instructions: "Fix it." } };

  const longCaption = "Instructions need at least 200 characters.";

  const wrappedCaptionHeight = 4 + 2 * 14.85;

  const shortColumn = () =>
    onMainFlow(
      [
        fork("F"),
        agent("b1", shortInstructions),
        agent("b2", shortInstructions),
        agent("b3", shortInstructions),
        join("J"),
      ],
      [
        thenWire("F", "b1"),
        thenWire("F", "b2"),
        thenWire("F", "b3"),
        thenWire("b1", "J"),
        thenWire("b2", "J"),
        thenWire("b3", "J"),
      ],
    );

  it.each(canvasWidths)(
    "leaves the two-line caption of each Agent in a column clear of the Agent below in a %i px canvas",
    async (width) => {
      const source = shortColumn();
      expect(selectNodeIssues(source)).toEqual({
        b1: [longCaption],
        b2: [longCaption],
        b3: [longCaption],
      });

      const after = await tidied(source, { ...canvas, width });

      const column = ["b1", "b2", "b3"]
        .map((id) => box(drawnBoxes(after), id))
        .sort((a, b) => a.top - b.top);
      expect(new Set(column.map(({ left }) => left)).size).toBe(1);
      const gaps = column.slice(1).map((below, index) => below.top - (column[index]?.bottom ?? 0));
      for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(wrappedCaptionHeight);
    },
  );
});

describe("tidyMoves", () => {
  it("leaves no two drawn nodes overlapping and no node inside a frame it is not in", async () => {
    const source = parallelAndLoop();
    expect(overlappingPairs(source)).not.toEqual([]);

    const after = await tidied(source);

    expect(overlappingPairs(after)).toEqual([]);
    expect(frameIntruders(after)).toEqual([]);
  });

  it("keeps a chain in flow order, each step right of the previous one or on a later row", async () => {
    const after = await tidied(
      onMainFlow([agent("A"), agent("B"), agent("C")], [thenWire("A", "B"), thenWire("B", "C")]),
    );

    const order = ["start", "A", "B", "C", "stop"];
    for (const [index, id] of order.slice(1).entries()) {
      const previous = boundsOf(nodeOf(after, order[index] ?? ""), heightsIn(after));
      const current = boundsOf(nodeOf(after, id), heightsIn(after));
      expect(current.left >= previous.right || current.top >= previous.bottom).toBe(true);
    }
  });

  it("spaces Start, each agent and Stop at least LAYER_GAP apart, counting Start's and Stop's side labels in their width", async () => {
    const after = await tidied(onMainFlow([agent("a"), agent("b")], [thenWire("a", "b")]));

    expectSpaced(after, ["start", "a", "b", "stop"]);
  });

  it("spaces the nodes of a Parallel section at least LAYER_GAP apart", async () => {
    const after = await tidied(parallelSection(), wideCanvas);

    expectSpaced(after, ["start", "a", "F", "b1", "J", "c", "stop"]);
    expectSpaced(after, ["F", "b2", "J"]);
  });

  it("lays a complete Parallel section whose nodes show no caption out with room for its bar labels under the session title", async () => {
    const source = parallelSection();
    expect(selectNodeIssues(source)).toEqual({});

    const moves = await tidyMoves(source, wideCanvas, unknownLibraries);

    expect(Object.fromEntries(moves.map(({ id, to }) => [id, to]))).toEqual({
      start: { x: 24, y: 181 },
      a: { x: 265, y: 181 },
      F: { x: 590, y: 162 },
      b1: { x: 768, y: 230 },
      b2: { x: 768, y: 162 },
      J: { x: 1088, y: 162 },
      c: { x: 1271, y: 181 },
      stop: { x: 1591, y: 181 },
      "workspace-1-start": { x: 607, y: 24 },
      "workspace-1-stop": { x: 932, y: 24 },
      "canvas-start": { x: 293, y: 24 },
      "canvas-stop": { x: 1274, y: 24 },
    });
  });

  it("spaces the body of a Loop frame at least LAYER_GAP apart", async () => {
    const container = loop("L");
    const after = await tidied(
      onMainFlow(
        [agent("a"), container, agent("x", { parent: "L" }), agent("y", { parent: "L" })],
        [thenWire("a", "x"), thenWire("x", "y")],
      ),
    );

    expectSpaced(after, ["x", "y"]);
  });

  it("pushes the node after Start further right when Start's label is longer", async () => {
    const source = onMainFlow([agent("a")], []);

    const short = await tidied(withStartLabel(source, "go"));
    const long = await tidied(withStartLabel(source, "When the nightly report is due"));

    expect(positionOf(long, "a").x - positionOf(long, "start").x).toBeGreaterThan(
      positionOf(short, "a").x - positionOf(short, "start").x,
    );
  });

  it("keeps the four-agent chain an assistant ask adds on one row in a 1180 px canvas", async () => {
    const ids = ["p1", "agent-1", "agent-2", "agent-3"];
    const labels: Record<string, string> = {
      "agent-1": "Lint",
      "agent-2": "Tests",
      "agent-3": "Docs",
    };
    const source = inOneSession(
      ids.map((id) => ({ ...agent(id), label: labels[id] ?? id })),
      ids.slice(1).map((id, index) => thenWire(ids[index] ?? "", id)),
    );

    const after = await tidied(source, { width: 1180, height: 840 });

    expect(rowsOf(after, ids)).toBe(1);
  });

  it("keeps nodes added outside every container, wired after a member, in flow order on one row", async () => {
    const ids = ["p1", "agent-1", "agent-2", "agent-3"];
    const seeded = flow([agent("p1")], []);
    const source: Flow = {
      ...seeded,
      nodes: [...seeded.nodes, ...ids.slice(1).map((id) => agent(id) as Node)],
      wires: [
        ...seeded.wires,
        ...ids.slice(1).map((id, index) => thenWire(ids[index] ?? "", id) as Flow["wires"][number]),
      ],
    };

    const after = await tidied(source, { width: 1180, height: 840 });

    expect(rowsOf(after, ids)).toBe(1);
    for (const [index, id] of ids.slice(1).entries())
      expect(positionOf(after, id).x).toBeGreaterThan(positionOf(after, ids[index] ?? "").x);
  });

  it("wraps a 30-step chain into several rows that fit a 1600 x 1000 canvas", async () => {
    const ids = steps(30);

    const after = await tidied(chain(ids));

    expect(span(after)).toBeLessThanOrEqual(canvas.width);
    expect(rowsOf(after, ids)).toBeGreaterThan(1);
  });

  it("wraps a chain made only of empty Loop frames into several rows", async () => {
    const ids = steps(6);
    const source = inOneSession(
      ids.map((id) => loop(id)),
      ids.slice(1).map((id, index) => thenWire(ids[index] ?? "", id)),
    );

    const after = await tidied(source, { width: 600, height: 1000 });

    expect(rowsOf(after, ids)).toBeGreaterThan(1);
  });

  it("keeps a 3-step chain on one row", async () => {
    const ids = steps(3);

    const after = await tidied(chain(ids));

    expect(rowsOf(after, ids)).toBe(1);
  });

  it("never wraps a long flow inside its Parallel section", async () => {
    const before = steps(12);
    const after = steps(24).slice(12);
    const source = chain([...before, ...after]);
    const withParallel = inOneSession(
      [...source.nodes, fork("F"), agent("p1"), agent("p2"), join("J")],
      [
        ...source.wires.filter((wire) => wire.from.node !== "s12"),
        thenWire("s12", "F"),
        thenWire("F", "p1"),
        thenWire("F", "p2"),
        thenWire("p1", "J"),
        thenWire("p2", "J"),
        thenWire("J", "s13"),
      ],
    );

    const laid = await tidied(withParallel);
    const boxes = drawnBoxes(laid);

    expect(rowsOf(laid, [...before, ...after])).toBeGreaterThan(1);
    expect(span(laid)).toBeLessThanOrEqual(canvas.width);
    for (const branch of ["p1", "p2"]) {
      expect(box(boxes, branch).left).toBeGreaterThanOrEqual(box(boxes, "F").right);
      expect(box(boxes, branch).right).toBeLessThanOrEqual(box(boxes, "J").left);
    }
  });

  it.each([
    { forkAfter: [6, 14, 24], branchCount: 2 },
    { forkAfter: [8, 22], branchCount: 3 },
    { forkAfter: [5, 15, 25], branchCount: 3 },
  ])(
    "wraps a 30-step chain with Parallel sections after $forkAfter ($branchCount branches) and a Loop into rows within 1600 px, each section on one row",
    async ({ forkAfter, branchCount }) => {
      const laid = await tidied(sectioned(forkAfter, branchCount));
      const boxes = drawnBoxes(laid);

      expect(rowsOf(laid, steps(30))).toBeGreaterThan(1);
      expect(span(laid)).toBeLessThanOrEqual(canvas.width);
      expect(overlappingPairs(laid)).toEqual([]);
      expect(frameIntruders(laid)).toEqual([]);
      for (const at of forkAfter) {
        for (const branch of Array.from({ length: branchCount }, (_, b) => `F${at}b${b + 1}`)) {
          expect(box(boxes, branch).left).toBeGreaterThanOrEqual(box(boxes, `F${at}`).right);
          expect(box(boxes, branch).right).toBeLessThanOrEqual(box(boxes, `J${at}`).left);
        }
      }
    },
  );

  it("puts nested frames' body nodes inside both frames", async () => {
    const after = await tidied(nestedFrames());

    expect(overlappingPairs(after)).toEqual([]);
    expect(frameIntruders(after)).toEqual([]);
    const outer = bodyFrameBounds(after, nodeOf(after, "E"), heightsIn(after));
    const inner = bodyFrameBounds(after, nodeOf(after, "L"), heightsIn(after));
    expect(overlaps(inner, outer)).toBe(true);
    for (const id of ["l1", "l2"]) {
      const body = boundsOf(nodeOf(after, id), heightsIn(after));
      expect(body.left).toBeGreaterThanOrEqual(outer.left);
      expect(body.top).toBeGreaterThanOrEqual(outer.top);
    }
  });

  it("leaves no two container frames overlapping", async () => {
    const source = parallelAndLoop();
    expect(frameClashes(source)).not.toEqual([]);

    const after = await tidied(source);

    expect(frameClashes(after)).toEqual([]);
  });

  it("lays the canvas Start out left of the workspace's frame and the canvas Stop right of it", async () => {
    const after = await tidied(parallelAndLoop());
    const frame = flowContainerBounds(after, "workspace-1", heightsIn(after));
    const start = nodeOf(after, "canvas-start");

    expect(boundsOf(start, heightsIn(after)).right + sideLabelSpan(start.label)).toBeLessThan(
      frame.left,
    );
    expect(positionOf(after, "canvas-stop").x).toBeGreaterThan(frame.right);
  });

  it("puts the canvas Start, side label included, left of a session library's wrapped frame", async () => {
    expect(startGap(await tidied(featureLibrary), "session-1")).toBeGreaterThan(0);
  });

  it("puts the canvas Stop right of a session library's wrapped frame", async () => {
    const after = await tidied(featureLibrary);

    expect(positionOf(after, "canvas-stop").x).toBeGreaterThan(
      flowContainerBounds(after, "session-1", heightsIn(after)).right,
    );
  });

  it.each([4, 5])(
    "keeps the canvas Start left and the canvas Stop right of a %i-agent session library that fits the canvas",
    async (count) => {
      const ids = steps(count);

      const after = await tidied(
        sessionLibrary(
          ids.map((id) => agent(id)),
          thenChain(ids),
        ),
      );

      expect(startGap(after, "session-1")).toBeGreaterThan(0);
      expect(positionOf(after, "canvas-stop").x).toBeGreaterThan(
        flowContainerBounds(after, "session-1", heightsIn(after)).right,
      );
    },
  );

  it.each([1400, 1600])(
    "fits a wrapped session library's frame within a %i px canvas",
    async (width) => {
      const after = await tidied(featureLibrary, { ...canvas, width });
      const frame = flowContainerBounds(after, "session-1", heightsIn(after));

      expect(frame.right - frame.left).toBeLessThanOrEqual(width);
    },
  );

  it.each(canvasWidths)(
    "lays a wrapped frame's rows out so every then-wire reads forward in a %i px canvas",
    async (width) => {
      const after = await tidied(featureLibrary, { ...canvas, width });

      expect(backwardOrStrayWires(after, "session-1")).toEqual([]);
    },
  );

  it.each(canvasWidths)(
    "keeps the inner Stop level with the Branch that sends to it in a %i px canvas",
    async (width) => {
      const boxes = drawnBoxes(await tidied(featureLibrary, { ...canvas, width }));
      const middle = (id: string) => (box(boxes, id).top + box(boxes, id).bottom) / 2;

      expect(middle("stop")).toBe(middle("b2"));
    },
  );

  it.each(canvasWidths)(
    "lines each block in a packed row up with the node that sends to it in a %i px canvas",
    async (width) => {
      expect(
        unlevelledBlocks(await tidied(featureLibrary, { ...canvas, width }), "session-1"),
      ).toEqual([]);
    },
  );

  it.each(canvasWidths)(
    "lets no two node boxes overlap in a wrapped session library in a %i px canvas",
    async (width) => {
      const after = await tidied(featureLibrary, { ...canvas, width });

      expect(overlappingPairs(after)).toEqual([]);
      expect(frameIntruders(after)).toEqual([]);
    },
  );

  it("returns no moves when a wrapped session library is already tidy", async () => {
    expect(await tidyMoves(await tidied(featureLibrary), canvas, unknownLibraries)).toEqual([]);
  });

  it("still wraps a frameless chain wider than the canvas into rows that fit it", async () => {
    const ids = steps(30);

    const after = await tidied(
      bareFlow(
        ids.map((id) => agent(id)),
        thenChain(ids),
      ),
    );

    expect(span(after)).toBeLessThanOrEqual(canvas.width);
    expect(rowsOf(after, ids)).toBeGreaterThan(1);
  });

  it("wraps six chained session frames that each fit the canvas onto more than one row", async () => {
    const firstAgents = steps(6).map((_, index) => `session-${index + 1}-s1`);

    const after = await tidied(chainedSessions([4, 4, 4, 4, 4, 4]));

    expect(rowsOf(after, firstAgents)).toBeGreaterThan(1);
  });

  it("wraps chained session frames onto more than one row when one of them is packed", async () => {
    const sizes = [15, 4, 4, 4, 4];
    const firstAgentsOfEqualFrames = sizes.slice(1).map((_, index) => `session-${index + 2}-s1`);

    const after = await tidied(chainedSessions(sizes));

    expect(rowsOf(after, firstAgentsOfEqualFrames)).toBeGreaterThan(1);
  });

  it.each([
    {
      frame: "a 3-agent workspace",
      container: workspaceContainer(steps(3)),
      tail: [output("canvas-stop")],
    },
    { frame: "a 15-agent session", container: sessionContainer(steps(15)), tail: [] },
  ])(
    "wraps root items after a one-frame canvas onto more than one row: $frame",
    async ({ container, tail }) => {
      const libraries = steps(8).map((id) => `lib-${id}`);

      const after = await tidied(frameThenLibraries(container, libraries, tail));

      expect(rowsOf(after, libraries)).toBeGreaterThan(1);
    },
  );

  it("keeps a session that fits the canvas on one row when the canvas path is wider than the canvas", async () => {
    const source = flow(
      [
        { ...trigger("start"), label: "When the report is due" },
        { ...agent("a"), label: "Write" },
        { ...output("stop"), label: "Report summary" },
      ],
      [thenWire("start", "a"), thenWire("a", "stop")],
    );

    const after = await tidied(source, { width: 1000, height: 700 });

    expect(rowsOf(after, ["start", "a", "stop"])).toBe(1);
    expect(rowsOf(after, ["workspace-1-start", "workspace-1-stop"])).toBe(1);
  });

  it("never moves a note and never sets a parent", async () => {
    const source: Flow = {
      ...parallelAndLoop(),
      notes: [
        { id: "n1", text: "hi", position: { x: 0, y: 0 }, size: { width: 200, height: 100 } },
      ],
    };

    const moves: Move[] = await tidyMoves(source, canvas, unknownLibraries);

    expect(moves.length).toBeGreaterThan(0);
    expect(moves.map(({ id }) => id)).not.toContain("n1");
    expect(moves.filter((move) => move.parent !== undefined)).toEqual([]);
  });

  it("returns no moves for a flow it already tidied", async () => {
    const after = await tidied(parallelAndLoop());

    expect(await tidyMoves(after, canvas, unknownLibraries)).toEqual([]);
  });

  it("returns no moves for an empty flow", async () => {
    expect(await tidyMoves(inOneSession([], []), canvas, unknownLibraries)).toEqual([]);
  });

  it.each(clearWidths.flatMap((width) => unfinishedBars.map((bars) => ({ ...bars, width }))))(
    "leaves every node, side label and caption clear in a frame with $shape in a $width px canvas",
    async ({ scope, flow: shape, width }) => {
      const after = await tidied(shape(), { ...canvas, width });

      expect(clearancePairs(after, scope)).toEqual([]);
    },
  );

  it.each(firstRowWidths.flatMap((width) => firstRowBars.map((bars) => ({ ...bars, width }))))(
    "keeps the bar labels of $shape in a frame's first row clear of the frame title in a $width px canvas",
    async ({ shape, flow: make, width }) => {
      const after = await tidied(make(), { ...canvas, width });

      expect(barDepth(after, "fork-1", "session-1")).toBeLessThanOrEqual(firstRowDepth);
      expect(barsOverTitles(after), `${shape} at ${width} px`).toEqual([]);
    },
  );

  it.each(
    noFirstRowBar.flatMap(({ shape, flow: make, layouts }) =>
      layouts.flatMap(({ widths, positions }) =>
        widths.map((width) => ({ shape, make, positions, width })),
      ),
    ),
  )(
    "lays a session with $shape out where it always has in a $width px canvas",
    async ({ make, positions, width }) => {
      const after = await tidied(make(), { ...canvas, width });

      expect(firstRowBarsOf(after)).toEqual([]);
      expect(
        Object.fromEntries(after.nodes.map(({ id, position }) => [id, [position.x, position.y]])),
      ).toEqual(positions);
    },
  );

  it.each(firstRowWidths)(
    "leaves two side-by-side sessions with a first-row bar clear of each other in a %i px canvas",
    async (width) => {
      const after = await tidied(parallelBarSessions(), { ...canvas, width });

      for (const id of ["session-1", "session-2"])
        expect(barDepth(after, `${id}-fork`, id)).toBeLessThanOrEqual(firstRowDepth);
      expect(frameClashes(after)).toEqual([]);
      expect(barsOverTitles(after)).toEqual([]);
    },
  );

  it.each(firstRowWidths.flatMap((width) => firstRowBars.map((bars) => ({ ...bars, width }))))(
    "keeps the long bar labels of $shape inside their frame in a $width px canvas",
    async ({ shape, flow: make, width }) => {
      const after = await tidied(withLongBarLabels(make()), { ...canvas, width });

      expect(barLabelsOutsideFrames(after), `${shape} at ${width} px`).toEqual([]);
      expect(frameClashes(after)).toEqual([]);
      expect(containerIntruders(after)).toEqual([]);
      expect(await tidyMoves(after, { ...canvas, width }, unknownLibraries)).toEqual([]);
    },
  );

  it.each(firstRowWidths)(
    "leaves two side-by-side sessions with long bar labels clear of each other in a %i px canvas",
    async (width) => {
      const after = await tidied(withLongBarLabels(parallelBarSessions()), { ...canvas, width });

      expect(barLabelsOutsideFrames(after)).toEqual([]);
      expect(frameClashes(after)).toEqual([]);
      expect(containerIntruders(after)).toEqual([]);
    },
  );

  it.each(canvasWidths)(
    "leaves a session clear when an unfinished Fork shares a branch with a complete Parallel section in a %i px canvas",
    async (width) => {
      const source = droppedInSession(
        ["fork", "agent", "agent", "join", "fork", "agent"],
        [
          ["trigger-2", "fork-1"],
          ["fork-1", "agent-1"],
          ["fork-1", "agent-2"],
          ["agent-1", "join-1"],
          ["agent-2", "join-1"],
          ["fork-2", "agent-1"],
          ["fork-2", "agent-3"],
        ],
      );

      const after = await tidied(source, { ...canvas, width });

      expect(clearancePairs(after, "session-1")).toEqual([]);
    },
  );

  it.each(canvasWidths)(
    "leaves the one-line caption of each Agent in a column clear of the Agent below in a %i px canvas",
    async (width) => {
      const source = captionedColumn();
      const caption = ["Write what the agent should do."];
      expect(selectNodeIssues(source)).toEqual({ b1: caption, b2: caption, b3: caption });

      const after = await tidied(source, { ...canvas, width });

      const columns = new Set(
        after.nodes.filter(({ id }) => id.startsWith("b")).map(({ position }) => position.x),
      );
      expect(columns.size).toBe(1);
      expect(clearancePairs(after, "session-1")).toEqual([]);
    },
  );

  it("lays out 300 nodes in under 500 ms", async () => {
    await tidyMoves(chain(steps(3)), canvas, unknownLibraries);
    const large = chain(steps(300));

    const started = performance.now();
    await tidyMoves(large, canvas, unknownLibraries);

    expect(performance.now() - started).toBeLessThan(500);
  });
});
