import type { Variable } from "../flow/variables.js";

const quoted = (value: string): string =>
  /^[^\s"'\\]+$/.test(value) && !value.startsWith("-")
    ? value
    : `"${value.replace(/["\\]/g, "\\$&")}"`;

export function runCommandLine(
  brief: string,
  variables: readonly Variable[],
  values: Readonly<Record<string, string | undefined>>,
): string {
  const flags = variables.flatMap(({ name }) => {
    const value = values[name];
    return value === undefined || value === "" ? [] : [`--${name} ${quoted(value)}`];
  });
  return ["/flowdeck:run", brief, ...flags].join(" ");
}
