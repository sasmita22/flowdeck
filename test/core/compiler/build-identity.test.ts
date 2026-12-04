import { describe, expect, it } from "vitest";
import {
  buildIdentity,
  buildIdentityFile,
  buildIdentitySchema,
} from "../../../src/core/compiler/build-identity.js";
import { buildRecord } from "../../../src/core/compiler/record.js";
import type { BuildWorktree } from "../../../src/core/compiler/build-identity.js";

const dir = "/fd-home/workspaces/0f3a9c2e-1111-2222-3333-444455556666";

const android: BuildWorktree = {
  container: "android",
  repo: "/repos/android",
  base: "main",
  branch: "flowdeck/fix-login-android",
  branchCreated: true,
  path: `${dir}/android`,
};

const ios: BuildWorktree = {
  container: "ios",
  repo: "/repos/ios",
  base: "develop",
  branch: "feat-y",
  branchCreated: false,
  path: `${dir}/ios`,
};

const identity = {
  name: "fix-login",
  createdAt: 1700,
  containers: [
    {
      container: "android",
      repo: "/repos/android",
      base: "main",
      branch: "flowdeck/fix-login-android",
      branchCreated: true,
      worktree: `${dir}/android`,
    },
  ],
};

const manifest = JSON.stringify({ hash: "h1", files: {}, containers: [] });

describe("buildIdentityFile", () => {
  it("is build.json", () => {
    expect(buildIdentityFile).toBe("build.json");
  });
});

describe("buildIdentitySchema", () => {
  it("parses a full identity", () => {
    expect(buildIdentitySchema.parse(identity)).toEqual(identity);
  });

  it("rejects an identity without a name", () => {
    const nameless = Object.fromEntries(Object.entries(identity).filter(([key]) => key !== "name"));

    expect(buildIdentitySchema.safeParse(nameless).success).toBe(false);
  });

  it.each(["container", "repo", "base", "branch", "branchCreated", "worktree"])(
    "rejects a container without its %s",
    (field) => {
      const [container] = identity.containers;
      const partial = Object.fromEntries(
        Object.entries(container ?? {}).filter(([key]) => key !== field),
      );

      expect(buildIdentitySchema.safeParse({ ...identity, containers: [partial] }).success).toBe(
        false,
      );
    },
  );

  it.each([
    { source: { flowId: "flow-1", version: 1 } },
    { blueprintId: "flow-1" },
    { blueprintName: "Bugfix" },
    { blueprintVersion: 3 },
    { blueprint: { name: "Bugfix", version: 3 } },
  ])("rejects an identity carrying a blueprint link: %o", (link) => {
    expect(buildIdentitySchema.safeParse({ ...identity, ...link }).success).toBe(false);
  });
});

describe("buildIdentity", () => {
  it("holds the name and the time it was given, and one entry per container worktree", () => {
    expect(
      buildIdentity({ name: "fix-login", createdAt: 1700, worktrees: [android, ios] }),
    ).toEqual({
      name: "fix-login",
      createdAt: 1700,
      containers: [
        {
          container: "android",
          repo: "/repos/android",
          base: "main",
          branch: "flowdeck/fix-login-android",
          branchCreated: true,
          worktree: `${dir}/android`,
        },
        {
          container: "ios",
          repo: "/repos/ios",
          base: "develop",
          branch: "feat-y",
          branchCreated: false,
          worktree: `${dir}/ios`,
        },
      ],
    });
  });

  it("agrees with the row buildRecord returns for the same build", () => {
    const record = buildRecord(dir, manifest, {
      id: "0f3a9c2e-1111-2222-3333-444455556666",
      name: "fix-login",
      repo: android.repo,
      base: android.base,
      branch: android.branch,
      branchCreated: android.branchCreated,
      values: {},
    });

    const made = buildIdentity({ name: record.name, createdAt: 1700, worktrees: [android] });

    expect(buildIdentitySchema.parse(made)).toEqual(made);
    expect(made.name).toBe(record.name);
    expect(made.containers).toEqual([
      expect.objectContaining({
        repo: record.repo,
        base: record.base,
        branch: record.branch,
        branchCreated: record.branchCreated,
      }),
    ]);
  });
});
