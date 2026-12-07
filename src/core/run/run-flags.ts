import type { Variable } from "../flow/variables.js";
import { checkedValue } from "./run-variables.js";

export type RunFlags =
  | { ok: true; brief: string; values: Record<string, string | boolean> }
  | { ok: false; reason: string };

type Token = { start: number; end: number; text: string; quoted: boolean };

const closingQuote = (text: string, open: number): number => {
  const quote = text[open];
  for (let at = open + 1; at < text.length; at++) {
    if (quote === '"' && text[at] === "\\") at++;
    else if (text[at] === quote) return at;
  }
  return -1;
};

const unquoted = (inner: string, quote: string): string =>
  quote === '"' ? inner.replace(/\\(["\\])/g, "$1") : inner;

function tokens(text: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  while (at < text.length) {
    if (/\s/.test(text[at] ?? "")) {
      at++;
      continue;
    }
    const quote = text[at] ?? "";
    const close = quote === '"' || quote === "'" ? closingQuote(text, at) : -1;
    if (close !== -1) {
      found.push({
        start: at,
        end: close + 1,
        text: unquoted(text.slice(at + 1, close), quote),
        quoted: true,
      });
      at = close + 1;
      continue;
    }
    const end = text.slice(at).search(/\s/);
    const stop = end === -1 ? text.length : at + end;
    found.push({ start: at, end: stop, text: text.slice(at, stop), quoted: false });
    at = stop;
  }
  return found;
}

const isFlag = (token: Token): boolean => !token.quoted && /^--[A-Za-z0-9]/.test(token.text);

export function runFlags(
  text: string,
  variables: readonly Pick<Variable, "name" | "type" | "options">[],
): RunFlags {
  const all = tokens(text);
  const values: Record<string, string | boolean> = {};
  const removed: [number, number][] = [];
  for (let index = 0; index < all.length; index++) {
    const token = all[index];
    if (token === undefined || !isFlag(token)) continue;
    const name = token.text.slice(2);
    const variable = variables.find((declared) => declared.name === name);
    if (variable === undefined) {
      return {
        ok: false,
        reason: `No variable is called ${name}, so ${token.text} is unknown; quote it to keep it in the brief, or see /flowdeck:help for this build's flags`,
      };
    }
    const value = all[index + 1];
    if (value === undefined || isFlag(value)) {
      return { ok: false, reason: `${token.text} needs a value` };
    }
    if (Object.hasOwn(values, name)) {
      return { ok: false, reason: `${token.text} is given more than once; give it once` };
    }
    const checked = checkedValue(variable, value.text);
    if (!checked.ok) return checked;
    values[name] = checked.value;
    removed.push([token.start, value.end]);
    index++;
  }
  const kept: string[] = [];
  let from = 0;
  for (const [start, end] of [...removed, [text.length, text.length] as [number, number]]) {
    kept.push(text.slice(from, start).trim());
    from = end;
  }
  const brief = kept.filter((part) => part !== "").join(" ");
  return { ok: true, brief: brief === "" ? text : brief, values };
}
