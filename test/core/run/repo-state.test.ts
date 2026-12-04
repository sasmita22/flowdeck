import { describe, expect, it } from "vitest";
import { repoStateSchema, type RepoState } from "../../../src/core/run/repo-state.js";

const onDev: RepoState = {
  kind: "read",
  branch: "dev",
  head: "abc1234",
  upstream: { name: "origin/dev", ahead: 0, behind: 1 },
  staged: 0,
  unstaged: 2,
  untracked: 1,
};

describe("repoStateSchema", () => {
  it("parses a read state", () => {
    expect(repoStateSchema.parse(onDev)).toEqual(onDev);
  });

  it("parses an unreadable state", () => {
    expect(repoStateSchema.parse({ kind: "unreadable" })).toEqual({ kind: "unreadable" });
  });

  it("rejects a negative count", () => {
    expect(repoStateSchema.safeParse({ ...onDev, unstaged: -1 }).success).toBe(false);
  });

  it("rejects a negative ahead count", () => {
    expect(
      repoStateSchema.safeParse({
        ...onDev,
        upstream: { name: "origin/dev", ahead: -1, behind: 0 },
      }).success,
    ).toBe(false);
  });
});
