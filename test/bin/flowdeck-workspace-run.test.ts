import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NodeFileSystem } from "../../src/adapters/node-fs/node-file-system.js";
import {
  layDown,
  lockBuild,
  lockedFiles,
  workspaceDir,
  type BuildDeps,
} from "../../src/core/compiler/build.js";
import type { Manifest } from "../../src/core/compiler/lower.js";
import { withPluginCopies } from "../../src/core/compiler/plugin-copies.js";
import { verify } from "../../src/core/compiler/verify.js";
import { parseFlow, type Flow } from "../../src/core/flow/schema.js";
import {
  activeRunPath,
  resumeCommand,
  runFolder,
  runStateSchema,
  stateLockFile,
  stopFilePath,
  type RunState,
} from "../../src/core/run/run-folder.js";
import { runsFolder, sessionWorktree } from "../../src/core/run/workspace.js";
import { sessionsWorkflow, wire } from "../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../fixtures/tmp-repo.js";

const scriptPath = fileURLToPath(new URL("../../bin/flowdeck-workspace-run.ts", import.meta.url));
const runLogPath = fileURLToPath(new URL("../../bin/flowdeck-run-log.ts", import.meta.url));
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/hooks/${name}`, import.meta.url), "utf8"));

const guardPrefix = "The Flowdeck run guard could not check this call";
const slug = "web";
const buildBranch = "flowdeck/fix-login";

const deps = (repo: string): BuildDeps["workspace"] => ({
  id: "b1111111-0000-4000-8000-000000000183",
  name: "fix-login",
  repo,
  base: "main",
  branch: buildBranch,
  branchCreated: true,
  values: {},
  runLogScript: "flowdeck-run-log",
  workspaceRunScript: "flowdeck-workspace-run",
});

const chainedFlow = (workspace: string[], repo: string): Flow => {
  const base = sessionsWorkflow([{ name: slug, repo, branch: "main", members: ["Review"] }], {
    workspace,
  });
  return parseFlow({
    ...base,
    wires: [
      ...base.wires.filter((each) => each.from.node !== "workspace-1"),
      wire("workspace-1", "flow-out", "session-1", "flow-in"),
      wire("session-1", "flow-out", "canvas-stop", "in"),
    ],
  });
};

const plan = "workspace-1-plan";
const buildStep = "workspace-1-build";
const check = "workspace-1-check";
const review = "session-1-review";

type Result = { status: number | null; stdout: string; stderr: string };

const nodeArgs = (script: string, args: readonly string[]) => [
  "--import",
  tsxLoader,
  script,
  ...args,
];

const startProcess = (script: string, args: readonly string[], input: string) => {
  const child = spawn(process.execPath, nodeArgs(script, args), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  const closed = new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout }));
  });
  child.stdin.end(input);
  return { child, closed };
};

const deniedReason = (stdout: string): string | undefined => {
  if (stdout.trim() === "") return undefined;
  const parsed = JSON.parse(stdout) as {
    hookSpecificOutput: Record<string, unknown>;
  };
  expect(parsed).toStrictEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.any(String),
    },
  });
  return parsed.hookSpecificOutput["permissionDecisionReason"] as string;
};

const contextOf = (stdout: string): string => {
  const parsed = JSON.parse(stdout) as { hookSpecificOutput: Record<string, unknown> };
  expect(parsed.hookSpecificOutput["hookEventName"]).toBe("SessionStart");
  return String(parsed.hookSpecificOutput["additionalContext"]);
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

describe("flowdeck-workspace-run", () => {
  let home: string;
  let ws: string;
  let repo: TmpRepo;

  const run = (mode: string, args: readonly string[] = [], input = ""): Result => {
    const result = spawnSync(process.execPath, nodeArgs(scriptPath, [mode, ws, ...args]), {
      input,
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const runLog = (payload: Record<string, unknown>) =>
    spawnSync(process.execPath, nodeArgs(runLogPath, [ws]), {
      input: JSON.stringify(payload),
      encoding: "utf8",
    });

  const lay = async (workspace: string[]) => {
    const laid = await layDown(chainedFlow(workspace, repo.path), {
      home,
      workspace: deps(repo.path),
    });
    if (!laid.ok) throw new Error(JSON.stringify(laid.errors));
    const manifest = JSON.parse(
      laid.files.find((file) => file.path === "manifest.json")?.content ?? "",
    ) as Manifest;
    ws = workspaceDir(home, deps(repo.path).id);
    const { hash } = await lockBuild(
      new NodeFileSystem(),
      ws,
      lockedFiles(withPluginCopies(laid.files, manifest.containers), manifest),
    );
    return { hash, files: laid.files };
  };

  const dispatch = (node: string | undefined, extra: Record<string, unknown> = {}) => ({
    ...fixture("pre-tool-use.json"),
    cwd: ws,
    tool_name: "Agent",
    tool_input: {
      description: "Run a step",
      prompt: node === undefined ? "Go" : `NODE ${node}\nGo`,
      subagent_type: "fix-login-workspace:plan",
    },
    ...extra,
  });

  const ended = (node: string, ok: boolean) => {
    const failure = fixture("post-tool-use-failure.json");
    delete failure["agent_id"];
    delete failure["agent_type"];
    const base = ok ? fixture("post-tool-use-agent.json") : failure;
    return {
      ...base,
      cwd: ws,
      tool_name: "Agent",
      tool_input: {
        description: "Run a step",
        prompt: `NODE ${node}\nGo`,
        subagent_type: "fix-login-workspace:plan",
      },
    };
  };

  const guard = (payload: unknown) => run("guard", [], JSON.stringify(payload));
  const outcome = (payload: unknown) => run("outcome", [], JSON.stringify(payload));
  const open = (brief: string) => run("open", [], brief);

  const step = (node: string) => {
    expect(deniedReason(guard(dispatch(node)).stdout)).toBeUndefined();
    expect(outcome(ended(node, true)).status).toBe(0);
  };

  const active = () => readFileSync(activeRunPath(ws), "utf8").trim();
  const stateOf = (name: string): RunState =>
    runStateSchema.parse(JSON.parse(readFileSync(`${runFolder(ws, name)}/state.json`, "utf8")));
  const runsListing = () =>
    existsSync(runsFolder(ws)) ? readdirSync(runsFolder(ws), { recursive: true }).sort() : null;

  const startSession = (sessionId: string, source = "startup") =>
    runLog({ hook_event_name: "SessionStart", session_id: sessionId, source });

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "fd-workspace-run-")));
    repo = await createTmpRepo({ commit: true });
  });

  afterEach(async () => {
    rmSync(home, { recursive: true, force: true });
    await repo.cleanup();
  });

  describe("open", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
    });

    it.each(["", "   \n"])("refuses the brief %j and leaves runs/ unchanged", (brief) => {
      const before = runsListing();

      const result = open(brief);

      expect(result.status).toBe(1);
      expect(result.stdout.trim()).not.toBe("");
      expect(runsListing()).toEqual(before);
    });

    it("names the run after the ticket id in the brief", () => {
      const result = open("FD-12 fix the login");

      expect(result.status).toBe(0);
      expect(active()).toBe("FD-12");
      expect(stateOf("FD-12")).toMatchObject({ status: "running", frontier: [plan] });
    });

    it("refuses a second run while one is running, printing its resume command", () => {
      open("FD-12 fix the login");
      startSession("s-12");
      const before = runsListing();

      const result = open("FD-13 another brief");

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(resumeCommand(ws, "s-12"));
      expect(runsListing()).toEqual(before);
    });
  });

  describe("guard", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
    });

    it("denies a dispatch without a NODE line", () => {
      const reason = deniedReason(guard(dispatch(undefined)).stdout);

      expect(reason).toContain("NODE");
    });

    it("denies a step that is not next, naming the steps that are", () => {
      const reason = deniedReason(guard(dispatch(check)).stdout);

      expect(reason).toContain(check);
      expect(reason).toContain(plan);
    });

    it("allows two retries of a failed step and fails the run on the third", () => {
      expect(deniedReason(guard(dispatch(plan)).stdout)).toBeUndefined();
      outcome(ended(plan, false));
      for (const retry of [1, 2]) {
        expect(deniedReason(guard(dispatch(plan)).stdout), `retry ${retry}`).toBeUndefined();
        outcome(ended(plan, false));
      }

      const reason = deniedReason(guard(dispatch(plan)).stdout);

      expect(reason).toContain(plan);
      expect(stateOf("FD-12")).toMatchObject({ status: "failed", failed: plan });
    });

    it("denies a dispatch once the run has a stop file", () => {
      expect(run("stop").status).toBe(0);
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(true);

      expect(deniedReason(guard(dispatch(plan)).stdout)).toContain("FD-12");
    });

    it("prints nothing for an allowed dispatch or an ordinary tool call", () => {
      expect(guard(dispatch(plan))).toMatchObject({ status: 0, stdout: "" });
      expect(guard({ ...fixture("pre-tool-use.json"), cwd: ws })).toMatchObject({
        status: 0,
        stdout: "",
      });
    });

    it("prints nothing when no run is active", () => {
      expect(run("close").status).toBe(0);

      expect(guard(dispatch(undefined))).toMatchObject({ status: 0, stdout: "" });
    });

    it.each([
      ["stdin that is not JSON", () => run("guard", [], "not json {")],
      [
        "an unreadable flow.json",
        () => {
          writeFileSync(join(ws, "flow.json"), "not json {");
          return guard(dispatch(plan));
        },
      ],
      [
        "a state.json that fails its schema",
        () => {
          writeFileSync(`${runFolder(ws, "FD-12")}/state.json`, "{}");
          return guard(dispatch(plan));
        },
      ],
    ])("denies the call for %s while a run is active", (_name, call) => {
      const reason = deniedReason(call().stdout);

      expect(reason?.startsWith(guardPrefix)).toBe(true);
    });
  });

  describe("outcome", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      guard(dispatch(plan));
    });

    it("moves the run past a step that ended", () => {
      expect(outcome(ended(plan, true)).status).toBe(0);

      expect(stateOf("FD-12")).toMatchObject({ step: plan, frontier: [buildStep], failed: null });
    });

    it("marks the step failed when it ended in a failure", () => {
      expect(outcome(ended(plan, false)).status).toBe(0);

      expect(stateOf("FD-12")).toMatchObject({ step: plan, failed: plan });
    });

    it("waits for a held state lock before it writes", async () => {
      const lock = `${runFolder(ws, "FD-12")}/${stateLockFile}`;
      writeFileSync(lock, "");
      const before = readFileSync(`${runFolder(ws, "FD-12")}/state.json`, "utf8");

      const { child, closed } = startProcess(
        scriptPath,
        ["outcome", ws],
        JSON.stringify(ended(plan, true)),
      );
      await new Promise((resolve) => setTimeout(resolve, 1_000));

      expect(readFileSync(`${runFolder(ws, "FD-12")}/state.json`, "utf8")).toBe(before);
      expect(child.exitCode).toBeNull();

      rmSync(lock);
      expect((await closed).status).toBe(0);
      expect(stateOf("FD-12").step).toBe(plan);
    });
  });

  describe("status, resume, stop and close", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      startSession("s-12");
      step(plan);
      step(buildStep);
    });

    it("prints the resume command and the current step", () => {
      const result = run("status");

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(resumeCommand(ws, "s-12"));
      expect(result.stdout).toContain(buildStep);
    });

    it("hands a resumed session the run's current step", () => {
      const result = run(
        "session-start",
        [],
        JSON.stringify({ hook_event_name: "SessionStart", source: "resume", session_id: "s-12" }),
      );

      expect(result.status).toBe(0);
      expect(contextOf(result.stdout)).toContain(buildStep);
    });

    it("brings a stopped run back to running when its session is resumed", () => {
      expect(run("stop").status).toBe(0);
      expect(stateOf("FD-12").status).toBe("stopped");

      run(
        "session-start",
        [],
        JSON.stringify({ hook_event_name: "SessionStart", source: "resume", session_id: "s-12" }),
      );

      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
      expect(stateOf("FD-12").status).toBe("running");
      expect(active()).toBe("FD-12");
    });

    it("stop writes the stop file", () => {
      expect(run("stop").status).toBe(0);

      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(true);
    });

    it("close marks the run done and clears runs/active", () => {
      expect(run("close").status).toBe(0);

      expect(stateOf("FD-12").status).toBe("done");
      expect(existsSync(activeRunPath(ws))).toBe(false);
    });

    it.each([
      ["stop", "stopped"],
      ["close", "done"],
    ] as const)("%s waits for a held state lock before it writes", async (mode, status) => {
      const lock = `${runFolder(ws, "FD-12")}/${stateLockFile}`;
      writeFileSync(lock, "");
      const before = readFileSync(`${runFolder(ws, "FD-12")}/state.json`, "utf8");

      const { child, closed } = startProcess(scriptPath, [mode, ws], "");
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(readFileSync(`${runFolder(ws, "FD-12")}/state.json`, "utf8")).toBe(before);
      expect(child.exitCode).toBeNull();

      rmSync(lock);
      expect((await closed).status).toBe(0);
      expect(stateOf("FD-12").status).toBe(status);
    });
  });

  describe("in a session container's worktree", () => {
    const branch = buildBranch;
    let worktree: string;

    beforeEach(async () => {
      await lay([]);
      worktree = sessionWorktree(ws, slug);
      git(repo.path, "worktree", "add", "--quiet", "-b", branch, worktree, "main");
      git(repo.path, "branch", "other", "main");
      open("FD-12 fix the login");
    });

    it("next lists each step with its container, worktree and branch", () => {
      const result = run("next");

      expect(result.status).toBe(0);
      const line = result.stdout.split("\n").find((each) => each.includes(review)) ?? "";
      expect(line).toContain(slug);
      expect(line).toContain(worktree);
      expect(line).toContain(branch);
    });

    it("denies a step dispatched outside its worktree, naming both places", () => {
      const reason = deniedReason(guard(dispatch(review, { cwd: ws })).stdout) ?? "";

      expect(reason).toContain(worktree);
      expect(reason.replaceAll(worktree, "")).toContain(ws);
    });

    it("denies a step whose worktree is on another branch, naming both branches", () => {
      git(worktree, "switch", "--quiet", "-c", "elsewhere");

      const reason = deniedReason(guard(dispatch(review, { cwd: worktree })).stdout);

      expect(reason).toContain(branch);
      expect(reason).toContain("elsewhere");
    });

    it("allows the step in its worktree on its branch", () => {
      expect(guard(dispatch(review, { cwd: worktree }))).toMatchObject({ status: 0, stdout: "" });
    });

    it("refuses to switch a worktree with uncommitted changes", () => {
      writeFileSync(join(worktree, "draft.txt"), "unsaved");

      const result = run("switch", [slug, "other"]);

      expect(result.status).toBe(1);
      expect(git(worktree, "branch", "--show-current")).toBe(branch);
      expect(stateOf("FD-12").branches[slug]).toBe(branch);
    });

    it("switches a clean worktree and records the branch", () => {
      const result = run("switch", [slug, "other"]);

      expect(result.status).toBe(0);
      expect(git(worktree, "branch", "--show-current")).toBe("other");
      expect(stateOf("FD-12").branches[slug]).toBe("other");
    });
  });

  describe("edit and relock", () => {
    let hash: string;
    let pieceFile: string;

    beforeEach(async () => {
      const laid = await lay(["Plan", "Build", "Check"]);
      hash = laid.hash;
      pieceFile =
        laid.files.find((file) => file.path.startsWith("workspace/plugin/agents/"))?.path ?? "";
    });

    it.each(["edit", "relock"])("refuses %s while a run is running, naming it", (mode) => {
      open("FD-12 fix the login");
      const manifest = readFileSync(join(ws, "manifest.json"), "utf8");

      const result = run(mode);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FD-12");
      expect(readFileSync(join(ws, "manifest.json"), "utf8")).toBe(manifest);
    });

    it("relocks an edited build with no run, printing a hash the build verifies against", async () => {
      writeFileSync(join(ws, pieceFile), "an edited piece\n");

      const result = run("relock");

      expect(result.status).toBe(0);
      const [printed] = result.stdout.match(/\b[0-9a-f]{64}\b/) ?? [];
      expect(printed).toBeDefined();
      expect(printed).not.toBe(hash);
      expect(await verify(ws, printed ?? "", { fs: new NodeFileSystem() })).toStrictEqual({
        ok: true,
      });
    });
  });

  it("keeps every frontier change and the session id when a guard, an outcome and run-log run together", async () => {
    const members = Array.from({ length: 21 }, (_, n) => `S${n + 1}`);
    await lay(members);
    open("FD-12 fix the login");
    const id = (n: number) => `workspace-1-s${n}`;

    for (let n = 1; n <= 20; n++) {
      await Promise.all([
        startProcess(scriptPath, ["guard", ws], JSON.stringify(dispatch(id(n)))).closed,
        startProcess(scriptPath, ["outcome", ws], JSON.stringify(ended(id(n), true))).closed,
        startProcess(
          runLogPath,
          [ws],
          JSON.stringify({ hook_event_name: "SessionStart", session_id: `s-${n}` }),
        ).closed,
      ]);

      expect(stateOf("FD-12"), `round ${n}`).toMatchObject({
        step: id(n),
        frontier: [id(n + 1)],
        sessionId: `s-${n}`,
      });
    }
  }, 120_000);
});
