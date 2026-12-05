import { describe, expect, it } from "vitest";
import { sessionEnvNames, shellQuote } from "../../../src/core/compiler/hook-settings.js";
import {
  containerSessionName,
  hubNameOf,
  sessionEnvExports,
  sessionPrefix,
} from "../../../src/core/run/session-names.js";

const workspaceId = "b1111111-0000-4000-8000-000000000187";
const sessionName = /^fd-[A-Za-z0-9_-]+$/;

describe("containerSessionName", () => {
  it("joins the prefix, the workspace id and the slug", () => {
    expect(containerSessionName("fd", workspaceId, "ios")).toBe(`fd-${workspaceId}-ios`);
  });

  it.each(["web.app", "web/app", "web app"])("sanitises the slug %j", (slug) => {
    const name = containerSessionName("fd", workspaceId, slug);

    expect(name).toBe(`fd-${workspaceId}-web-app`);
    expect(name).toMatch(sessionName);
  });

  it("gives the same slug in two workspaces two names", () => {
    const other = "c2222222-0000-4000-8000-000000000187";

    expect(containerSessionName("fd", workspaceId, "ios")).not.toBe(
      containerSessionName("fd", other, "ios"),
    );
  });

  it("keeps a manual-test prefix", () => {
    expect(containerSessionName("fd-mt-187", workspaceId, "ios")).toMatch(sessionName);
  });
});

describe("sessionPrefix", () => {
  it("takes a prefix that starts fd-", () => {
    expect(sessionPrefix("fd-mt-187")).toBe("fd-mt-187");
  });

  it.each([undefined, "", "mt", "fd-", "fd-a b"])("falls back to fd for %j", (value) => {
    expect(sessionPrefix(value)).toBe("fd");
  });
});

describe("hubNameOf", () => {
  const agents = JSON.stringify([
    {
      id: "336dc463",
      cwd: "/work/other",
      kind: "background",
      startedAt: 1787241342763,
      sessionId: "s-background",
      name: "a background job",
      state: "blocked",
    },
    {
      pid: 4784,
      cwd: "/work/ws",
      kind: "interactive",
      startedAt: 1796263813957,
      sessionId: "s-hub",
      name: "hub-name",
      status: "busy",
    },
  ]);

  it("returns the name of the session with the id", () => {
    expect(hubNameOf(agents, "s-hub")).toBe("hub-name");
  });

  it.each([
    ["no session with the id", agents, "s-gone"],
    ["text that is not JSON", "not json {", "s-hub"],
    ["JSON that is not a list", JSON.stringify({ sessionId: "s-hub", name: "hub-name" }), "s-hub"],
    ["an entry with an empty name", JSON.stringify([{ sessionId: "s-hub", name: "" }]), "s-hub"],
  ])("returns nothing for %s", (_case, text, id) => {
    expect(hubNameOf(text, id)).toBeUndefined();
  });
});

describe("sessionEnvExports", () => {
  const names = [
    { slug: "ios", name: `fd-${workspaceId}-ios` },
    { slug: "web app", name: `fd-${workspaceId}-web-app` },
  ];
  const statesPath = "/w s/runs/session-states";
  const variables = sessionEnvNames(names.map(({ slug }) => ({ kind: "session", slug })));
  const tmuxOf = (slug: string) => variables.get(slug)?.tmux ?? "";

  it("exports each container's tmux name and the states file, and no hub name", () => {
    expect(sessionEnvExports({ names, statesPath })).toEqual([
      `export ${tmuxOf("ios")}=${shellQuote(`fd-${workspaceId}-ios`)}`,
      `export ${tmuxOf("web app")}=${shellQuote(`fd-${workspaceId}-web-app`)}`,
      `export FD_SESSION_STATES=${shellQuote(statesPath)}`,
    ]);
  });
});
