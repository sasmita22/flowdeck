import { describe, expect, it } from "vitest";
import {
  agentProduceRowTestIds,
  agentProducesAddTestId,
  agentProducesTestId,
  branchPortTestIds,
  blueprintVariableTestIds,
  branchVariableTestId,
  buildDialogTestIds,
  containerTestIds,
  controlTestIds,
  pageTestIds,
  paletteTestId,
  readoutTestIds,
} from "../../../src/app/renderer/test-ids.js";
import { NodeType } from "../../../src/core/flow/schema.js";

describe("test ids", () => {
  it.each(NodeType.options)("names the %s palette entry palette-<type>", (type) => {
    expect(paletteTestId(type)).toBe(`palette-${type}`);
  });

  it("names the note palette entry palette-note", () => {
    expect(paletteTestId("note")).toBe("palette-note");
  });

  it("names no palette-prompt or palette-script entry", () => {
    const ids = NodeType.options.map((type) => paletteTestId(type));

    expect(ids).toContain("palette-agent");
    expect(ids).not.toContain("palette-prompt");
    expect(ids).not.toContain("palette-script");
  });

  it("lists every control id", () => {
    expect(Object.values(controlTestIds)).toEqual([
      "canvas-save",
      "canvas-build",
      "nav-back",
      "flow-title",
      "menu-more",
      "menu-builds-live",
      "menu-runs-live",
      "session-settings-open",
      "terminal-open",
      "menu-terminal-close",
      "sidebar-hide",
      "sidebar-show",
      "inspector-hide",
      "inspector-show",
      "sidebar-resize",
      "inspector-resize",
      "canvas-undo",
      "canvas-redo",
      "canvas-delete",
      "canvas-zoom-in",
      "canvas-zoom-out",
      "canvas-fit",
      "palette-search",
      "build-progress-stop",
      "build-model",
      "node-menu-duplicate",
      "node-menu-frame-only",
      "blueprint-terminal-toggle",
      "blueprint-terminal-minimize",
      "blueprint-terminal-close",
      "canvas-tidy",
      "blueprint-settings",
    ]);
    expect(controlTestIds).not.toHaveProperty("fileWireName");
    expect(controlTestIds).not.toHaveProperty("built");
    expect(controlTestIds.menuBuildsLive).toBe("menu-builds-live");
  });

  it("lists the readouts", () => {
    expect(Object.values(readoutTestIds)).toEqual([
      "canvas-flow",
      "canvas-selection",
      "canvas-selected-wires",
    ]);
  });

  it("names the Build dialog's controls and its refusal", () => {
    expect(buildDialogTestIds).toMatchObject({
      dialog: "build-dialog",
      name: "build-dialog-name",
      repo: "build-dialog-repo",
      base: "build-dialog-base",
      repoBrowse: "build-dialog-repo-browse",
      baseInfo: "build-dialog-base-info",
      branchesError: "build-dialog-branches-error",
      confirm: "build-dialog-confirm",
      cancel: "build-dialog-cancel",
      error: "build-dialog-error",
      branchNew: "build-dialog-branch-new",
      branchExisting: "build-dialog-branch-existing",
      branchName: "build-dialog-branch-name",
      refusal: "build-dialog-refusal",
    });
    expect(buildDialogTestIds.existingBranch("feat-y")).toBe("build-dialog-existing-branch-feat-y");
  });

  it.each(["buildRun", "buildDetailRun", "runAgain"])("names no %s button", (name) => {
    expect(pageTestIds).not.toHaveProperty(name);
  });

  it("names no run dialog", async () => {
    expect(await import("../../../src/app/renderer/test-ids.js")).not.toHaveProperty(
      "dialogTestIds",
    );
  });

  it("names each build card's controls by the build's id", () => {
    const id = "0f3a9c2e-1111-2222-3333-444455556666";

    expect([
      pageTestIds.buildCard(id),
      pageTestIds.buildOpen(id),
      pageTestIds.buildStop(id),
      pageTestIds.buildDelete(id),
      pageTestIds.buildKept(id),
    ]).toEqual([
      `build-card-${id}`,
      `build-open-${id}`,
      `build-stop-${id}`,
      `build-delete-${id}`,
      `build-kept-${id}`,
    ]);
    expect(pageTestIds).not.toHaveProperty("buildOld");
  });

  it("names the blueprint picture's controls by the build or pending build it shows", () => {
    expect([
      pageTestIds.buildPictureToggle("pb-1"),
      pageTestIds.buildPictureImage("pb-1"),
      pageTestIds.buildPictureEmpty("b-1"),
    ]).toEqual([
      "build-picture-toggle-pb-1",
      "build-picture-image-pb-1",
      "build-picture-empty-b-1",
    ]);
  });

  it("names the build tree's folders, the project row, its entries and the pipeline tree, none as a build-file- row", () => {
    expect([
      pageTestIds.buildFolder("plugin/agents"),
      pageTestIds.buildProject,
      pageTestIds.buildProjectToggle,
      pageTestIds.buildProjectEntry("shop/src"),
      pageTestIds.pipelineTree,
    ]).toEqual([
      "build-folder-plugin/agents",
      "build-project",
      "build-project-toggle",
      "build-project-entry-shop/src",
      "pipeline-tree",
    ]);
  });

  it("names a build in progress by its pending build", () => {
    expect([
      pageTestIds.buildingCard("pb-1"),
      pageTestIds.buildProgress("pb-1"),
      pageTestIds.buildStage("pb-1", 3, 2),
      pageTestIds.buildRow("pb-1", 3, 2, "agents/a.md"),
      pageTestIds.buildWorktree("pb-1"),
      pageTestIds.buildElapsed("pb-1"),
      pageTestIds.buildBuiltLink("pb-1"),
      pageTestIds.buildQuestion("pb-1", 0),
      pageTestIds.buildActivity("pb-1"),
      pageTestIds.buildTerminal("pb-1"),
      pageTestIds.buildCost("pb-1"),
    ]).toEqual([
      "building-card-pb-1",
      "build-progress-pb-1",
      "build-stage-pb-1-3-2",
      "build-row-pb-1-3-2-agents/a.md",
      "build-worktree-pb-1",
      "build-elapsed-pb-1",
      "build-built-link-pb-1",
      "build-question-pb-1-0",
      "build-activity-pb-1",
      "build-terminal-pb-1",
      "build-cost-pb-1",
    ]);
  });

  it("names nothing for a build on its blueprint, its canvas or the old progress view", () => {
    for (const gone of ["buildChip", "canvasBuildBar", "buildStep", "buildComponent"]) {
      expect(pageTestIds).not.toHaveProperty(gone);
    }
  });

  it("gives each stage per round, row per round and path, and question its own id", () => {
    const ids = [
      pageTestIds.buildingCard("pb-1"),
      pageTestIds.buildingCard("pb-2"),
      pageTestIds.buildStage("pb-1", 3, 1),
      pageTestIds.buildStage("pb-1", 3, 2),
      pageTestIds.buildStage("pb-1", 5, 1),
      pageTestIds.buildStage("pb-2", 3, 1),
      pageTestIds.buildRow("pb-1", 3, 1, "a.md"),
      pageTestIds.buildRow("pb-1", 3, 2, "a.md"),
      pageTestIds.buildRow("pb-1", 4, 1, "a.md"),
      pageTestIds.buildRow("pb-1", 3, 1, "b.md"),
      pageTestIds.buildRow("pb-2", 3, 1, "a.md"),
      pageTestIds.buildWorktree("pb-1"),
      pageTestIds.buildWorktree("pb-2"),
      pageTestIds.buildElapsed("pb-1"),
      pageTestIds.buildElapsed("pb-2"),
      pageTestIds.buildBuiltLink("pb-1"),
      pageTestIds.buildBuiltLink("pb-2"),
      pageTestIds.buildQuestion("pb-1", 0),
      pageTestIds.buildQuestion("pb-1", 1),
      pageTestIds.buildQuestion("pb-2", 0),
      pageTestIds.buildProgress("pb-1"),
      pageTestIds.buildCard("pb-1"),
    ];

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("names a needs-you build's answer field per question and its Rebuild with answers control", () => {
    expect([
      pageTestIds.buildAnswer("pb-1", 0),
      pageTestIds.buildAnswer("pb-1", 1),
      pageTestIds.buildRebuild("pb-1"),
    ]).toEqual(["build-answer-pb-1-0", "build-answer-pb-1-1", "build-rebuild-pb-1"]);
  });

  it("gives each answer field and Rebuild control its own id, apart from the question ids", () => {
    const ids = [
      pageTestIds.buildQuestion("pb-1", 0),
      pageTestIds.buildQuestion("pb-1", 1),
      pageTestIds.buildAnswer("pb-1", 0),
      pageTestIds.buildAnswer("pb-1", 1),
      pageTestIds.buildAnswer("pb-2", 0),
      pageTestIds.buildRebuild("pb-1"),
      pageTestIds.buildRebuild("pb-2"),
      pageTestIds.buildProgress("pb-1"),
    ];

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("names the stop-agent confirm and its two answers", () => {
    expect(pageTestIds).toMatchObject({
      stopAgentDialog: "stop-agent-dialog",
      stopAgentConfirm: "stop-agent-confirm",
      stopAgentCancel: "stop-agent-cancel",
    });
  });

  it("names a blueprint card's Delete by the blueprint, its confirm and two answers", () => {
    expect(pageTestIds.blueprintDelete("flow-a")).toBe("blueprint-delete-flow-a");
    expect(pageTestIds).toMatchObject({
      blueprintDeleteDialog: "blueprint-delete-dialog",
      blueprintDeleteConfirm: "blueprint-delete-confirm",
      blueprintDeleteCancel: "blueprint-delete-cancel",
    });
  });

  it("names nothing on the run page that opens or mentions its blueprint", () => {
    expect(pageTestIds).not.toHaveProperty("runOpenBlueprint");
    expect(pageTestIds).not.toHaveProperty("runBlueprintDeleted");
  });

  it("names the Branch variable picker and the Doctor's worktree list", () => {
    expect(branchVariableTestId).toBe("node-setting-variable");
    expect(agentProducesTestId).toBe("node-setting-produces");
    expect(agentProducesAddTestId).toBe("node-setting-produces-add");
    expect(pageTestIds.doctorWorktrees).toBe("doctor-worktrees");
  });

  it("names each field of an Agent's produce row by its index, and an enum row's if by its option", () => {
    expect([
      agentProduceRowTestIds.variable(0),
      agentProduceRowTestIds.trueIf(0),
      agentProduceRowTestIds.falseIf(1),
      agentProduceRowTestIds.if(2, "bug"),
      agentProduceRowTestIds.write(3),
      agentProduceRowTestIds.remove(1),
    ]).toEqual([
      "node-setting-produces-0-variable",
      "node-setting-produces-0-true-if",
      "node-setting-produces-1-false-if",
      "node-setting-produces-2-if-bug",
      "node-setting-produces-3-write",
      "node-setting-produces-1-remove",
    ]);
  });

  it("names each Branch exit's port and label by its value: true, false, an enum option or else", () => {
    const exits = ["true", "false", "small", "else"];

    expect(exits.map((exit) => branchPortTestIds.port("b", exit))).toEqual([
      "port-b-true",
      "port-b-false",
      "port-b-small",
      "port-b-else",
    ]);
    expect(exits.map((exit) => branchPortTestIds.label("b", exit))).toEqual([
      "port-label-b-true",
      "port-label-b-false",
      "port-label-b-small",
      "port-label-b-else",
    ]);
  });

  it("names the blueprint's variables editor, each field of a row by its index, and its add and remove buttons", () => {
    expect(blueprintVariableTestIds.list).toBe("settings-variables");
    expect(blueprintVariableTestIds.add).toBe("settings-variables-add");
    expect(
      (["name", "type", "options", "mode", "default"] as const).map((field) =>
        blueprintVariableTestIds.field(2, field),
      ),
    ).toEqual([
      "settings-variables-2-name",
      "settings-variables-2-type",
      "settings-variables-2-options",
      "settings-variables-2-mode",
      "settings-variables-2-default",
    ]);
    expect(blueprintVariableTestIds.remove(1)).toBe("settings-variables-1-remove");
    expect(blueprintVariableTestIds).not.toHaveProperty("variable");
  });

  it("gives every control its own id, and a parameterised id its own id per value", () => {
    const groups = [
      controlTestIds,
      readoutTestIds,
      pageTestIds,
      buildDialogTestIds,
      {
        branchVariableTestId,
        agentProducesTestId,
        agentProducesAddTestId,
      },
      [0, 1].flatMap((index) => [
        agentProduceRowTestIds.variable(index),
        agentProduceRowTestIds.trueIf(index),
        agentProduceRowTestIds.falseIf(index),
        agentProduceRowTestIds.if(index, "bug"),
        agentProduceRowTestIds.if(index, "feature"),
        agentProduceRowTestIds.write(index),
        agentProduceRowTestIds.remove(index),
      ]),
      [
        blueprintVariableTestIds.list,
        blueprintVariableTestIds.add,
        ...[0, 1].flatMap((index) => [
          ...(["name", "type", "options", "mode", "default"] as const).map((field) =>
            blueprintVariableTestIds.field(index, field),
          ),
          blueprintVariableTestIds.remove(index),
        ]),
      ],
      {
        containerFrame: containerTestIds.frame,
        nameField: (id: string) => containerTestIds.field(id, "name"),
        modelField: (id: string) => containerTestIds.field(id, "model"),
        repoField: (id: string) => containerTestIds.field(id, "repo"),
        branchField: (id: string) => containerTestIds.field(id, "branch"),
      },
      [paletteTestId("workspace"), paletteTestId("session")],
    ];
    const ids = groups.flatMap((group) =>
      Object.values(group).flatMap((id: string | ((value: string) => string)) =>
        typeof id === "string" ? [id] : [id("a"), id("b")],
      ),
    );

    expect(ids.filter((id, index) => ids.indexOf(id) !== index)).toEqual([]);
  });

  it.each(["workspace", "session"] as const)(
    "names the %s palette entry palette-<type>",
    (type) => {
      expect(paletteTestId(type)).toBe(`palette-${type}`);
    },
  );

  it("names a frame's flow-in and flow-out handles apart from its connection handles", () => {
    const ids = [
      containerTestIds.frameFlowIn("session-2"),
      containerTestIds.frameFlowOut("session-2"),
      containerTestIds.frameTarget("session-2"),
      containerTestIds.frameSource("session-2"),
    ];

    expect(ids.slice(0, 2)).toEqual([
      "container-frame-session-2-flow-in",
      "container-frame-session-2-flow-out",
    ]);
    expect(new Set(ids).size).toBe(4);
  });

  it("names each grip of a frame by the container and the side, apart from its handles", () => {
    const grips = (["top", "left", "right", "bottom"] as const).map((side) =>
      containerTestIds.frameGrip("session-2", side),
    );

    expect(grips).toEqual([
      "container-frame-session-2-grip-top",
      "container-frame-session-2-grip-left",
      "container-frame-session-2-grip-right",
      "container-frame-session-2-grip-bottom",
    ]);
    expect(containerTestIds.frameGrip("workspace-1", "top")).not.toBe(grips[0]);
  });

  it("names a container's frame by the container", () => {
    expect(containerTestIds.frame("session-2")).toBe("container-frame-session-2");
    expect(containerTestIds.frame("workspace-1")).toBe("container-frame-workspace-1");
  });

  it.each(["name", "model", "repo", "branch"] as const)(
    "names a container's %s field by the container and the field",
    (field) => {
      expect(containerTestIds.field("session-2", field)).toBe(`container-session-2-${field}`);
    },
  );

  it("names a blueprint card's workflow-or-library mark by the blueprint", () => {
    expect(pageTestIds.blueprintKind("flow-a")).toBe("blueprint-kind-flow-a");
  });

  it("names the reason Build is disabled", () => {
    expect(pageTestIds.buildDisabledReason).toBe("build-disabled-reason");
  });

  it("names a blueprint card's reason its Build is disabled by the blueprint", () => {
    expect(pageTestIds.blueprintBuildReason("flow-a")).toBe("blueprint-build-reason-flow-a");
  });
  it.each(["settings", "card", "delete"] as const)(
    "names the %s Used by list, its empty line and each user's open link by the library",
    (scope) => {
      expect([
        pageTestIds.usedByList(scope, "lib-b"),
        pageTestIds.usedByNone(scope, "lib-b"),
        pageTestIds.usedByOpen(scope, "lib-b", "flow-a"),
      ]).toEqual([
        `used-by-${scope}-lib-b`,
        `used-by-none-${scope}-lib-b`,
        `used-by-open-${scope}-lib-b-flow-a`,
      ]);
    },
  );

  it("gives the Used by list on the card and in the delete dialog over it their own ids", () => {
    const ids = (["settings", "card", "delete"] as const).flatMap((scope) => [
      pageTestIds.usedByList(scope, "lib-b"),
      pageTestIds.usedByNone(scope, "lib-b"),
      pageTestIds.usedByOpen(scope, "lib-b", "flow-a"),
    ]);

    expect(new Set(ids).size).toBe(9);
  });

  it("names the save warning's dialog, text and answers, and the in-use delete message", () => {
    expect([
      pageTestIds.saveWarningDialog,
      pageTestIds.saveWarningText,
      pageTestIds.saveWarningSave,
      pageTestIds.saveWarningCancel,
      pageTestIds.blueprintDeleteInUse,
    ]).toEqual([
      "save-warning-dialog",
      "save-warning-text",
      "save-warning-save",
      "save-warning-cancel",
      "blueprint-delete-in-use",
    ]);
  });
});
