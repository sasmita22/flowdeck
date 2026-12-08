import type { FlowContainer, NodeType } from "../../core/flow/schema.js";

export const paletteTestId = (type: NodeType | FlowContainer["kind"] | "note") =>
  `palette-${type}` as const;

export const controlTestIds = {
  save: "canvas-save",
  build: "canvas-build",
  back: "nav-back",
  title: "flow-title",
  more: "menu-more",
  menuBuildsLive: "menu-builds-live",
  menuRunsLive: "menu-runs-live",
  sessionSettings: "session-settings-open",
  terminalOpen: "terminal-open",
  terminalClose: "menu-terminal-close",
  sidebarHide: "sidebar-hide",
  sidebarShow: "sidebar-show",
  inspectorHide: "inspector-hide",
  inspectorShow: "inspector-show",
  sidebarResize: "sidebar-resize",
  inspectorResize: "inspector-resize",
  undo: "canvas-undo",
  redo: "canvas-redo",
  delete: "canvas-delete",
  zoomIn: "canvas-zoom-in",
  zoomOut: "canvas-zoom-out",
  fit: "canvas-fit",
  search: "palette-search",
  buildStop: "build-progress-stop",
  buildModel: "build-model",
  nodeMenuDuplicate: "node-menu-duplicate",
  nodeMenuFrameOnly: "node-menu-frame-only",
  blueprintTerminalToggle: "blueprint-terminal-toggle",
  blueprintTerminalMinimize: "blueprint-terminal-minimize",
  blueprintTerminalClose: "blueprint-terminal-close",
  tidy: "canvas-tidy",
  blueprintSettings: "blueprint-settings",
} as const;

export type VariableField = "name" | "type" | "options" | "mode" | "default";

export const blueprintVariableTestIds = {
  list: "settings-variables",
  add: "settings-variables-add",
  field: (index: number, field: VariableField) => `settings-variables-${index}-${field}`,
  remove: (index: number) => `settings-variables-${index}-remove`,
} as const;

export type ContainerField = "name" | "model" | "repo" | "branch";

export type FrameGripSide = "top" | "left" | "right" | "bottom";

export const containerTestIds = {
  frame: (id: string) => `container-frame-${id}`,
  frameGrip: (id: string, side: FrameGripSide) => `container-frame-${id}-grip-${side}`,
  field: (id: string, field: ContainerField) => `container-${id}-${field}`,
  frameSource: (id: string) => `container-frame-${id}-source`,
  frameTarget: (id: string) => `container-frame-${id}-target`,
  frameFlowIn: (id: string) => `container-frame-${id}-flow-in`,
  frameFlowOut: (id: string) => `container-frame-${id}-flow-out`,
  connection: (id: string) => `connection-${id}`,
} as const;

export type LibraryOverrideField = "repo" | "branch" | "model";

export const libraryTestIds = {
  paletteItem: (flowId: string) => `palette-lib-${flowId}`,
  name: (nodeId: string) => `library-name-${nodeId}`,
  label: "library-label",
  override: (sessionId: string, field: LibraryOverrideField) =>
    `library-override-${sessionId}-${field}`,
  blueprintInputs: "blueprint-inputs",
  blueprintOutputs: "blueprint-outputs",
  blueprintAddInput: "blueprint-add-input",
  blueprintAddOutput: "blueprint-add-output",
  blueprintOutputName: (index: number) => `blueprint-output-${index}-name`,
  blueprintOutputSource: (index: number) => `blueprint-output-${index}-source`,
  blueprintOutputType: (index: number) => `blueprint-output-${index}-type`,
  blueprintOutputRemove: (index: number) => `blueprint-output-${index}-remove`,
  inputSource: (name: string) => `library-input-source-${name}`,
  inputValue: (name: string) => `library-input-value-${name}`,
  outputName: (name: string) => `library-output-name-${name}`,
  outputInfo: (name: string) => `library-output-info-${name}`,
  outputInfoText: (name: string) => `library-output-info-text-${name}`,
} as const;

export const blueprintTerminalTestId = "blueprint-terminal";

export const readoutTestIds = {
  flow: "canvas-flow",
  selection: "canvas-selection",
  wires: "canvas-selected-wires",
} as const;

export type UsedByScope = "settings" | "card" | "delete";

export const pageTestIds = {
  search: "menu-search",
  recent: (flowId: string) => `menu-recent-${flowId}`,
  recentPin: (flowId: string) => `recent-pin-${flowId}`,
  title: "page-title",
  query: "page-search",
  sort: "page-sort",
  create: "blueprint-new",
  blueprintCard: (flowId: string) => `blueprint-card-${flowId}`,
  blueprintOpen: (flowId: string) => `blueprint-open-${flowId}`,
  blueprintRename: (flowId: string) => `blueprint-rename-${flowId}`,
  blueprintPin: (flowId: string) => `blueprint-pin-${flowId}`,
  blueprintDelete: (flowId: string) => `blueprint-delete-${flowId}`,
  blueprintDeleteDialog: "blueprint-delete-dialog",
  blueprintDeleteConfirm: "blueprint-delete-confirm",
  blueprintDeleteCancel: "blueprint-delete-cancel",
  blueprintDeleteInUse: "blueprint-delete-in-use",
  usedByList: (scope: UsedByScope, libraryId: string) => `used-by-${scope}-${libraryId}`,
  usedByNone: (scope: UsedByScope, libraryId: string) => `used-by-none-${scope}-${libraryId}`,
  usedByOpen: (scope: UsedByScope, libraryId: string, flowId: string) =>
    `used-by-open-${scope}-${libraryId}-${flowId}`,
  blueprintNameInput: (flowId: string) => `blueprint-name-input-${flowId}`,
  blueprintBuild: (flowId: string) => `blueprint-build-${flowId}`,
  blueprintKind: (flowId: string) => `blueprint-kind-${flowId}`,
  blueprintBuildReason: (flowId: string) => `blueprint-build-reason-${flowId}`,
  buildDisabledReason: "build-disabled-reason",
  buildCard: (buildId: string) => `build-card-${buildId}`,
  buildOpen: (buildId: string) => `build-open-${buildId}`,
  buildStop: (buildId: string) => `build-stop-${buildId}`,
  buildMenu: (buildId: string) => `build-menu-${buildId}`,
  buildDelete: (buildId: string) => `build-delete-${buildId}`,
  buildingMenu: (pendingId: string) => `building-menu-${pendingId}`,
  buildingDelete: (pendingId: string) => `building-delete-${pendingId}`,
  runMenu: (runId: string) => `run-menu-${runId}`,
  runDelete: (runId: string) => `run-delete-${runId}`,
  buildKept: (buildId: string) => `build-kept-${buildId}`,
  buildPictureToggle: (id: string) => `build-picture-toggle-${id}`,
  buildPictureImage: (id: string) => `build-picture-image-${id}`,
  buildPictureEmpty: (id: string) => `build-picture-empty-${id}`,
  buildFile: (path: string) => `build-file-${path}`,
  buildFileContent: "build-file-content",
  buildFolder: (path: string) => `build-folder-${path}`,
  buildProject: "build-project",
  buildProjectToggle: "build-project-toggle",
  buildProjectEntry: (path: string) => `build-project-entry-${path}`,
  pipelineTree: "pipeline-tree",
  buildBack: "build-back",
  buildingCard: (pendingId: string) => `building-card-${pendingId}`,
  buildProgress: (pendingId: string) => `build-progress-${pendingId}`,
  buildStage: (pendingId: string, step: number, round: number) =>
    `build-stage-${pendingId}-${step}-${round}`,
  buildRow: (pendingId: string, step: number, round: number, path: string) =>
    `build-row-${pendingId}-${step}-${round}-${path}`,
  buildBuiltLink: (pendingId: string) => `build-built-link-${pendingId}`,
  buildWorktree: (pendingId: string) => `build-worktree-${pendingId}`,
  buildWorktreeLine: (pendingId: string, path: string) => `build-worktree-${pendingId}-${path}`,
  buildElapsed: (pendingId: string) => `build-elapsed-${pendingId}`,
  buildQuestion: (pendingId: string, index: number) => `build-question-${pendingId}-${index}`,
  buildAnswer: (pendingId: string, index: number) => `build-answer-${pendingId}-${index}`,
  buildRebuild: (pendingId: string) => `build-rebuild-${pendingId}`,
  buildActivity: (pendingId: string) => `build-activity-${pendingId}`,
  buildLogTab: (pendingId: string) => `build-log-tab-${pendingId}`,
  buildTerminal: (pendingId: string) => `build-terminal-${pendingId}`,
  buildCost: (pendingId: string) => `build-cost-${pendingId}`,
  runsBuildFilter: "runs-build-filter",
  runCard: (runId: string) => `run-card-${runId}`,
  buildRuns: "build-runs",
  runOpen: (runId: string) => `run-open-${runId}`,
  runResult: (runId: string) => `run-result-${runId}`,
  runBack: "run-back",
  runStory: "run-story",
  runPageMenu: "run-page-menu",
  runPageDelete: "run-page-delete",
  runPageStatus: "run-page-status",
  runStop: "run-stop",
  runBrief: "run-brief",
  runSteps: "run-steps",
  runStep: (node: string) => `run-step-${node}`,
  runSessions: "run-sessions",
  runSession: (name: string) => `run-session-${name}`,
  runEvents: "run-events",
  runResumeCommand: "run-resume-command",
  runResumeCopy: "run-resume-copy",
  buildRunButton: "build-run-button",
  runDialogBrief: "run-dialog-brief",
  runDialogVariable: (name: string) => `run-dialog-variable-${name}`,
  runDialogCommand: "run-dialog-command",
  runDialogCopy: "run-dialog-copy",
  runDialogClose: "run-dialog-close",
  runCardStep: (runId: string) => `run-card-step-${runId}`,
  runResume: "run-resume",
  doctorScopeBanner: "doctor-scope-banner",
  doctorRecheck: "doctor-recheck",
  doctorInstalled: (name: string) => `doctor-installed-${name}`,
  doctorWorktrees: "doctor-worktrees",
  leaveSave: "leave-save",
  leaveDiscard: "leave-discard",
  leaveCancel: "leave-cancel",
  saveWarningDialog: "save-warning-dialog",
  saveWarningText: "save-warning-text",
  saveWarningSave: "save-warning-save",
  saveWarningCancel: "save-warning-cancel",
  stopAgentDialog: "stop-agent-dialog",
  stopAgentConfirm: "stop-agent-confirm",
  stopAgentCancel: "stop-agent-cancel",
  runQuitDialog: "run-quit-dialog",
  runQuitOverlay: "run-quit-overlay",
  runQuitKeep: "run-quit-keep",
  runQuitStop: "run-quit-stop",
  runQuitCancel: "run-quit-cancel",
  deletePrompt: "delete-prompt",
  deletePromptConfirm: "delete-prompt-confirm",
  deletePromptCancel: "delete-prompt-cancel",
  deletePromptWarning: "delete-prompt-warning",
  deletePromptWorktrees: "delete-prompt-worktrees",
  deletePromptWorktree: (path: string) => `delete-prompt-worktree-${path}`,
} as const;

export const buildDialogTestIds = {
  dialog: "build-dialog",
  name: "build-dialog-name",
  repo: "build-dialog-repo",
  base: "build-dialog-base",
  repoBrowse: "build-dialog-repo-browse",
  baseInfo: "build-dialog-base-info",
  branchesError: "build-dialog-branches-error",
  branchNew: "build-dialog-branch-new",
  branchExisting: "build-dialog-branch-existing",
  branchName: "build-dialog-branch-name",
  existingBranch: (name: string) => `build-dialog-existing-branch-${name}`,
  sessions: "build-dialog-sessions",
  session: (name: string) => `build-dialog-session-${name}`,
  sessionRepo: (name: string) => `build-dialog-session-repo-${name}`,
  sessionBranch: (name: string) => `build-dialog-session-branch-${name}`,
  refusal: "build-dialog-refusal",
  confirm: "build-dialog-confirm",
  cancel: "build-dialog-cancel",
  error: "build-dialog-error",
  ignored: "build-dialog-ignored",
  ignoredNode: (id: string) => `build-dialog-ignored-${id}`,
  buildAnyway: "build-dialog-build-anyway",
  ignoredCancel: "build-dialog-ignored-cancel",
} as const;

export const branchVariableTestId = "node-setting-variable";

export const branchPortTestIds = {
  port: (id: string, exit: string) => `port-${id}-${exit}`,
  label: (id: string, exit: string) => `port-label-${id}-${exit}`,
} as const;

export const agentProducesTestId = "node-setting-produces";

export const agentProducesAddTestId = "node-setting-produces-add";

export const agentProduceRowTestIds = {
  variable: (index: number) => `node-setting-produces-${index}-variable`,
  trueIf: (index: number) => `node-setting-produces-${index}-true-if`,
  falseIf: (index: number) => `node-setting-produces-${index}-false-if`,
  if: (index: number, option: string) => `node-setting-produces-${index}-if-${option}`,
  write: (index: number) => `node-setting-produces-${index}-write`,
  remove: (index: number) => `node-setting-produces-${index}-remove`,
} as const;
