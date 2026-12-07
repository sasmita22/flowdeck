import { describe, expect, it } from "vitest";
import type { Variable } from "../../../src/core/flow/variables.js";
import type { ProduceRow } from "../../../src/core/nodes/agent/settings.js";
import {
  checkedValue,
  missingAtStartLines,
  producedValues,
  runValues,
} from "../../../src/core/run/run-variables.js";

const text = (name: string, extra: Partial<Variable> = {}): Variable => ({
  name,
  type: "text",
  options: [],
  mode: "mandatory",
  ...extra,
});

const flag = (name: string, extra: Partial<Variable> = {}): Variable => ({
  name,
  type: "true/false",
  options: [],
  mode: "mandatory",
  ...extra,
});

const choice = (name: string, options: string[], extra: Partial<Variable> = {}): Variable => ({
  name,
  type: "enum",
  options,
  mode: "mandatory",
  ...extra,
});

describe("runValues", () => {
  it("returns the file's values", () => {
    expect(runValues([text("ticket"), flag("go")], { ticket: "FD-1", go: true })).toEqual({
      ticket: "FD-1",
      go: true,
    });
  });

  it.each<[string, Variable, string | boolean]>([
    ["a text", text("ticket", { mode: "optional", default: "FD-9" }), "FD-9"],
    ["a true/false", flag("go", { mode: "optional", default: "false" }), false],
    ["a true/false set true", flag("go", { mode: "optional", default: "true" }), true],
    ["an enum", choice("kind", ["bug", "feature"], { mode: "optional", default: "bug" }), "bug"],
  ])("fills an unset Optional %s variable with its typed default", (_case, variable, expected) => {
    expect(runValues([variable], {})).toEqual({ [variable.name]: expected });
  });

  it("keeps the file's value over an Optional variable's default", () => {
    expect(runValues([flag("go", { mode: "optional", default: "true" })], { go: false })).toEqual({
      go: false,
    });
  });

  it("leaves an unset Mandatory variable unset", () => {
    expect(runValues([text("ticket"), flag("go")], { go: true })).toEqual({ go: true });
  });

  it("leaves an unset Optional variable with no default unset", () => {
    expect(runValues([text("ticket", { mode: "optional" })], {})).toEqual({});
  });
});

describe("checkedValue", () => {
  it.each<[string | boolean, boolean]>([
    ["true", true],
    ["false", false],
    [true, true],
    [false, false],
  ])("takes %j for a true/false variable as %s", (raw, expected) => {
    expect(checkedValue(flag("go"), raw)).toEqual({ ok: true, value: expected });
  });

  it("takes one of an enum variable's options", () => {
    expect(checkedValue(choice("kind", ["bug", "feature"]), "feature")).toEqual({
      ok: true,
      value: "feature",
    });
  });

  it.each(["FD-12", "", "true"])("takes any string %j for a text variable", (raw) => {
    expect(checkedValue(text("ticket"), raw)).toEqual({ ok: true, value: raw });
  });

  it.each<[string, Variable, unknown]>([
    ["yes for a true/false variable", flag("go"), "yes"],
    ["a number for a true/false variable", flag("go"), 1],
    ["a value an enum does not list", choice("kind", ["bug", "feature"]), "chore"],
    ["a boolean for an enum variable", choice("kind", ["bug", "feature"]), true],
    ["a boolean for a text variable", text("ticket"), true],
    ["a number for a text variable", text("ticket"), 3],
    ["null", text("ticket"), null],
    ["an object", text("ticket"), { value: "FD-1" }],
  ])("refuses %s with a reason naming the variable", (_case, variable, raw) => {
    const checked = checkedValue(variable, raw);

    expect(checked.ok).toBe(false);
    expect(checked).toEqual({ ok: false, reason: expect.stringContaining(variable.name) });
  });
});

describe("producedValues", () => {
  const declarations = [flag("fix"), choice("kind", ["bug", "feature"]), text("summary")];
  const rows: ProduceRow[] = [
    { variable: "fix", trueIf: "it needs a fix", falseIf: "it does not" },
    { variable: "kind", ifs: { bug: "a bug", feature: "a feature" } },
    { variable: "summary", write: "one line" },
  ];

  it("keeps each produce row's value that passes its declared type", () => {
    expect(
      producedValues({ fix: true, kind: "bug", summary: "Login breaks" }, rows, declarations),
    ).toEqual({ fix: true, kind: "bug", summary: "Login breaks" });
  });

  it('turns "true" and "false" into booleans for a true/false row', () => {
    expect(producedValues({ fix: "false" }, rows, declarations)).toEqual({ fix: false });
  });

  it("drops values for variables the node does not produce", () => {
    expect(producedValues({ fix: true, other: "x" }, rows.slice(0, 1), declarations)).toEqual({
      fix: true,
    });
  });

  it("drops a produced variable the node has a row for but the answer does not set", () => {
    expect(producedValues({ kind: "feature" }, rows, declarations)).toEqual({ kind: "feature" });
  });

  it("drops values that fail their declared type", () => {
    expect(
      producedValues({ fix: "yes", kind: "chore", summary: false }, rows, declarations),
    ).toEqual({});
  });

  it("drops a produce row whose variable is not declared", () => {
    expect(
      producedValues({ fix: true }, [{ variable: "fix", write: "x" }], [text("summary")]),
    ).toEqual({});
  });
});

describe("missingAtStartLines", () => {
  it("lists an unset Mandatory variable no Agent produces as one to ask for", () => {
    const lines = missingAtStartLines([text("desc")], {}, []);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("desc");
    expect(lines[0]).toMatch(/ask/i);
  });

  it("leaves out an unset Mandatory variable an Agent produces", () => {
    expect(missingAtStartLines([text("ticket")], {}, ["ticket"])).toEqual([]);
  });

  it("lists an unset Optional variable with its default as one to confirm", () => {
    const lines = missingAtStartLines(
      [flag("use-e2e", { mode: "optional", default: "false" })],
      {},
      [],
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("use-e2e");
    expect(lines[0]).toContain("false");
    expect(lines[0]).toMatch(/confirm/i);
  });

  it("lists only the unset ones when some values are given", () => {
    const lines = missingAtStartLines(
      [text("desc"), flag("use-e2e", { mode: "optional", default: "false" }), text("ticket")],
      { "use-e2e": true },
      ["ticket"],
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("desc");
    expect(lines.join("\n")).not.toContain("use-e2e");
    expect(lines.join("\n")).not.toContain("ticket");
  });

  it("gives no lines when every value is given", () => {
    expect(
      missingAtStartLines(
        [text("desc"), flag("use-e2e", { mode: "optional", default: "false" })],
        { desc: "Fix login crash", "use-e2e": false },
        [],
      ),
    ).toEqual([]);
  });

  it("gives no lines when no variable is declared", () => {
    expect(missingAtStartLines([], {}, [])).toEqual([]);
  });
});
