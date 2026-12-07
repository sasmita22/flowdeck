import type { Variable, VariableValues } from "../flow/variables.js";
import type { ProduceRow } from "../nodes/agent/settings.js";
import { namesAskedAtStart } from "../compiler/orchestrator.js";

export type CheckedValue = { ok: true; value: string | boolean } | { ok: false; reason: string };

export type Declaration = Omit<Variable, "default"> & { default?: string | boolean | undefined };

type Checked = Pick<Variable, "name" | "type" | "options">;

export function runValues(
  declarations: readonly Declaration[],
  file: VariableValues,
): Record<string, string | boolean> {
  const defaults = declarations.flatMap((variable) => {
    if (variable.mode !== "optional" || variable.default === undefined) return [];
    const checked = checkedValue(variable, variable.default);
    return checked.ok ? [[variable.name, checked.value] as const] : [];
  });
  return { ...Object.fromEntries(defaults), ...file };
}

const refused = (variable: Checked, takes: string, raw: unknown): CheckedValue => ({
  ok: false,
  reason: `${variable.name} takes ${takes}, not ${JSON.stringify(raw)}`,
});

export function checkedValue(variable: Checked, raw: unknown): CheckedValue {
  switch (variable.type) {
    case "true/false":
      if (raw === true || raw === "true") return { ok: true, value: true };
      if (raw === false || raw === "false") return { ok: true, value: false };
      return refused(variable, "true or false", raw);
    case "enum":
      return typeof raw === "string" && variable.options.includes(raw)
        ? { ok: true, value: raw }
        : refused(variable, `one of ${variable.options.join(", ")}`, raw);
    case "text":
      return typeof raw === "string" ? { ok: true, value: raw } : refused(variable, "text", raw);
  }
}

export function producedValues(
  answer: Record<string, unknown>,
  rows: readonly ProduceRow[],
  declarations: readonly Declaration[],
): Record<string, string | boolean> {
  const kept = rows.flatMap(({ variable: name }) => {
    const declared = declarations.find((variable) => variable.name === name);
    if (declared === undefined || !Object.hasOwn(answer, name)) return [];
    const checked = checkedValue(declared, answer[name]);
    return checked.ok ? [[name, checked.value] as const] : [];
  });
  return Object.fromEntries(kept);
}

export function missingAtStartLines(
  declarations: readonly Declaration[],
  values: Readonly<Record<string, string | boolean>>,
  produced: readonly string[],
): string[] {
  const unset = declarations.filter(({ name }) => !Object.hasOwn(values, name));
  const asked = namesAskedAtStart(unset, produced);
  return unset.flatMap((variable) => {
    if (asked.includes(variable.name)) {
      return [`${variable.name} (${variable.type}) was not given: ask the user for its value.`];
    }
    if (variable.mode !== "optional") return [];
    const kept =
      variable.default === undefined
        ? "that it stays unset"
        : `its default, ${String(variable.default)},`;
    return [`${variable.name} (${variable.type}) was not given: confirm ${kept} with the user.`];
  });
}
