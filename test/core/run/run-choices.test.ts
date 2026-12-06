import { describe, expect, it } from "vitest";
import { runChoices, runChoicesLine } from "../../../src/core/run/run-choices.js";

describe("runChoices", () => {
  it("takes the choices typed in the brief", () => {
    expect(runChoices("FD-12 fix login. Run choices: auto mode, go=true", undefined)).toBe(
      "auto mode, go=true",
    );
  });

  it("is auto mode when the hub's permission mode is auto", () => {
    expect(runChoices("FD-12 fix the login", "auto")).toBe("auto mode");
  });

  it.each([undefined, "default", "bypassPermissions", "dontAsk", "acceptEdits"])(
    "has no choices for a plain brief and permission mode %s",
    (mode) => {
      expect(runChoices("FD-12 fix the login", mode)).toBeUndefined();
    },
  );

  it("puts auto mode first when it comes from the permission mode", () => {
    expect(runChoices("FD-12 fix login. Run choices: go=true", "auto")).toBe("auto mode, go=true");
  });

  it.each(["auto mode", "Auto Mode"])("does not repeat auto mode typed as %s", (typed) => {
    expect(runChoices(`FD-12 fix login. Run choices: ${typed}`, "auto")).toBe(typed);
  });

  it("has no choices when nothing follows the label", () => {
    expect(runChoices("FD-12 fix login. Run choices:", undefined)).toBeUndefined();
  });

  it("stops at the end of the label's line", () => {
    expect(runChoices("fix login\nRun choices: auto mode\nmore notes", undefined)).toBe(
      "auto mode",
    );
  });
});

describe("runChoicesLine", () => {
  it("labels the choices", () => {
    expect(runChoicesLine("auto mode, go=true")).toBe("Run choices: auto mode, go=true");
  });
});
