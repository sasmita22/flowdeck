import { describe, expect, it } from "vitest";
import {
  applyVariableSetting,
  describeVariableFields,
} from "../../../../src/app/renderer/inspector/variable-form.js";
import type {
  FieldDescription,
  FieldValue,
} from "../../../../src/app/renderer/inspector/schema-form.js";
import { blueprintVariableTestIds } from "../../../../src/app/renderer/test-ids.js";
import { flowProblems } from "../../../../src/core/compiler/flow-problems.js";
import { FlowSettings, parseFlow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import { agent, flowSettings, inOneSession } from "../../../fixtures/flow-builders.js";

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const ticket: Variable = { name: "ticket", type: "text", options: [], mode: "mandatory" };
const kind: Variable = {
  name: "kind",
  type: "enum",
  options: ["bug", "feature"],
  mode: "mandatory",
};
const env: Variable = { name: "env", type: "text", options: [], mode: "optional", default: "dev" };
const fast: Variable = {
  name: "fast",
  type: "true/false",
  options: [],
  mode: "optional",
  default: "true",
};
const area: Variable = {
  name: "area",
  type: "enum",
  options: ["web", "app"],
  mode: "optional",
  default: "web",
};

const settingsWith = (variables: Variable[]): FlowSettings => ({ ...flowSettings, variables });

const rowsOf = (variables: Variable[]) => {
  const fields = describeVariableFields(variables);
  const [list, ...rest] = fields;
  if (list?.control !== "rows" || rest.length > 0) throw new Error("expected one rows field");
  return list;
};

const rowFields = (variables: Variable[], index = 0): FieldDescription[] => {
  const row = rowsOf(variables).rows[index];
  if (row === undefined) throw new Error(`expected row ${index}`);
  return row.fields;
};

const fieldNamed = (fields: FieldDescription[], name: string): FieldDescription => {
  const found = fields.find(({ path }) => path[2] === name);
  if (found === undefined) throw new Error(`expected a ${name} field`);
  return found;
};

const summary = (field: FieldDescription) => ({
  control: field.control,
  path: field.path.join("."),
  testId: field.testId,
  ...(field.control === "select" ? { options: field.options } : {}),
});

const applied = (variables: Variable[] | undefined, path: string[], value: FieldValue) =>
  applyVariableSetting(
    deepFreeze(variables === undefined ? { ...flowSettings } : settingsWith(variables)),
    path,
    value,
  );

describe("describeVariableFields", () => {
  it("describes the variables as one list of rows, with its add button", () => {
    const list = rowsOf([ticket, kind]);

    expect(list.path).toEqual(["variables"]);
    expect(list.testId).toBe(blueprintVariableTestIds.list);
    expect(list.addTestId).toBe(blueprintVariableTestIds.add);
    expect(list.label).toBe("Variables");
    expect(list.addLabel.trim()).not.toBe("");
    expect(list.rows.map(({ removeTestId }) => removeTestId)).toEqual([
      blueprintVariableTestIds.remove(0),
      blueprintVariableTestIds.remove(1),
    ]);
  });

  it("describes no rows when nothing is declared", () => {
    expect(rowsOf([]).rows).toEqual([]);
  });

  it("gives a Mandatory text variable its name, type and mode, and no options or default", () => {
    expect(rowFields([ticket]).map(summary)).toEqual([
      {
        control: "text",
        path: "variables.0.name",
        testId: blueprintVariableTestIds.field(0, "name"),
      },
      {
        control: "select",
        path: "variables.0.type",
        testId: blueprintVariableTestIds.field(0, "type"),
        options: ["text", "true/false", "enum"],
      },
      {
        control: "select",
        path: "variables.0.mode",
        testId: blueprintVariableTestIds.field(0, "mode"),
        options: ["mandatory", "optional"],
      },
    ]);
  });

  it("shows the options of an enum variable only, as a list", () => {
    expect(fieldNamed(rowFields([ticket, kind], 1), "options")).toMatchObject({
      control: "list",
      path: ["variables", "1", "options"],
      testId: blueprintVariableTestIds.field(1, "options"),
    });
    expect(rowFields([fast]).map(({ path }) => path[2])).not.toContain("options");
  });

  it("shows the default of an Optional variable only", () => {
    expect(rowFields([ticket, kind]).map(({ path }) => path[2])).not.toContain("default");
    expect(rowFields([ticket, kind], 1).map(({ path }) => path[2])).not.toContain("default");
    expect(rowFields([env]).map(({ path }) => path[2])).toEqual([
      "name",
      "type",
      "mode",
      "default",
    ]);
  });

  it("asks a text variable's default as free text", () => {
    expect(summary(fieldNamed(rowFields([env]), "default"))).toEqual({
      control: "text",
      path: "variables.0.default",
      testId: blueprintVariableTestIds.field(0, "default"),
    });
  });

  it("picks a true/false variable's default from true and false", () => {
    expect(summary(fieldNamed(rowFields([ticket, fast], 1), "default"))).toEqual({
      control: "select",
      path: "variables.1.default",
      testId: blueprintVariableTestIds.field(1, "default"),
      options: ["true", "false"],
    });
  });

  it("picks an enum variable's default from its own options", () => {
    expect(summary(fieldNamed(rowFields([area]), "default"))).toEqual({
      control: "select",
      path: "variables.0.default",
      testId: blueprintVariableTestIds.field(0, "default"),
      options: ["web", "app"],
    });
  });

  it("labels every field, and calls the modes Mandatory and Optional", () => {
    const fields = rowFields([area]);
    const mode = fieldNamed(fields, "mode");
    const type = fieldNamed(fields, "type");
    if (mode.control !== "select" || type.control !== "select") throw new Error("expected selects");

    expect(fields.every(({ label }) => label.trim() !== "")).toBe(true);
    expect(mode.optionLabels).toEqual({ mandatory: "Mandatory", optional: "Optional" });
    expect(type.options.every((option) => (type.optionLabels[option] ?? "").trim() !== "")).toBe(
      true,
    );
  });

  it("names each field by the settings path its rule problems carry", () => {
    const broken: Variable[] = [
      { name: "bad name", type: "text", options: [], mode: "mandatory" },
      { name: "kind", type: "enum", options: [], mode: "mandatory" },
      { name: "env", type: "text", options: [], mode: "optional" },
    ];
    const problems = flowProblems(
      parseFlow({ ...inOneSession([agent("A")], []), settings: settingsWith(broken) }),
    ).filter(
      ({ node, container, field }) =>
        node === undefined && container === undefined && field !== undefined,
    );
    const paths = broken.flatMap((_, index) =>
      rowFields(broken, index).map(({ path }) => path.join(".")),
    );

    expect(problems.map(({ field }) => field)).toEqual([
      "variables.0.name",
      "variables.1.options",
      "variables.2.default",
    ]);
    expect(problems.every(({ field }) => paths.includes(field ?? ""))).toBe(true);
  });
});

describe("applyVariableSetting", () => {
  it("adds a Mandatory text variable with no name, starting the list when there is none", () => {
    const added = { name: "", type: "text", options: [], mode: "mandatory" };

    expect(applied(undefined, ["variables"], { row: "add" }).variables).toEqual([added]);
    expect(applied([ticket], ["variables"], { row: "add" }).variables).toEqual([ticket, added]);
  });

  it("removes one variable and keeps the rest in order", () => {
    expect(applied([ticket, kind, env], ["variables", "1"], { row: "remove" }).variables).toEqual([
      ticket,
      env,
    ]);
  });

  it("renames a variable, keeping a name the rules will report", () => {
    expect(applied([ticket], ["variables", "0", "name"], "issue").variables).toEqual([
      { ...ticket, name: "issue" },
    ]);
    expect(applied([ticket], ["variables", "0", "name"], "bad name").variables).toEqual([
      { ...ticket, name: "bad name" },
    ]);
  });

  it("changes a variable's type", () => {
    expect(applied([ticket], ["variables", "0", "type"], "enum").variables).toEqual([
      { ...ticket, type: "enum" },
    ]);
  });

  it("takes an enum's options one per line", () => {
    expect(
      applied([{ ...kind, options: [] }], ["variables", "0", "options"], "bug\n feature \n\n")
        .variables,
    ).toEqual([kind]);
  });

  it("makes a variable Optional and gives it a default", () => {
    const optional = applied([ticket], ["variables", "0", "mode"], "optional");
    const withDefault = applyVariableSetting(optional, ["variables", "0", "default"], "FD-1");

    expect(withDefault.variables).toEqual([{ ...ticket, mode: "optional", default: "FD-1" }]);
  });

  it("stores a true/false default as the text true or false", () => {
    expect(applied([fast], ["variables", "0", "default"], "false").variables).toEqual([
      { ...fast, default: "false" },
    ]);
  });

  it("drops the default when a variable becomes Mandatory", () => {
    expect(applied([env], ["variables", "0", "mode"], "mandatory").variables).toEqual([
      { name: "env", type: "text", options: [], mode: "mandatory" },
    ]);
  });

  it("leaves the other settings and the other variables as they were", () => {
    const next = applied([ticket, env], ["variables", "1", "default"], "prod");

    expect(next).toEqual({ ...flowSettings, variables: [ticket, { ...env, default: "prod" }] });
    expect(FlowSettings.parse(next)).toEqual(next);
  });
});
