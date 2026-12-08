import { createContext, useContext } from "react";
import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import { CAPTION_GAP, CAPTION_LINE_HEIGHT, labelFonts } from "./frames.js";
import { issueSummary } from "./status-look.js";
import { unknownLibraries } from "../../../core/flow/libraries.js";
import { newCanvasFlow, selectNodeIssues, type CanvasState } from "./store.js";

export const CanvasStoreContext = createContext<StoreApi<CanvasState> | null>(null);

const emptyFlow = newCanvasFlow();

const emptyState: Pick<CanvasState, "flow" | "libraries"> = {
  flow: emptyFlow,
  libraries: unknownLibraries,
};

export const emptyCanvasStore: StoreApi<Pick<CanvasState, "flow" | "libraries">> = {
  getState: () => emptyState,
  getInitialState: () => emptyState,
  setState: () => undefined,
  subscribe: () => () => undefined,
};

export function NodeIssueMarker({ nodeId, width }: { nodeId: string; width: number }) {
  const store = useContext(CanvasStoreContext);
  const issues = useStore(
    store ?? emptyCanvasStore,
    (state) => selectNodeIssues(state.flow, state.libraries)[nodeId],
  );
  if (issues === undefined) return null;
  const { text, title } = issueSummary(issues);
  return (
    <span
      data-testid={`node-issue-${nodeId}`}
      title={title}
      style={{
        position: "absolute",
        top: "100%",
        left: 0,
        width,
        marginTop: CAPTION_GAP,
        color: "var(--warn)",
        font: labelFonts.caption,
        lineHeight: `${CAPTION_LINE_HEIGHT}px`,
      }}
    >
      {text}
    </span>
  );
}
