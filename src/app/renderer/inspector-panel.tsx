import { useStore } from "zustand";
import type { StoreApi } from "zustand/vanilla";
import type { Actions } from "./actions.js";
import type { BranchState } from "./branch-store.js";
import type { CanvasState } from "./canvas/store.js";
import { Inspector, type RunLabels } from "./inspector/inspector.js";
import { PanelToggle } from "./panel-toggle.js";
import { ResizeHandle } from "./resize-handle.js";
import { selectInspectorOpen, type ShellState } from "./shell-store.js";
import { controlTestIds } from "./test-ids.js";

export function InspectorPanel({
  shell,
  canvas,
  labels,
  branches,
  actions,
}: {
  shell: StoreApi<ShellState>;
  canvas?: StoreApi<CanvasState> | undefined;
  labels: RunLabels;
  branches?: StoreApi<BranchState> | undefined;
  actions?: Pick<Actions, "openBlueprint"> | undefined;
}) {
  const inspectorShown = useStore(shell, (state) => state.inspectorShown);
  if (!selectInspectorOpen({ inspectorShown })) return null;
  return (
    <>
      <ResizeHandle
        panel="inspector"
        label="Drag to resize the inspector"
        testId={controlTestIds.inspectorResize}
        shell={shell}
      />
      <div className="fd-inspector">
        <div className="fd-panel-head">
          <PanelToggle
            side="right"
            label="Hide inspector"
            testId={controlTestIds.inspectorHide}
            shell={shell}
            onClick={() => shell.getState().toggleInspector()}
          />
          <h2 className="fd-panel-title">Inspector</h2>
        </div>
        <Inspector
          canvas={canvas}
          labels={labels}
          shell={shell}
          branches={branches}
          actions={actions}
        />
      </div>
    </>
  );
}
