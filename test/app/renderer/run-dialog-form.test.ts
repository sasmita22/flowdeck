import { describe, expect, it } from "vitest";
import {
  editRunDraft,
  newRunDraft,
  runDialogFields,
  runDraftCommand,
} from "../../../src/app/renderer/run-dialog-form.js";
import type { Variable } from "../../../src/core/flow/variables.js";

const ticket: Variable = {
  name: "ticket",
  type: "text",
  options: [],
  mode: "mandatory",
  role: "input",
};
const useE2e: Variable = {
  name: "use-e2e",
  type: "true/false",
  options: [],
  mode: "optional",
  default: "false",
  role: "input",
};
const kind: Variable = {
  name: "kind",
  type: "enum",
  options: ["bug", "feature"],
  mode: "optional",
  role: "input",
};

describe("runDialogFields", () => {
  it("offers a brief field and one field per declared variable, in declaration order", () => {
    const fields = runDialogFields([ticket, useE2e, kind]);

    expect(fields.map(({ testId, path }) => [testId, path])).toEqual([
      ["run-dialog-brief", ["brief"]],
      ["run-dialog-variable-ticket", ["values", "ticket"]],
      ["run-dialog-variable-use-e2e", ["values", "use-e2e"]],
      ["run-dialog-variable-kind", ["values", "kind"]],
    ]);
  });

  it("draws a text variable as a text field and true/false or enum variables as a choice of their values", () => {
    const [, text, flag, choice] = runDialogFields([ticket, useE2e, kind]);

    expect(text?.control).toBe("text");
    expect(flag).toMatchObject({ control: "select", options: ["true", "false"] });
    expect(choice).toMatchObject({ control: "select", options: ["bug", "feature"] });
  });

  it("labels each variable as Mandatory or Optional, naming an Optional one's default", () => {
    const labels = runDialogFields([ticket, useE2e, kind]).map(({ label }) => label);

    expect(labels).toEqual([
      "Brief",
      "ticket · Mandatory",
      "use-e2e · Optional, default false",
      "kind · Optional",
    ]);
  });
});

describe("newRunDraft", () => {
  it("starts with an empty brief and only the Optional defaults filled in", () => {
    expect(newRunDraft([ticket, useE2e, kind])).toEqual({
      brief: "",
      values: { "use-e2e": "false" },
    });
  });
});

describe("editRunDraft", () => {
  it("sets the brief or a variable's value from a field's path", () => {
    const draft = newRunDraft([ticket, useE2e]);

    const edited = editRunDraft(
      editRunDraft(draft, ["brief"], "FD-12 fix crash"),
      ["values", "ticket"],
      "FD-12",
    );

    expect(edited).toEqual({
      brief: "FD-12 fix crash",
      values: { "use-e2e": "false", ticket: "FD-12" },
    });
    expect(draft).toEqual({ brief: "", values: { "use-e2e": "false" } });
  });
});

describe("runDraftCommand", () => {
  it("builds the run command from the brief and the filled-in values", () => {
    const draft = editRunDraft(
      editRunDraft(newRunDraft([ticket, useE2e, kind]), ["brief"], "  fix login crash "),
      ["values", "ticket"],
      "FD 12",
    );

    expect(runDraftCommand(draft, [ticket, useE2e, kind])).toBe(
      '/flowdeck:run fix login crash --ticket "FD 12" --use-e2e false',
    );
  });
});
