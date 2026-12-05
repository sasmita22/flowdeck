import { z } from "zod";
import { sessionEnvNames, sessionStatesVariable, shellQuote } from "../compiler/hook-settings.js";

const defaultPrefix = "fd";
const prefixPattern = /^fd(-[A-Za-z0-9_]+)+$/;

export const sessionPrefix = (value: string | undefined): string =>
  value !== undefined && prefixPattern.test(value) ? value : defaultPrefix;

export const containerSessionName = (prefix: string, workspaceId: string, slug: string): string =>
  `${prefix}-${workspaceId}-${slug.replace(/[^A-Za-z0-9_-]/g, "-")}`;

const listedSession = z.object({ sessionId: z.string(), name: z.string().min(1) });

const parsedJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export function hubNameOf(text: string, sessionId: string): string | undefined {
  const listed = parsedJson(text);
  if (!Array.isArray(listed)) return undefined;
  return listed
    .flatMap((entry) => {
      const parsed = listedSession.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    })
    .find((session) => session.sessionId === sessionId)?.name;
}

export type ContainerSessionName = { slug: string; name: string };

export function sessionEnvExports({
  names,
  statesPath,
}: {
  names: readonly ContainerSessionName[];
  statesPath: string;
}): string[] {
  const variables = sessionEnvNames(names.map(({ slug }) => ({ kind: "session" as const, slug })));
  return [
    ...names.flatMap(({ slug, name }) => {
      const variable = variables.get(slug)?.tmux;
      return variable === undefined ? [] : [`export ${variable}=${shellQuote(name)}`];
    }),
    `export ${sessionStatesVariable}=${shellQuote(statesPath)}`,
  ];
}
