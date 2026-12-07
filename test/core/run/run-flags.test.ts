import { describe, expect, it } from "vitest";
import type { Variable } from "../../../src/core/flow/variables.js";
import { runFlags } from "../../../src/core/run/run-flags.js";

const text = (name: string): Variable => ({ name, type: "text", options: [], mode: "mandatory" });

const flag = (name: string): Variable => ({
  name,
  type: "true/false",
  options: [],
  mode: "mandatory",
});

const choice = (name: string, options: string[]): Variable => ({
  name,
  type: "enum",
  options,
  mode: "mandatory",
});

const refusalOf = (result: ReturnType<typeof runFlags>): string => {
  if (result.ok) throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  return result.reason;
};

describe("runFlags", () => {
  it("splits the brief from typed flag values", () => {
    expect(
      runFlags('FD-12 fix crash --desc "Fix login crash, again" --use-e2e true', [
        text("desc"),
        flag("use-e2e"),
      ]),
    ).toEqual({
      ok: true,
      brief: "FD-12 fix crash",
      values: { desc: "Fix login crash, again", "use-e2e": true },
    });
  });

  it("groups a single-quoted value and removes the quotes", () => {
    expect(runFlags("FD-12 --desc 'Fix the login'", [text("desc")])).toEqual({
      ok: true,
      brief: "FD-12",
      values: { desc: "Fix the login" },
    });
  });

  it.each(["use-e2e", "use_e2e", "Use_E2E-2"])("matches the declared name %s verbatim", (name) => {
    expect(runFlags(`FD-12 --${name} false`, [flag(name)])).toEqual({
      ok: true,
      brief: "FD-12",
      values: { [name]: false },
    });
  });

  it("checks an enum value against its options", () => {
    expect(runFlags("FD-12 --kind bug", [choice("kind", ["bug", "feature"])])).toEqual({
      ok: true,
      brief: "FD-12",
      values: { kind: "bug" },
    });
  });

  it("refuses a flag no variable declares", () => {
    expect(refusalOf(runFlags("FD-12 --auto-mode true", [flag("use-e2e")]))).toContain(
      "--auto-mode",
    );
  });

  it("refuses a flag whose name only differs in case", () => {
    expect(refusalOf(runFlags("FD-12 --Use-E2E true", [flag("use-e2e")]))).toContain("--Use-E2E");
  });

  it.each<[string, Variable, string]>([
    ["true/false", flag("use-e2e"), "--use-e2e yes"],
    ["enum", choice("kind", ["bug", "feature"]), "--kind chore"],
  ])(
    "refuses a value that is not a %s, naming the variable and its type",
    (_type, variable, typed) => {
      const reason = refusalOf(runFlags(`FD-12 ${typed}`, [variable]));
      expect(reason).toContain(variable.name);
      expect(reason).toMatch(variable.type === "enum" ? /one of bug, feature/ : /true or false/);
    },
  );

  it("refuses a flag with no value at the end", () => {
    expect(refusalOf(runFlags("FD-12 fix --desc", [text("desc")]))).toContain("--desc");
  });

  it("refuses the same flag given twice", () => {
    expect(refusalOf(runFlags("FD-12 --desc one --desc two", [text("desc")]))).toContain("--desc");
  });

  it("treats every flag as unknown when the blueprint declares no variables", () => {
    expect(refusalOf(runFlags("FD-12 --x 1", []))).toContain("--x");
  });

  it("keeps plain text as the whole brief when the blueprint declares no variables", () => {
    expect(runFlags("FD-12 fix the login crash", [])).toEqual({
      ok: true,
      brief: "FD-12 fix the login crash",
      values: {},
    });
  });

  it("keeps the raw text as the brief when the text is only flags", () => {
    const typed = '--desc "Fix login" --use-e2e true';
    expect(runFlags(typed, [text("desc"), flag("use-e2e")])).toEqual({
      ok: true,
      brief: typed,
      values: { desc: "Fix login", "use-e2e": true },
    });
  });

  it("reads Run choices as plain brief text", () => {
    expect(
      runFlags("FD-12 fix login. Run choices: auto mode, use-e2e=true", [flag("use-e2e")]),
    ).toEqual({
      ok: true,
      brief: "FD-12 fix login. Run choices: auto mode, use-e2e=true",
      values: {},
    });
  });
});
