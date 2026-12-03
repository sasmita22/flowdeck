import { describe, expect, it } from "vitest";
import {
  repoFolder,
  runsFolder,
  sessionFolder,
  sessionFolderFor,
  sessionWorktree,
  workspaceFolder,
} from "../../../src/core/run/workspace.js";

describe("repoFolder", () => {
  it.each([
    ["/work/carousell-web", "carousell-web"],
    ["/work/carousell-web/", "carousell-web"],
    ["/work/carousell-web//", "carousell-web"],
    ["shop", "shop"],
  ])("names %s by its last folder, %s", (repo, folder) => {
    expect(repoFolder(repo)).toBe(folder);
  });
});

describe("container folders", () => {
  const dir = "/fd/builds/fix-login";

  it("puts the workspace folder at the build's workspace", () => {
    expect(workspaceFolder(dir)).toBe("/fd/builds/fix-login/workspace");
  });

  it("puts a session's folder under sessions by its slug", () => {
    expect(sessionFolder(dir, "android")).toBe("/fd/builds/fix-login/sessions/android");
  });

  it("puts a session's worktree at the build's root under its slug", () => {
    expect(sessionWorktree("/h/workspaces/b1", "android")).toBe("/h/workspaces/b1/android");
  });

  it("finds a session's folder from the workspace folder and its worktree", () => {
    expect(sessionFolderFor(workspaceFolder("/h/workspaces/b1"), "/h/workspaces/b1/android")).toBe(
      "/h/workspaces/b1/sessions/android",
    );
  });

  it("puts the runs folder at the build's root", () => {
    expect(runsFolder("/h/workspaces/b1")).toBe("/h/workspaces/b1/runs");
  });
});
