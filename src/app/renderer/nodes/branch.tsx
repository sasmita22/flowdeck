import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { useContext } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { hostVariables } from "../../../core/flow/libraries.js";
import {
  branchHeight,
  leavesBottom,
  rightExitOffset,
  rightExits,
  staleExits,
} from "../../../core/flow/wire-router.js";
import { ports } from "../../../core/nodes/branch/ports.js";
import { portsOf } from "../../../core/nodes/registry.js";
import { nodeWidth } from "../canvas/frames.js";
import { CanvasStoreContext, emptyCanvasStore } from "../canvas/status.js";
import { branchPortTestIds } from "../test-ids.js";
import { nodeLook } from "./look.js";
import { nodeOutline } from "./outlines.js";
import { Label, NodeShape, TagPill, type ShapeNode } from "./shape.js";

type BranchViewNode = Node<ShapeNode["data"] & { sub?: string; backdrop?: string }>;

export function BranchNode({ id, data, selected }: NodeProps<BranchViewNode>) {
  const store = useContext(CanvasStoreContext) ?? emptyCanvasStore;
  const exits = useStore(
    store,
    useShallow((state) => {
      const node = state.flow.nodes.find((candidate) => candidate.id === id);
      const found =
        node?.type === "branch"
          ? portsOf(node, { variables: hostVariables(state.flow, state.libraries) })
          : ports;
      return found.filter(({ direction }) => direction === "out").map(({ name }) => name);
    }),
  );
  const stale = useStore(
    store,
    useShallow((state) => staleExits(exits, state.flow.wires, id)),
  );
  const height = branchHeight(rightExits(exits, stale).length);
  const shift = (height - nodeLook("branch").box.height) / 2;
  return (
    <NodeShape
      id={id}
      type="branch"
      selected={selected}
      highlighted={data.highlighted}
      ignored={data.ignored}
      width={nodeWidth({ type: "branch", label: data.label ?? "", sub: data.sub })}
      height={height}
      handles={[
        <Handle
          key={ports[0].name}
          id={ports[0].name}
          type="target"
          position={Position.Left}
          data-testid={branchPortTestIds.port(id, ports[0].name)}
        />,
        ...[...exits, ...stale].map((exit) => {
          const bottom = leavesBottom(exits, exit);
          const offset = rightExitOffset(exits, exit, stale);
          return (
            <Handle
              key={exit}
              id={exit}
              type="source"
              position={bottom ? Position.Bottom : Position.Right}
              style={bottom ? undefined : { top: `calc(50% + ${offset}px)` }}
              data-testid={branchPortTestIds.port(id, exit)}
            >
              <span
                className={`fd-port-label ${bottom ? "fd-port-label-bottom" : "fd-port-label-right"}${stale.includes(exit) ? " fd-port-label-stale" : ""}`}
                data-testid={branchPortTestIds.label(id, exit)}
                style={bottom ? undefined : { background: data.backdrop }}
              >
                {exit}
              </span>
            </Handle>
          );
        }),
      ]}
    >
      <g transform={shift === 0 ? undefined : `translate(0 ${shift})`}>
        <TagPill type="branch" />
        <Label type="branch" text={data.label} />
        <text
          x={nodeOutline("branch").padL}
          y={39}
          fill="var(--muted)"
          style={{ font: "400 11px var(--f-body)" }}
        >
          {data.sub}
        </text>
      </g>
    </NodeShape>
  );
}
