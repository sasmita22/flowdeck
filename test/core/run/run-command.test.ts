import { describe, expect, it } from "vitest";
import type { Variable } from "../../../src/core/flow/variables.js";
import { runCommandLine } from "../../../src/core/run/run-command.js";
import { runFlags } from "../../../src/core/run/run-flags.js";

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

const prefix = "/flowdeck:run ";

const argumentsOf = (command: string): string => {
  expect(command.startsWith(prefix)).toBe(true);
  return command.slice(prefix.length);
};

describe("runCommandLine", () => {
  it("builds the run command with one flag per filled variable", () => {
    expect(
      runCommandLine("FD-12", [text("desc"), flag("use-e2e")], {
        desc: "Fix login crash",
        "use-e2e": "true",
      }),
    ).toBe('/flowdeck:run FD-12 --desc "Fix login crash" --use-e2e true');
  });

  it("orders the flags as the variables are declared", () => {
    expect(
      runCommandLine("FD-12", [flag("use-e2e"), text("desc")], {
        desc: "Fix",
        "use-e2e": "false",
      }),
    ).toBe("/flowdeck:run FD-12 --use-e2e false --desc Fix");
  });

  it.each([
    ["spaces", "Fix login crash"],
    ["a comma", "Fix login, again"],
    ["double quotes", 'Fix the "login" crash'],
    ["single quotes", "Fix the user's login"],
    ["both quotes", `It's the "login"`],
    ["a backslash", "C:\\temp\\log"],
    ["a trailing backslash", "path\\"],
    ["a flag-like word", "--use-e2e inside"],
  ])("quotes a value with %s so runFlags reads it back unchanged", (_case, desc) => {
    const variables = [text("desc"), flag("use-e2e")];
    const command = runCommandLine("FD-12 fix crash", variables, { desc, "use-e2e": "true" });
    expect(runFlags(argumentsOf(command), variables)).toEqual({
      ok: true,
      brief: "FD-12 fix crash",
      values: { desc, "use-e2e": true },
    });
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["empty", { desc: "" }],
    ["unset", {}],
    ["undefined", { desc: undefined }],
  ])("adds no flag for an %s field", (_case, values) => {
    expect(
      runCommandLine("FD-12", [text("desc"), flag("go", { mode: "optional", default: "true" })], {
        ...values,
        go: "",
      }),
    ).toBe("/flowdeck:run FD-12");
  });
});
