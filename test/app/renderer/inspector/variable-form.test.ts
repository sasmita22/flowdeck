import { describe, expect, it } from "vitest";
import {
  addOutput,
  applyOutputSetting,
  applyVariableSetting,
  describeVariableFields,
  outputRows,
  removeOutput,
  variableSections,
} from "../../../../src/app/renderer/inspector/variable-form.js";
import type {
  FieldDescription,
  FieldValue,
} from "../../../../src/app/renderer/inspector/schema-form.js";
import { blueprintVariableTestIds } from "../../../../src/app/renderer/test-ids.js";
import { flowProblems } from "../../../../src/core/compiler/flow-problems.js";
import { FlowSettings, parseFlow } from "../../../../src/core/flow/schema.js";
import type { Variable } from "../../../../src/core/flow/variables.js";
import {
  agent,
  flow,
  flowSettings,
  inOneSession,
  workspaceFlow,
} from "../../../fixtures/flow-builders.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";

const deepFreeze = <T>(value: T): T => {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};

const ticket: Variable = {
  name: "ticket",
  type: "text",
  options: [],
  mode: "mandatory",
  role: "internal",
};
const kind: Variable = {
  name: "kind",
  type: "enum",
  options: ["bug", "feature"],
  mode: "mandatory",
  role: "internal",
};
const env: Variable = {
  name: "env",
  type: "text",
  options: [],
  mode: "optional",
  default: "dev",
  role: "internal",
};
const fast: Variable = {
  name: "fast",
  type: "true/false",
  options: [],
  mode: "optional",
  default: "true",
  role: "internal",
};
const area: Variable = {
  name: "area",
  type: "enum",
  options: ["web", "app"],
  mode: "optional",
  default: "web",
  role: "internal",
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

const applied = (
  variables: Variable[] | undefined,
  path: string[],
  value: FieldValue,
  role?: Variable["role"],
) =>
  applyVariableSetting(
    deepFreeze(variables === undefined ? { ...flowSettings } : settingsWith(variables)),
    path,
    value,
    role,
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
    const added = { name: "", type: "text", options: [], mode: "mandatory", role: "internal" };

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
      { name: "env", type: "text", options: [], mode: "mandatory", role: "internal" },
    ]);
  });

  it("leaves the other settings and the other variables as they were", () => {
    const next = applied([ticket, env], ["variables", "1", "default"], "prod");

    expect(next).toEqual({ ...flowSettings, variables: [ticket, { ...env, default: "prod" }] });
    expect(FlowSettings.parse(next)).toEqual(next);
  });
});

const strict: Variable = {
  name: "strict",
  type: "true/false",
  options: [],
  mode: "mandatory",
  role: "input",
};
const tone: Variable = {
  name: "tone",
  type: "text",
  options: [],
  mode: "optional",
  default: "short",
  role: "input",
};
const verdict: Variable = {
  name: "verdict",
  type: "enum",
  options: ["pass", "fail"],
  mode: "mandatory",
  role: "internal",
};
const declared = [verdict, strict, ticket, tone];

const libraryDeclaring = (variables: Variable[]) =>
  flow([], [], settingsWith(variables), { containers: [] });

const sectionIndices = (sections: ReturnType<typeof variableSections>) =>
  sections.map(({ role, label, rows }) => ({ role, label, rows: rows.map(({ index }) => index) }));

describe("variableSections", () => {
  it("gives a library Inputs and Variables, each row at its index in the one list", () => {
    expect(sectionIndices(variableSections(libraryDeclaring(declared)))).toEqual([
      { role: "input", label: "Inputs", rows: [1, 3] },
      { role: "internal", label: "Variables", rows: [0, 2] },
    ]);
  });

  it("gives a library both sections when it declares nothing", () => {
    expect(sectionIndices(variableSections(libraryDeclaring([])))).toEqual([
      { role: "input", label: "Inputs", rows: [] },
      { role: "internal", label: "Variables", rows: [] },
    ]);
  });

  it("gives a workflow one Variables section with every declaration", () => {
    expect(sectionIndices(variableSections(workspaceFlow([], [], settingsWith(declared))))).toEqual(
      [{ role: "internal", label: "Variables", rows: [0, 1, 2, 3] }],
    );
  });

  it("describes each row as the Variables row of the same index, addressed by that index", () => {
    const [inputs] = variableSections(libraryDeclaring(declared));
    const toneRow = inputs?.rows.find(({ index }) => index === 3);

    expect(toneRow?.removeTestId).toBe(blueprintVariableTestIds.remove(3));
    expect(toneRow?.fields.map(summary)).toEqual([
      {
        control: "text",
        path: "variables.3.name",
        testId: blueprintVariableTestIds.field(3, "name"),
      },
      {
        control: "select",
        path: "variables.3.type",
        testId: blueprintVariableTestIds.field(3, "type"),
        options: ["text", "true/false", "enum"],
      },
      {
        control: "select",
        path: "variables.3.mode",
        testId: blueprintVariableTestIds.field(3, "mode"),
        options: ["mandatory", "optional"],
      },
      {
        control: "text",
        path: "variables.3.default",
        testId: blueprintVariableTestIds.field(3, "default"),
      },
    ]);
  });
});

describe("applyVariableSetting in a section", () => {
  const added = { name: "", type: "text", options: [], mode: "mandatory" };

  it.each<Variable["role"]>(["input", "internal"])(
    "adds a declaration with role %s from that section's add button",
    (role) => {
      expect(applied([ticket], ["variables"], { row: "add" }, role).variables).toEqual([
        ticket,
        { ...added, role },
      ]);
    },
  );

  it("edits the declaration at the row's index only, keeping every role", () => {
    expect(applied(declared, ["variables", "1", "name"], "strictly").variables).toEqual([
      verdict,
      { ...strict, name: "strictly" },
      ticket,
      tone,
    ]);
  });

  it("removes the row at its index and keeps the others in their sections", () => {
    expect(applied(declared, ["variables", "1"], { row: "remove" }).variables).toEqual([
      verdict,
      ticket,
      tone,
    ]);
  });
});

describe("a library's Outputs", () => {
  const note: Variable = { ...ticket, name: "note" };
  const topic: Variable = { ...ticket, name: "topic", role: "input" };
  const kinds = libraryGiving([kind]);
  const outputs = [
    { name: "note", source: "note" },
    { name: "kind", source: "review-kind" },
    { name: "lost", source: "gone" },
  ];
  const library = flow(
    [
      agent("write", { settings: { produces: [{ variable: "note", write: "a note" }] } }),
      reviewUse("review", { kind: "review-kind" }),
    ],
    [],
    { ...flowSettings, variables: [note, topic], outputs },
    { containers: [] },
  );
  const settings = deepFreeze({ ...flowSettings, variables: [note, topic], outputs });

  it("gives one row per Output with its owned sources and the type of its source", () => {
    const sources = ["note", "review-kind"];

    expect(outputRows(library, kinds)).toEqual([
      { index: 0, name: "note", source: "note", sources, type: "text", options: [] },
      {
        index: 1,
        name: "kind",
        source: "review-kind",
        sources,
        type: "enum",
        options: ["bug", "feature"],
      },
      { index: 2, name: "lost", source: "gone", sources, options: [] },
    ]);
  });

  it("gives no rows to a blueprint with no Outputs", () => {
    expect(outputRows(libraryDeclaring([note]), kinds)).toEqual([]);
  });

  it("adds an Output with an empty name and no source", () => {
    expect(addOutput(settings)).toEqual({
      ...settings,
      outputs: [...outputs, { name: "", source: "" }],
    });
    expect(addOutput(deepFreeze({ ...flowSettings })).outputs).toEqual([{ name: "", source: "" }]);
  });

  it("renames an Output and sets its source, at its index only", () => {
    expect(applyOutputSetting(settings, 0, "name", "summary").outputs).toEqual([
      { name: "summary", source: "note" },
      outputs[1],
      outputs[2],
    ]);
    expect(applyOutputSetting(settings, 2, "source", "note").outputs).toEqual([
      outputs[0],
      outputs[1],
      { name: "lost", source: "note" },
    ]);
  });

  it("removes an Output at its index", () => {
    expect(removeOutput(settings, 1).outputs).toEqual([outputs[0], outputs[2]]);
  });

  it("leaves the declared variables as they are", () => {
    for (const edited of [
      addOutput(settings),
      applyOutputSetting(settings, 0, "name", "summary"),
      removeOutput(settings, 0),
    ]) {
      expect(edited.variables).toEqual([note, topic]);
    }
  });
});
