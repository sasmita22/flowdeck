import type { CSSProperties, ReactNode } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { Actions } from "../actions.js";
import type { BranchState } from "../branch-store.js";
import { selectSelectedNode, type CanvasState } from "../canvas/store.js";
import { useShownWidth } from "../resize-handle.js";
import type { ShellState } from "../shell-store.js";
import { LibrarySettings } from "./library-settings.js";
import { NodeSettingsSection } from "./node-settings.js";
import { BlueprintSettingsSection } from "./blueprint-settings.js";
import { ContainerSettings } from "./container-settings.js";

export type RunLabels = {
  sessionName: string;
  nodes: readonly { id: string; label: string }[];
};

export const runNodeLabel = (labels: RunLabels, nodeId?: string): string => {
  if (nodeId === undefined) return "Build";
  return labels.nodes.find((node) => node.id === nodeId)?.label ?? nodeId;
};

const rowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: 8,
  minWidth: 0,
  overflow: "hidden",
  whiteSpace: "nowrap",
  fontSize: "var(--fs-sm)",
  padding: "2px 0",
};

const headingStyle: CSSProperties = { fontSize: "var(--fs-md)", margin: "12px 0 4px" };

function NodeRow({ nodeId, label }: { nodeId: string; label: string }) {
  return (
    <li data-testid={`inspector-node-${nodeId}`}>
      <div style={rowStyle}>
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
      </div>
    </li>
  );
}

function IdleRun({ labels }: { labels: RunLabels }) {
  const { sessionName, nodes } = labels;
  const runStatus = "idle";
  return (
    <>
      <h2 style={headingStyle}>Session</h2>
      <div
        data-testid="inspector-session"
        data-status={runStatus}
        style={{ ...rowStyle, flexShrink: 0 }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{sessionName}</span>
        <span>{runStatus}</span>
      </div>
      <h2 style={headingStyle}>Nodes</h2>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, minWidth: 0 }}>
        {nodes.map((node) => (
          <NodeRow key={node.id} nodeId={node.id} label={node.label} />
        ))}
      </ul>
    </>
  );
}

const selectedFlowContainer = ({ flow, selection }: Pick<CanvasState, "flow" | "selection">) =>
  selection.length === 1 ? flow.containers.find(({ id }) => id === selection[0]) : undefined;

function CanvasSettings({
  canvas,
  shell,
  branches,
  actions,
  children,
}: {
  canvas: StoreApi<CanvasState>;
  shell: StoreApi<ShellState>;
  branches: StoreApi<BranchState> | undefined;
  actions: Pick<Actions, "openBlueprint"> | undefined;
  children: ReactNode;
}) {
  const sessionSettingsOpen = useStore(shell, (state) => state.sessionSettingsOpen);
  const nodeSelected = useStore(canvas, (state) => selectSelectedNode(state) !== null);
  const libraryNodeSelected = useStore(
    canvas,
    (state) => selectSelectedNode(state)?.type === "library",
  );
  const container = useStore(canvas, selectedFlowContainer);
  if (sessionSettingsOpen) {
    return (
      <>
        <h2 style={headingStyle}>Blueprint settings</h2>
        <BlueprintSettingsSection canvas={canvas} actions={actions} />
      </>
    );
  }
  if (container !== undefined) {
    return (
      <>
        <h2 style={headingStyle}>{container.kind === "workspace" ? "Workspace" : "Session"}</h2>
        <ContainerSettings canvas={canvas} containerId={container.id} branches={branches} />
      </>
    );
  }
  if (libraryNodeSelected) return <LibrarySettings canvas={canvas} branches={branches} />;
  if (nodeSelected) return <NodeSettingsSection canvas={canvas} />;
  return children;
}

export function Inspector({
  canvas,
  labels,
  shell,
  branches,
  actions,
}: {
  canvas?: StoreApi<CanvasState> | undefined;
  labels: RunLabels;
  shell: StoreApi<ShellState>;
  branches?: StoreApi<BranchState> | undefined;
  actions?: Pick<Actions, "openBlueprint"> | undefined;
}) {
  const width = useShownWidth(shell, "inspector");
  const runBody = <IdleRun labels={labels} />;
  return (
    <aside
      data-testid="inspector"
      style={{
        width,
        flexShrink: 0,
        minWidth: 0,
        maxHeight: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "auto",
        fontSize: "var(--fs-sm)",
      }}
    >
      {canvas === undefined ? (
        runBody
      ) : (
        <CanvasSettings canvas={canvas} shell={shell} branches={branches} actions={actions}>
          {runBody}
        </CanvasSettings>
      )}
    </aside>
  );
}
