import { describe, expect, it } from "vitest";
import { type BuildDeps, type BuildResult } from "../../../src/core/compiler/build.js";
import {
  workspaceListing,
  workspaceRootFiles,
  type VerifyFileSystem,
} from "../../../src/core/compiler/verify.js";
import { FakeFileSystem } from "../../fakes/fake-file-system.js";
import { build } from "../../fixtures/build.js";
import { agent, onMainFlow, thenWire } from "../../fixtures/flow-builders.js";

const home = "/fd-home";
const sample = () => onMainFlow([agent("p"), agent("a")], [thenWire("p", "a")]);
const workspace: BuildDeps["workspace"] = {
  id: "b1111111-0000-4000-8000-000000000001",
  name: "fix-login",
  repo: "/work/carousell-web",
  base: "main",
  branch: "flowdeck/fix-login",
  branchCreated: true,
  runLogScript: "flowdeck-run-log",
  workspaceRunScript: "flowdeck-workspace-run",
  values: {},
};
const succeeded = (result: BuildResult) => {
  if (!result.ok) throw new Error("build failed");
  return result;
};

const built = async () => {
  const fs = new FakeFileSystem();
  const { dir, hash } = succeeded(await build(sample(), { fs, home, workspace }));
  return { fs, dir, hash };
};

const enoent = () =>
  Object.assign(new Error("ENOENT: no such directory"), { code: "ENOENT" }) as Error;

const failingList = (error: Error): VerifyFileSystem => ({
  list: async () => {
    throw error;
  },
  folders: async () => [],
  readFile: async () => "",
});

describe("workspaceListing", () => {
  it("lists the plugin and the named root files that exist, never the repository folder", async () => {
    const { fs, dir } = await built();
    await fs.writeFile(`${dir}/sessions/main/repo/README.md`, "a repo file");
    await fs.writeFile(
      `${dir}/sessions/main/repo/plugin/agents/a.md`,
      "a repo file named like ours",
    );
    await fs.writeFile(`${dir}/sessions/main/repo/manifest.json`, "{}");
    const plugins = await Promise.all(
      ["workspace", "sessions/main"].map(async (root) =>
        (await fs.list(`${dir}/${root}/plugin`)).map((path) => `${root}/plugin/${path}`),
      ),
    );
    const skills = (await fs.list(`${dir}/.claude/skills`)).map((path) => `.claude/skills/${path}`);
    const roots = ["workspace", "sessions/main"].flatMap((root) => [
      `${root}/CLAUDE.md`,
      `${root}/settings.json`,
    ]);

    const listing = await workspaceListing(fs, dir, [
      "manifest.json",
      "build-report.json",
      "absent.json",
    ]);

    expect(plugins.flat().length).toBeGreaterThan(0);
    expect([...(listing?.paths ?? [])].sort()).toStrictEqual(
      ["manifest.json", "build-report.json", ...roots, ...plugins.flat(), ...skills].sort(),
    );
  });
});

describe("workspaceListing per container", () => {
  const dir = "/fd-home/workspaces/b-two";
  const ours = [
    "manifest.json",
    "workspace/CLAUDE.md",
    "workspace/settings.json",
    "workspace/plugin/.claude-plugin/plugin.json",
    "workspace/plugin/skills/run/SKILL.md",
    "sessions/android/CLAUDE.md",
    "sessions/android/settings.json",
    "sessions/android/plugin/.claude-plugin/plugin.json",
    "sessions/android/plugin/agents/plan.md",
    "sessions/android/plugin/skills/run/SKILL.md",
    "sessions/ios/CLAUDE.md",
    "sessions/ios/settings.json",
    "sessions/ios/plugin/agents/plan.md",
    "sessions/ios/plugin/skills/run/SKILL.md",
  ];
  const repoFiles = [
    "sessions/android/android/README.md",
    "sessions/android/android/CLAUDE.md",
    "sessions/android/android/settings.json",
    "sessions/android/android/plugin/agents/plan.md",
    "sessions/ios/ios/src/App.swift",
  ];

  it("lists the workspace and every session's plugin, settings and CLAUDE.md, never a session's worktree", async () => {
    const fs = new FakeFileSystem(
      Object.fromEntries([...ours, ...repoFiles].map((path) => [`${dir}/${path}`, path])),
    );

    const listing = await workspaceListing(fs, dir, workspaceRootFiles);

    expect([...(listing?.paths ?? [])].sort()).toStrictEqual([...ours].sort());
  });
});

describe("workspaceListing of a workspace laid out at its root", () => {
  const dir = "/fd-home/workspaces/b-root";
  const ours = [
    "manifest.json",
    "flow.json",
    "workspace/CLAUDE.md",
    "workspace/settings.json",
    "workspace/plugin/skills/run/SKILL.md",
    "sessions/android/CLAUDE.md",
    "sessions/android/settings.json",
    "sessions/android/plugin/agents/plan.md",
  ];
  const notOurs = [
    "android/README.md",
    "android/CLAUDE.md",
    "android/flow.json",
    "android/plugin/agents/plan.md",
    "runs/active",
    "runs/FD-1/state.json",
    "runs/FD-1/events.jsonl",
    "runs/FD-1/handoff/plan.md",
  ];

  it("lists flow.json with the manifest, never a worktree at the root or anything under runs/", async () => {
    const fs = new FakeFileSystem(
      Object.fromEntries([...ours, ...notOurs].map((path) => [`${dir}/${path}`, path])),
    );

    const listing = await workspaceListing(fs, dir, workspaceRootFiles);

    expect(workspaceRootFiles).toContain("flow.json");
    expect([...(listing?.paths ?? [])].sort()).toStrictEqual([...ours].sort());
  });
});

describe("workspaceListing of a folder it cannot list", () => {
  it("lists nothing when the workspace does not exist", async () => {
    expect(
      await workspaceListing(failingList(enoent()), `${home}/workspaces/gone`, workspaceRootFiles),
    ).toBeUndefined();
  });

  it("rethrows any other error from listing the folder", async () => {
    const error = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

    await expect(
      workspaceListing(failingList(error), `${home}/workspaces/x`, workspaceRootFiles),
    ).rejects.toBe(error);
  });
});
