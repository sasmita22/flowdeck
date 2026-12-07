import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
import { verify } from "../fixtures/verify-build.js";
import { parseFlow, type Flow } from "../../src/core/flow/schema.js";
import type { Variable } from "../../src/core/flow/variables.js";
import { checkedValue, missingAtStartLines } from "../../src/core/run/run-variables.js";
import { runFlags } from "../../src/core/run/run-flags.js";
import { buildIdentity, buildIdentityFile } from "../../src/core/compiler/build-identity.js";
import { canonicalJson } from "../../src/core/compiler/canonical-json.js";
import { listRunSummaries, readRunDetail } from "../../src/core/run/workspace-reader.js";
import {
  activeRunPath,
  resumeCommand,
  runFolder,
  runStateSchema,
  stateLockFile,
  stopFilePath,
  type RunState,
} from "../../src/core/run/run-folder.js";
import { containerSessionName, sessionPrefix } from "../../src/core/run/session-names.js";
import { containerSessionStates, renderSessionStates } from "../../src/core/run/session-states.js";
import { flowDataSchema } from "../../src/core/compiler/flow-data.js";
import { fullEventLines } from "../../src/core/run/workspace-reader.js";
import { runsFolder, sessionWorktree } from "../../src/core/run/workspace.js";
import { writeFakeClaude } from "../../e2e/fake-claude.js";
import {
  containerRoundLine,
  containerStartLine,
  runCloseLine,
} from "../../src/core/compiler/flowdeck-plugin.js";
import { killTmuxServer } from "../fixtures/live-claude.js";
import { branch, gate, loop, sessionsWorkflow, thenWire, wire } from "../fixtures/flow-builders.js";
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

const twoSessionFlow = (repo: string): Flow => {
  const base = sessionsWorkflow([
    { name: "alpha", repo, branch: "main", members: ["Review"] },
    { name: "beta", repo, branch: "main", members: ["Check"] },
  ]);
  return parseFlow({
    ...base,
    wires: [
      ...base.wires.filter((each) => each.from.node !== "workspace-1"),
      wire("workspace-1", "flow-out", "session-1", "flow-in"),
      wire("session-1", "flow-out", "session-2", "flow-in"),
      wire("session-2", "flow-out", "canvas-stop", "in"),
    ],
  });
};

const threeSessionFlow = (repo: string): Flow => {
  const base = sessionsWorkflow([
    { name: "alpha", repo, branch: "main", members: ["Review"] },
    { name: "beta", repo, branch: "main", members: ["Check"] },
    { name: "gamma", repo, branch: "main", members: ["Ship"] },
  ]);
  return parseFlow({
    ...base,
    wires: [
      ...base.wires.filter((each) => each.from.node !== "workspace-1"),
      wire("workspace-1", "flow-out", "session-1", "flow-in"),
      wire("session-1", "flow-out", "session-2", "flow-in"),
      wire("session-2", "flow-out", "session-3", "flow-in"),
      wire("session-3", "flow-out", "canvas-stop", "in"),
    ],
  });
};

const plan = "workspace-1-plan";
const buildStep = "workspace-1-build";
const check = "workspace-1-check";
const review = "session-1-review";

const trueFalse = (name: string): Variable => ({
  name,
  type: "true/false",
  options: [],
  mode: "mandatory",
});
const hub = "s-hub";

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

  const run = (
    mode: string,
    args: readonly string[] = [],
    input = "",
    env: Record<string, string> = {},
  ): Result => {
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => name !== "CLAUDE_ENV_FILE" && name !== "CLAUDE_CODE_SESSION_ID",
      ),
    );
    const result = spawnSync(process.execPath, nodeArgs(scriptPath, [mode, ws, ...args]), {
      input,
      encoding: "utf8",
      env: { ...inherited, ...env },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };

  const runLog = (payload: Record<string, unknown>) =>
    spawnSync(process.execPath, nodeArgs(runLogPath, [ws]), {
      input: JSON.stringify(payload),
      encoding: "utf8",
    });

  const lay = async (workspace: string[], built: Flow = chainedFlow(workspace, repo.path)) => {
    const laid = await layDown(built, {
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
    session_id: hub,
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

  const step = (node: string, sessionId = hub) => {
    expect(deniedReason(guard(dispatch(node, { session_id: sessionId })).stdout)).toBeUndefined();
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

  describe("open with flags", () => {
    const declared: Variable[] = [
      { name: "desc", type: "text", options: [], mode: "mandatory" },
      { name: "use-e2e", type: "true/false", options: [], mode: "optional", default: "false" },
    ];
    const variablesFile = (name: string) => `${runFolder(ws, name)}/variables.json`;
    const outputLines = (result: Result) => result.stdout.split("\n");
    const refusalOf = (text: string): string => {
      const parsed = runFlags(text, declared);
      if (parsed.ok) throw new Error(`${text} parses`);
      return parsed.reason;
    };

    beforeEach(async () => {
      const base = chainedFlow(["Plan", "Build", "Check"], repo.path);
      await lay(
        ["Plan", "Build", "Check"],
        parseFlow({ ...base, settings: { ...base.settings, variables: declared } }),
      );
    });

    it("records each flag's typed value in the run's variables.json and keeps the flags out of the brief", () => {
      const result = open('FD-12 fix crash --desc "Fix login crash, again" --use-e2e true');

      expect(result.status, result.stdout).toBe(0);
      expect(active()).toBe("FD-12");
      expect(JSON.parse(readFileSync(variablesFile("FD-12"), "utf8"))).toEqual({
        desc: "Fix login crash, again",
        "use-e2e": true,
      });
      expect(stateOf("FD-12").brief).toBe("FD-12 fix crash");
      expect(readFileSync(`${runFolder(ws, "FD-12")}/state.md`, "utf8").split("\n")).toContain(
        "- Brief: FD-12 fix crash",
      );
    });

    it.each(["fix --colour red", "fix --use-e2e maybe", "fix --auto-mode true", "fix --desc"])(
      "refuses %j with the parser's one-line reason and opens no run",
      (brief) => {
        const before = runsListing();

        const result = open(brief);

        expect(result.status).toBe(1);
        expect(result.stdout).toBe(`${refusalOf(brief)}\n`);
        expect(runsListing()).toEqual(before);
      },
    );

    it("prints what is still missing: the Mandatory value to ask for", () => {
      const result = open("FD-12 fix crash --use-e2e true");

      expect(result.status, result.stdout).toBe(0);
      const missing = missingAtStartLines(declared, { "use-e2e": true }, []);
      expect(missing).toHaveLength(1);
      expect(outputLines(result)).toEqual(expect.arrayContaining(missing));
    });

    it("prints the Optional default to confirm when its flag is not given", () => {
      const result = open("FD-12 fix crash");

      expect(result.status, result.stdout).toBe(0);
      const missing = missingAtStartLines(declared, {}, []);
      expect(missing).toHaveLength(2);
      expect(outputLines(result)).toEqual(expect.arrayContaining(missing));
    });
  });

  describe("no built-in auto mode", () => {
    const hubCall = (mode: string) => ({
      ...fixture("pre-tool-use.json"),
      cwd: ws,
      permission_mode: mode,
    });
    const choicesLine = "Run choices: auto mode";
    const outputLines = (result: Result) => result.stdout.split("\n");

    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      mkdirSync(runsFolder(ws), { recursive: true });
    });

    it("records no choices and prints no choices line when the brief carries choices text", () => {
      const result = open(`FD-12 fix login. ${choicesLine}`);

      expect(result.status, result.stdout).toBe(0);
      expect(
        JSON.parse(readFileSync(`${runFolder(ws, "FD-12")}/state.json`, "utf8")),
      ).not.toHaveProperty("choices");
      expect(outputLines(result)).not.toContain(choicesLine);
    });

    it("keeps nothing from the hub's auto permission mode", () => {
      expect(guard(hubCall("auto"))).toMatchObject({ status: 0, stdout: "" });

      const result = open("FD-12 fix the login");

      expect(result.status, result.stdout).toBe(0);
      expect(result.stdout).not.toContain("Run choices:");
    });

    it("next prints no choices line", () => {
      open(`FD-12 fix login. ${choicesLine}`);

      expect(outputLines(run("next"))).not.toContain(choicesLine);
    });

    it("the session-start hook prints no choices line", () => {
      open(`FD-12 fix login. ${choicesLine}`);
      startSession(hub);

      const result = run(
        "session-start",
        [],
        JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: hub }),
      );

      expect(result.status, result.stderr).toBe(0);
      expect(contextOf(result.stdout).split("\n")).not.toContain(choicesLine);
    });
  });

  describe("guard", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      startSession(hub);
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
      startSession(hub);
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

  describe("outcome in a session container's session", () => {
    const fix = "session-1-fix";
    const endedIn = (node: string) => outcome({ ...ended(node, true), session_id: "s-alpha" });

    const alphaFlow = (members: string[], patch: (base: Flow) => Flow = (base) => base) => {
      const base = sessionsWorkflow([{ name: "alpha", repo: repo.path, branch: "main", members }]);
      return patch(
        parseFlow({
          ...base,
          wires: [
            ...base.wires.filter((each) => each.from.node !== "workspace-1"),
            wire("workspace-1", "flow-out", "session-1", "flow-in"),
            wire("session-1", "flow-out", "canvas-stop", "in"),
          ],
        }),
      );
    };

    const withTrailingGate = (base: Flow): Flow =>
      parseFlow({
        ...base,
        nodes: [
          ...base.nodes,
          gate("session-1-gate", {
            settings: { stopWhen: "conditional", condition: "tests fail", instruction: "why" },
          }),
        ],
        wires: [
          ...base.wires.filter((each) => each.from.node !== review),
          thenWire(review, "session-1-gate"),
          thenWire("session-1-gate", "session-1-stop"),
        ],
        containers: base.containers.map((container) =>
          container.id === "session-1"
            ? { ...container, nodes: [...container.nodes, "session-1-gate"] }
            : container,
        ),
      });

    const openWith = async (built: Flow) => {
      await lay([], built);
      open("FD-12 fix the login");
      startSession(hub);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          frontier: [review],
          sessions: { alpha: { name: "fd-b1-alpha", sessionId: "s-alpha" } },
        }),
      );
    };

    it("prints nothing when the container's last step ends, leaving the report to its run skill", async () => {
      await openWith(alphaFlow(["Review", "Fix"]));
      expect(endedIn(review).stdout).toBe("");

      const result = endedIn(fix);

      expect(result.status).toBe(0);
      expect(stateOf("FD-12").frontier).toEqual([]);
      expect(result.stdout).toBe("");
    });

    it("prints nothing when the last Agent before a trailing Gate ends, so nothing says finished before the Gate", async () => {
      await openWith(alphaFlow(["Review"], withTrailingGate));

      const result = endedIn(review);

      expect(result.status).toBe(0);
      expect(stateOf("FD-12").frontier).toEqual([]);
      expect(result.stdout).toBe("");
    });
  });

  describe("the run's variables", () => {
    const declared: Variable[] = [
      { name: "go", type: "true/false", options: [], mode: "mandatory" },
      { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
      { name: "ticket", type: "text", options: [], mode: "mandatory" },
      { name: "env", type: "text", options: [], mode: "optional", default: "dev" },
      { name: "fast", type: "true/false", options: [], mode: "optional", default: "true" },
    ];
    const variablesFile = () => `${runFolder(ws, "FD-12")}/variables.json`;
    const fileValues = (): unknown =>
      existsSync(variablesFile()) ? JSON.parse(readFileSync(variablesFile(), "utf8")) : undefined;
    const fileBytes = () =>
      existsSync(variablesFile()) ? readFileSync(variablesFile(), "utf8") : undefined;
    const variable = (...args: string[]) => run("variable", args);
    const variables = () => run("variables");
    const declaration = (name: string): Variable => {
      const found = declared.find((each) => each.name === name);
      if (found === undefined) throw new Error(`no declaration ${name}`);
      return found;
    };
    const reasonFor = (name: string, raw: string): string => {
      const checked = checkedValue(declaration(name), raw);
      if (checked.ok) throw new Error(`${raw} is a good value for ${name}`);
      return checked.reason;
    };

    const withVariables = (base: Flow, patch: (flow: Flow) => Flow = (flow) => flow): Flow =>
      patch(parseFlow({ ...base, settings: { ...base.settings, variables: declared } }));

    describe("variable and variables", () => {
      beforeEach(async () => {
        await lay(
          ["Plan", "Build", "Check"],
          withVariables(chainedFlow(["Plan", "Build", "Check"], repo.path)),
        );
        open("FD-12 fix login");
        startSession(hub);
      });

      it("records a value in the run's variables.json, typed by its declaration, keeping the values recorded before", () => {
        expect(variable("go", "true").status).toBe(0);
        expect(variable("kind", "bug").status).toBe(0);
        expect(variable("ticket", "FD-12 login").status).toBe(0);

        expect(fileValues()).toEqual({ go: true, kind: "bug", ticket: "FD-12 login" });
      });

      it("replaces a value recorded before", () => {
        variable("go", "true");

        expect(variable("go", "false").status).toBe(0);

        expect(fileValues()).toEqual({ go: false });
      });

      it("refuses a name the blueprint does not declare, naming it, and leaves the file as it was", () => {
        variable("go", "true");
        const before = fileBytes();

        const result = variable("nope", "x");

        expect(result.status).toBe(1);
        expect(result.stdout).toContain("nope");
        expect(fileBytes()).toBe(before);
      });

      it.each([
        ["go", "yes"],
        ["kind", "chore"],
        ["fast", "1"],
      ])(
        "refuses %s=%s with the reason the value is wrong, and leaves the file as it was",
        (name, raw) => {
          variable("kind", "bug");
          const before = fileBytes();

          const result = variable(name, raw);

          expect(result.status).toBe(1);
          expect(result.stdout).toBe(`${reasonFor(name, raw)}\n`);
          expect(fileBytes()).toBe(before);
        },
      );

      it("refuses without a name and a value, writing nothing", () => {
        const result = variable("go");

        expect(result.status).toBe(1);
        expect(result.stdout.trim()).not.toBe("");
        expect(result.stderr).toBe("");
        expect(existsSync(variablesFile())).toBe(false);
      });

      it("waits for a held run lock before it writes", async () => {
        const lock = `${runFolder(ws, "FD-12")}/${stateLockFile}`;
        writeFileSync(lock, "");

        const { child, closed } = startProcess(scriptPath, ["variable", ws, "go", "true"], "");
        await new Promise((resolve) => setTimeout(resolve, 1_000));

        expect(existsSync(variablesFile())).toBe(false);
        expect(child.exitCode).toBeNull();

        rmSync(lock);
        expect((await closed).status).toBe(0);
        expect(fileValues()).toEqual({ go: true });
      });

      it("prints the run's values as JSON, each unset Optional variable with its typed default", () => {
        variable("go", "false");

        const result = variables();

        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ go: false, env: "dev", fast: true });
      });

      it("prints a recorded Optional value over its default", () => {
        variable("fast", "false");
        variable("env", "prod");

        expect(JSON.parse(variables().stdout)).toEqual({ env: "prod", fast: false });
      });

      it.each([
        ["variable", ["go", "true"]],
        ["variables", []],
      ])("%s refuses as hub does when no run is in progress", (mode, args) => {
        expect(run("close").status).toBe(0);

        const result = run(mode, args);

        expect(result).toMatchObject({ status: 1, stdout: "No run is in progress\n" });
      });
    });

    describe("outcome of a step that produces values", () => {
      const producing = (flow: Flow): Flow =>
        parseFlow({
          ...flow,
          nodes: flow.nodes.map((node) =>
            node.id === plan && node.type === "agent"
              ? {
                  ...node,
                  settings: {
                    ...node.settings,
                    produces: [
                      { variable: "go", trueIf: "the plan is sound", falseIf: "it is not" },
                      { variable: "ticket", write: "the ticket id" },
                    ],
                  },
                }
              : node,
          ),
        });

      const answered = (answer: Record<string, unknown>) => ({
        ...ended(plan, true),
        session_id: hub,
        tool_response: {
          ...(fixture("post-tool-use-agent.json")["tool_response"] as Record<string, unknown>),
          content: [
            {
              type: "text",
              text: `Planned.\n\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``,
            },
          ],
        },
      });

      beforeEach(async () => {
        await lay(
          ["Plan", "Build", "Check"],
          withVariables(chainedFlow(["Plan", "Build", "Check"], repo.path), producing),
        );
        open("FD-12 fix the login");
        startSession(hub);
        expect(deniedReason(guard(dispatch(plan)).stdout)).toBeUndefined();
      });

      it("merges the values the step produces into the run's variables.json, keeping the values recorded before", () => {
        expect(variable("kind", "bug").status).toBe(0);

        expect(outcome(answered({ go: false, ticket: "FD-12" })).status).toBe(0);

        expect(fileValues()).toEqual({ kind: "bug", go: false, ticket: "FD-12" });
        expect(stateOf("FD-12")).toMatchObject({ step: plan, frontier: [buildStep] });
      });

      it("takes true or false given as text for a true/false value", () => {
        expect(outcome(answered({ go: "true" })).status).toBe(0);

        expect(fileValues()).toEqual({ go: true });
      });

      it("writes neither a badly typed value nor a value for a variable the step does not produce", () => {
        expect(
          outcome(answered({ go: "maybe", ticket: "FD-12", kind: "feature", stray: 1 })).status,
        ).toBe(0);

        expect(fileValues()).toEqual({ ticket: "FD-12" });
      });
    });
  });

  describe("status, resume, stop and close", () => {
    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      startSession("s-12");
      step(plan, "s-12");
      step(buildStep, "s-12");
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

  describe("session-end", () => {
    const ending = (sessionId: string, reason = "prompt_input_exit") => ({
      hook_event_name: "SessionEnd",
      session_id: sessionId,
      reason,
      cwd: ws,
    });
    const sessionEnd = (sessionId: string, reason?: string) =>
      run("session-end", [], JSON.stringify(ending(sessionId, reason)));

    beforeEach(async () => {
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      startSession("s-hub");
    });

    it("stops the run when the hub's session ends, so the readers see it stopped", async () => {
      writeFileSync(
        join(ws, buildIdentityFile),
        JSON.stringify(buildIdentity({ name: "fix-login", createdAt: 0, worktrees: [] })),
      );

      const result = sessionEnd("s-hub");

      expect(result).toMatchObject({ status: 0, stdout: "" });
      expect(stateOf("FD-12").status).toBe("stopped");
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(true);
      const fs = new NodeFileSystem();
      const runId = `${deps(repo.path).id}/FD-12`;
      expect((await readRunDetail(fs, home, runId))?.status).toBe("stopped");
      expect(await listRunSummaries(fs, home)).toMatchObject([{ id: runId, status: "stopped" }]);
    });

    it("leaves the run running when another session ends", () => {
      expect(sessionEnd("s-other").status).toBe(0);

      expect(stateOf("FD-12").status).toBe("running");
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
    });

    it("brings the run back when the hub's session is resumed after it ended", () => {
      sessionEnd("s-hub");

      run(
        "session-start",
        [],
        JSON.stringify({ hook_event_name: "SessionStart", source: "resume", session_id: "s-hub" }),
      );

      expect(stateOf("FD-12").status).toBe("running");
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
    });

    it("leaves a done run done", () => {
      expect(run("close").status).toBe(0);

      expect(sessionEnd("s-hub").status).toBe(0);

      expect(stateOf("FD-12").status).toBe("done");
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
    });

    describe("of a container's session", () => {
      beforeEach(() => {
        const state = stateOf("FD-12");
        writeFileSync(
          `${runFolder(ws, "FD-12")}/state.json`,
          canonicalJson({
            ...state,
            sessions: { [slug]: { name: "fd-mt-test-web", sessionId: "s-web" } },
          }),
        );
      });

      it("stops the run, not fails it, when the container ends before its Stop", () => {
        expect(sessionEnd("s-web").status).toBe(0);

        expect(stateOf("FD-12").status).toBe("stopped");
        expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(true);
      });

      it("leaves the run running when the container ends after it reported finished", () => {
        writeFileSync(
          `${runFolder(ws, "FD-12")}/state.json`,
          canonicalJson({ ...stateOf("FD-12"), ended: { [slug]: "finished" } }),
        );

        expect(sessionEnd("s-web").status).toBe(0);

        expect(stateOf("FD-12").status).toBe("running");
        expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
      });

      it("stops the run when the container ends after its last step but before it reported", () => {
        expect(runLog({ ...ended(review, true), session_id: "s-web" }).status).toBe(0);

        expect(sessionEnd("s-web").status).toBe(0);

        expect(stateOf("FD-12").status).toBe("stopped");
        expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(true);
      });
    });

    it("keeps the run going and marks the hub cleared when its conversation is cleared", () => {
      expect(sessionEnd("s-hub", "clear")).toMatchObject({ status: 0, stdout: "" });

      expect(stateOf("FD-12")).toMatchObject({ status: "running", clearedSessionId: "s-hub" });
      expect(existsSync(stopFilePath(ws, "FD-12"))).toBe(false);
    });
  });

  describe("after /clear in the hub", () => {
    let bin: string;
    const clearedEnd = (sessionId: string) =>
      run(
        "session-end",
        [],
        JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: sessionId,
          reason: "clear",
          cwd: ws,
        }),
      );
    const clearedStart = (sessionId: string, cwd = ws) => ({
      hook_event_name: "SessionStart",
      source: "clear",
      session_id: sessionId,
      cwd,
    });
    const allowedFrom = (sessionId: string) =>
      deniedReason(guard(dispatch(plan, { session_id: sessionId })).stdout) === undefined;
    const hubStarted = (payload: Record<string, unknown>) =>
      run("session-start", [], JSON.stringify(payload), {
        PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      });

    beforeEach(async () => {
      bin = join(home, "fake-claude-bin");
      await writeFakeClaude(bin);
      writeFileSync(
        join(bin, "agents.json"),
        JSON.stringify([
          { sessionId: hub, name: "hub-name" },
          { sessionId: "s-hub2", name: "hub-name-cleared" },
        ]),
      );
      await lay(["Plan", "Build", "Check"]);
      open("FD-12 fix the login");
      startSession(hub);
    });

    it("makes the new conversation the hub, so it keeps dispatching and the old id does not", () => {
      expect(clearedEnd(hub).status).toBe(0);

      expect(runLog(clearedStart("s-hub2")).status).toBe(0);
      expect(hubStarted(clearedStart("s-hub2")).status).toBe(0);

      const state = stateOf("FD-12");
      expect(state).toMatchObject({
        status: "running",
        sessionId: "s-hub2",
        hubName: "hub-name-cleared",
      });
      expect(state.clearedSessionId).toBeUndefined();
      expect(allowedFrom(hub)).toBe(false);
      expect(allowedFrom("s-hub2")).toBe(true);
    });

    it("keeps the old hub when only run-log sees the new conversation", () => {
      clearedEnd(hub);

      runLog(clearedStart("s-hub2"));

      expect(stateOf("FD-12").sessionId).toBe(hub);
      expect(allowedFrom("s-hub2")).toBe(false);
    });

    it("adopts nothing when the new conversation starts in another folder", () => {
      clearedEnd(hub);

      hubStarted(clearedStart("s-hub2", home));

      expect(stateOf("FD-12").sessionId).toBe(hub);
      expect(allowedFrom("s-hub2")).toBe(false);
    });

    it("adopts nothing after a container's conversation is cleared", () => {
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          sessions: { [slug]: { name: "fd-mt-test-web", sessionId: "s-web" } },
        }),
      );

      clearedEnd("s-web");
      expect(stateOf("FD-12").clearedSessionId).toBeUndefined();
      hubStarted(clearedStart("s-web2"));

      expect(stateOf("FD-12").sessionId).toBe(hub);
    });
  });

  describe("session-start in the hub", () => {
    let bin: string;
    let envFile: string;
    const hubStart = (sessionId: string, env: Record<string, string> = {}) =>
      run(
        "session-start",
        [],
        JSON.stringify({
          hook_event_name: "SessionStart",
          source: "startup",
          session_id: sessionId,
        }),
        { PATH: `${bin}:${process.env["PATH"] ?? ""}`, CLAUDE_ENV_FILE: envFile, ...env },
      );
    const exported = () =>
      existsSync(envFile) ? readFileSync(envFile, "utf8").split("\n").filter(Boolean) : [];
    const nameOf = (container: string, prefix = "fd") =>
      containerSessionName(prefix, basename(ws), container);
    const listAgents = (agents: { sessionId: string; name: string }[]) =>
      writeFileSync(join(bin, "agents.json"), JSON.stringify(agents));

    beforeEach(async () => {
      await lay([], twoSessionFlow(repo.path));
      bin = join(home, "fake-claude-bin");
      await writeFakeClaude(bin);
      listAgents([
        { sessionId: "s-other", name: "other-name" },
        { sessionId: "s-hub", name: "hub-name" },
      ]);
      envFile = join(home, "claude-env");
    });

    const allExports = (prefix = "fd") => [
      `export FD_SESSION_ALPHA_TMUX='${nameOf("alpha", prefix)}'`,
      `export FD_SESSION_BETA_TMUX='${nameOf("beta", prefix)}'`,
      `export FD_SESSION_STATES='${ws}/runs/session-states'`,
    ];

    it("exports each container's session name and the states file, and not the hub's name", () => {
      open("FD-12 fix the login");

      expect(hubStart("s-hub").status).toBe(0);

      expect(exported()).toEqual(allExports());
    });

    it("names the sessions with the manual-test prefix when one is set", () => {
      open("FD-12 fix the login");

      hubStart("s-hub", { FLOWDECK_SESSION_PREFIX: "fd-mt-187" });

      expect(exported()).toEqual(allExports("fd-mt-187"));
    });

    it("exports the same before any run is open", () => {
      expect(hubStart("s-hub")).toMatchObject({ status: 0, stdout: "" });

      expect(exported()).toEqual(allExports());
    });

    it("records the hub's current name in the run's state when the run's hub session starts", () => {
      open("FD-12 fix the login");
      startSession("s-hub");

      expect(hubStart("s-hub").status).toBe(0);

      expect(stateOf("FD-12").hubName).toBe("hub-name");
    });

    it("records no name when the session starting is not the run's hub", () => {
      open("FD-12 fix the login");
      startSession("s-hub");

      expect(hubStart("s-other").status).toBe(0);

      expect(stateOf("FD-12").hubName).toBeUndefined();
    });

    it("keeps the recorded name when claude does not list the hub", () => {
      open("FD-12 fix the login");
      startSession("s-hub");
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), hubName: "earlier-name" }),
      );
      listAgents([{ sessionId: "s-other", name: "other-name" }]);

      expect(hubStart("s-hub").status).toBe(0);

      expect(stateOf("FD-12").hubName).toBe("earlier-name");
      expect(exported()).toEqual(allExports());
    });

    it("exports nothing in a recorded container's session", () => {
      open("FD-12 fix the login");
      const state = stateOf("FD-12");
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...state,
          sessions: { alpha: { name: nameOf("alpha"), sessionId: "s-alpha" } },
        }),
      );

      const result = hubStart("s-alpha");

      expect(result.status).toBe(0);
      expect(contextOf(result.stdout)).toContain("FD-12");
      expect(exported()).toEqual([]);
    });

    it("writes nothing without CLAUDE_ENV_FILE and prints the run's context as before", () => {
      open("FD-12 fix the login");

      const result = run(
        "session-start",
        [],
        JSON.stringify({ hook_event_name: "SessionStart", source: "startup", session_id: "s-hub" }),
        { PATH: `${bin}:${process.env["PATH"] ?? ""}` },
      );

      expect(result.status).toBe(0);
      expect(contextOf(result.stdout)).toContain("FD-12");
      expect(existsSync(envFile)).toBe(false);
    });
  });

  describe("start", () => {
    const prefix = "fd-mt-test";
    let bin: string;
    let alpha: string;
    let beta: string;
    const env = () => ({
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FLOWDECK_SESSION_PREFIX: prefix,
      CLAUDE_CONFIG_DIR: join(home, "claude-config"),
    });
    const start = (container: string, extra: Record<string, string> = {}) =>
      run("start", [container], "", { ...env(), ...extra });
    const tmux = (name: string, ...args: string[]) =>
      spawnSync("tmux", ["-L", name, ...args], { encoding: "utf8" });
    const alive = (name: string) => tmux(name, "has-session", "-t", `=${name}`).status === 0;
    const linesIn = (file: string) =>
      existsSync(join(bin, file))
        ? readFileSync(join(bin, file), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [];
    const listAgents = (agents: { sessionId: string; name: string }[]) =>
      writeFileSync(join(bin, "agents.json"), JSON.stringify(agents));
    const writeRunState = (change: Partial<RunState>) =>
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), ...change }),
      );
    const flowContainer = (container: string) =>
      (
        JSON.parse(readFileSync(join(ws, "flow.json"), "utf8")) as {
          containers: { slug: string; prefix?: string }[];
        }
      ).containers.find((each) => each.slug === container);
    const nothingStarted = () => {
      expect(alive(alpha)).toBe(false);
      expect(stateOf("FD-12").sessions?.["alpha"]).toBeUndefined();
      expect(linesIn("starts.jsonl")).toEqual([]);
    };

    beforeEach(async () => {
      await lay([], twoSessionFlow(repo.path));
      alpha = containerSessionName(prefix, basename(ws), "alpha");
      beta = containerSessionName(prefix, basename(ws), "beta");
      mkdirSync(sessionWorktree(ws, "alpha"), { recursive: true });
      mkdirSync(sessionWorktree(ws, "beta"), { recursive: true });
      bin = join(home, "fake-claude-bin");
      await writeFakeClaude(bin);
      listAgents([
        { sessionId: "s-other", name: "other-name" },
        { sessionId: "s-hub", name: "hub-name" },
      ]);
      run("open", [], "FD-12 fix the login", env());
      startSession("s-hub");
    });

    afterEach(async () => {
      await killTmuxServer(alpha);
      await killTmuxServer(beta);
    });

    const reopen = (brief: string) => {
      rmSync(runFolder(ws, "FD-12"), { recursive: true, force: true });
      rmSync(activeRunPath(ws), { force: true });
      expect(run("open", [], brief, env()).status).toBe(0);
      startSession("s-hub");
    };

    it("starts one recorded Claude session for the container in its worktree", () => {
      reopen("FD-12 fix the login. Run choices: auto mode");

      const result = start("alpha");

      expect(result.status, result.stderr).toBe(0);
      expect(tmux(alpha, "list-sessions", "-F", "#{session_name}").stdout.trim()).toBe(alpha);
      expect(
        tmux(
          alpha,
          "display-message",
          "-p",
          "-t",
          `=${alpha}:`,
          "#{pane_current_path}",
        ).stdout.trim(),
      ).toBe(sessionWorktree(ws, "alpha"));
      const starts = linesIn("starts.jsonl");
      expect(starts).toHaveLength(1);
      const argv = (starts[0]?.["argv"] ?? []) as string[];
      const after = (flag: string) => argv[argv.indexOf(flag) + 1];
      const sessionId = after("--session-id") ?? "";
      expect(sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(after("--name")).toBe(alpha);
      expect(after("--settings")).toBe(`${ws}/sessions/alpha/settings.json`);
      expect(after("--plugin-dir")).toBe(`${ws}/sessions/alpha/plugin`);
      const addDirs = argv.flatMap((arg, at) => (arg === "--add-dir" ? [argv[at + 1]] : []));
      expect(addDirs).toEqual(expect.arrayContaining([`${ws}/workspace`, `${ws}/runs`]));
      expect(argv).toContain("--append-system-prompt");
      expect(starts[0]?.["env"]).toStrictEqual({
        FD_SESSION_BETA_TMUX: beta,
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
      });
      expect(stateOf("FD-12").sessions?.["alpha"]).toEqual({ name: alpha, sessionId });
      expect(stateOf("FD-12").hubName).toBe("hub-name");
      expect(linesIn("prompts.jsonl")).toEqual([
        {
          name: alpha,
          prompt: `/${flowContainer("alpha")?.prefix ?? ""}:run`,
        },
      ]);
    });

    it("starts nothing for a container whose session is already started", () => {
      expect(start("alpha").status).toBe(0);

      const again = start("alpha");

      expect(again.status).toBe(0);
      expect(again.stdout).toContain("already");
      expect(linesIn("starts.jsonl")).toHaveLength(1);
    });

    it("refuses, naming the hub's id, when claude does not list the hub's session", () => {
      listAgents([{ sessionId: "s-other", name: "other-name" }]);

      const result = start("alpha");

      expect(result.status).toBe(1);
      expect(result.stdout).toContain("s-hub");
      nothingStarted();
    });

    it("refuses when no hub session is recorded for the run", () => {
      writeRunState({ sessionId: null });

      const result = start("alpha");

      expect(result.status).toBe(1);
      expect(result.stdout.trim()).not.toBe("");
      nothingStarted();
    });

    it("refuses a stopped run, giving the hub's resume command", () => {
      expect(run("stop").status).toBe(0);

      const result = start("alpha");

      expect(result.status).toBe(1);
      expect(result.stdout.trim()).toBe(
        `Run FD-12 is stopped; resume it with: ${resumeCommand(ws, hub)}`,
      );
      nothingStarted();
    });

    it("refuses when no run is in progress", () => {
      expect(run("close").status).toBe(0);

      const result = start("alpha");

      expect(result.status).toBe(1);
      expect(result.stdout.trim()).toBe("No run is in progress");
      nothingStarted();
    });

    it.each(["workspace", "nope"])("refuses the container %s", (container) => {
      const result = start(container);

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(container);
      nothingStarted();
    });

    it("refuses, naming it, when a session with the container's name runs unrecorded", () => {
      expect(tmux(alpha, "new-session", "-d", "-s", alpha, "sleep 600").status).toBe(0);

      const result = start("alpha");

      expect(result.status).toBe(1);
      expect(result.stdout).toContain(alpha);
      expect(alive(alpha)).toBe(true);
      expect(stateOf("FD-12").sessions?.["alpha"]).toBeUndefined();
      expect(linesIn("starts.jsonl")).toEqual([]);
    });

    it("fails, naming the error, and keeps no record when Claude does not start", () => {
      const failing = join(home, "failing-claude-bin");
      mkdirSync(failing);
      writeFileSync(
        join(failing, "claude"),
        `#!/bin/sh\n[ "$1" = agents ] && exec "${join(bin, "claude")}" "$@"\nexit 1\n`,
      );
      chmodSync(join(failing, "claude"), 0o755);

      const result = start("alpha", { PATH: `${failing}:${process.env["PATH"] ?? ""}` });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(alpha);
      expect(stateOf("FD-12").sessions?.["alpha"]).toBeUndefined();
    });

    it("next gives the start line for an unstarted container's step, then its session", () => {
      const before = run("next", [], "", env());

      expect(before.stdout).toContain(review);
      expect(before.stdout).toContain(containerStartLine(ws, "alpha"));

      writeRunState({ sessions: { alpha: { name: alpha, sessionId: "s-alpha" } } });
      const after = run("next", [], "", env());

      expect(after.stdout).toContain(alpha);
      expect(after.stdout).not.toContain(containerStartLine(ws, "alpha"));
    });

    describe("the session-states files", () => {
      const statesIn = (folder: string) => readFileSync(join(folder, "session-states"), "utf8");
      const bothStates = () => {
        const shared = statesIn(runsFolder(ws));
        expect(statesIn(runFolder(ws, "FD-12"))).toBe(shared);
        return shared;
      };
      const idOf = (container: string) => stateOf("FD-12").sessions?.[container]?.sessionId ?? "";

      it("lists every session container not started once the run is open", () => {
        expect(bothStates()).toBe(`${alpha} not-started\n${beta} not-started\n`);
      });

      it("follows a container through start, its step's end and an early end of the next", async () => {
        expect(start("alpha").status).toBe(0);
        expect(bothStates()).toBe(`${alpha} running\n${beta} not-started\n`);

        const alphaEnded = { ...ended(review, true), session_id: idOf("alpha") };
        expect(run("outcome", [], JSON.stringify(alphaEnded), env()).status).toBe(0);
        expect(bothStates()).toBe(`${alpha} running\n${beta} not-started\n`);
        expect(runLog(alphaEnded).status).toBe(0);
        expect(bothStates()).toBe(`${alpha} running\n${beta} not-started\n`);
        expect(
          run("report", ["alpha", "finished"], "", {
            ...env(),
            CLAUDE_CODE_SESSION_ID: idOf("alpha"),
          }).status,
        ).toBe(0);
        expect(bothStates()).toBe(`${alpha} done\n${beta} not-started\n`);

        expect(start("beta").status).toBe(0);
        expect(bothStates()).toBe(`${alpha} done\n${beta} running\n`);
        await killTmuxServer(beta);
        const ending = {
          hook_event_name: "SessionEnd",
          session_id: idOf("beta"),
          reason: "other",
          cwd: sessionWorktree(ws, "beta"),
        };
        expect(run("session-end", [], JSON.stringify(ending), env()).status).toBe(0);

        expect(stateOf("FD-12").status).toBe("stopped");
        expect(bothStates()).toBe(`${alpha} done\n${beta} failed\n`);
      });

      it("keeps state.json and the states file whole when the hub and both containers log together", async () => {
        expect(start("alpha").status).toBe(0);
        expect(start("beta").status).toBe(0);
        const fromAlpha = { session_id: idOf("alpha"), cwd: sessionWorktree(ws, "alpha") };

        await Promise.all([
          startProcess(
            runLogPath,
            [ws],
            JSON.stringify({ hook_event_name: "Stop", session_id: hub }),
          ).closed,
          startProcess(scriptPath, ["guard", ws], JSON.stringify(dispatch(review, fromAlpha)))
            .closed,
          startProcess(
            scriptPath,
            ["outcome", ws],
            JSON.stringify({ ...ended(review, true), ...fromAlpha }),
          ).closed,
          startProcess(runLogPath, [ws], JSON.stringify({ ...ended(review, true), ...fromAlpha }))
            .closed,
          startProcess(
            runLogPath,
            [ws],
            JSON.stringify({ hook_event_name: "SessionStart", session_id: idOf("beta") }),
          ).closed,
        ]);

        const state = stateOf("FD-12");
        expect(state).toMatchObject({ step: review, frontier: [], sessionId: hub });
        const flow = flowDataSchema.parse(JSON.parse(readFileSync(join(ws, "flow.json"), "utf8")));
        const events = fullEventLines(
          readFileSync(`${runFolder(ws, "FD-12")}/events.jsonl`, "utf8"),
        );
        const fresh = containerSessionStates(
          flow,
          state,
          events,
          new Set([alpha, beta].filter(alive)),
          prefix,
          basename(ws),
        );
        expect(bothStates()).toBe(renderSessionStates(fresh));
        expect(bothStates()).toBe(`${alpha} running\n${beta} waiting\n`);
      });
    });
  });

  describe("hub", () => {
    beforeEach(async () => {
      await lay([], twoSessionFlow(repo.path));
      open("FD-12 fix the login");
    });

    it("prints the hub's name as the run records it", () => {
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), sessionId: hub, hubName: "hub-name" }),
      );

      expect(run("hub")).toMatchObject({ status: 0, stdout: "hub-name\n" });
    });

    it("refuses when the run records no hub name", () => {
      expect(run("hub")).toMatchObject({
        status: 1,
        stdout:
          "Run FD-12 records no name for its workspace session; write what you would send it into your output and end your turn\n",
      });
    });

    it("refuses when no run is in progress", () => {
      expect(run("close").status).toBe(0);

      expect(run("hub")).toMatchObject({ status: 1, stdout: "No run is in progress\n" });
    });
  });

  describe("report", () => {
    const check = "session-2-check";
    const states = () => readFileSync(join(runsFolder(ws), "session-states"), "utf8");
    const nameOf = (container: string) =>
      containerSessionName(sessionPrefix(undefined), basename(ws), container);
    const report = (args: readonly string[], sessionId?: string) =>
      run("report", args, "", sessionId === undefined ? {} : { CLAUDE_CODE_SESSION_ID: sessionId });
    const endedIn = (node: string, sessionId: string) => {
      const payload = { ...ended(node, true), session_id: sessionId };
      expect(outcome(payload).status).toBe(0);
      expect(runLog(payload).status).toBe(0);
    };
    const writeState = (patch: Partial<RunState>) =>
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), ...patch }),
      );
    const sessions = () => ({
      alpha: { name: nameOf("alpha"), sessionId: "s-alpha" },
      beta: { name: nameOf("beta"), sessionId: "s-beta" },
      gamma: { name: nameOf("gamma"), sessionId: "s-gamma" },
    });
    const waitingLine = (container: string) =>
      `Container ${container} has not reported its end yet. Start no step: end your turn; its session ${nameOf(container)} messages you when its run ends.\n`;
    const stoppedLine = (at: string) =>
      `Container alpha stopped the run${at}. Start no other step: tell the user, then close the run with ${runCloseLine(ws)}\n`;

    describe("in a three-container run", () => {
      beforeEach(async () => {
        await lay([], threeSessionFlow(repo.path));
        open("FD-12 fix the login");
        writeState({
          sessionId: hub,
          hubName: "hub-name",
          frontier: [review, check],
          sessions: sessions(),
        });
      });

      it("records a finished container, drops its steps from what next lists and shows it done", () => {
        endedIn(review, "s-alpha");
        writeState({ frontier: [review, check] });

        const result = report(["alpha", "finished"], "s-alpha");

        expect(result).toMatchObject({
          status: 0,
          stdout:
            "Recorded alpha as finished. Send `alpha finished` to hub-name with SendMessage, then end your turn.\n",
        });
        expect(stateOf("FD-12")).toMatchObject({ frontier: [check], ended: { alpha: "finished" } });
        const next = run("next").stdout;
        expect(next).toContain(check);
        expect(next).not.toContain(review);
        expect(states()).toContain(`${nameOf("alpha")} done\n`);
      });

      it("waits on the container after its last step, listing no next container's step until it reports finished", () => {
        writeState({ frontier: [review], sessions: { alpha: sessions().alpha } });
        endedIn(review, "s-alpha");

        expect(stateOf("FD-12").frontier).toEqual([]);
        expect(run("next").stdout).toBe(waitingLine("alpha"));

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
        expect(stateOf("FD-12").frontier).toEqual([check]);
        expect(run("next").stdout).toContain(`${check} (Check): container beta`);
      });

      it("gives a cleared hub the same wait, not the next container's step, before the container reports", () => {
        writeState({ frontier: [review], sessions: { alpha: sessions().alpha } });
        endedIn(review, "s-alpha");

        const cleared = run(
          "session-start",
          [],
          JSON.stringify({
            hook_event_name: "SessionStart",
            source: "clear",
            session_id: "s-cleared",
            cwd: ws,
          }),
        );

        expect(cleared.status, cleared.stderr).toBe(0);
        const context = contextOf(cleared.stdout);
        expect(context).toContain(waitingLine("alpha").trim());
        expect(context).not.toContain(check);
        expect(context).not.toContain("No step is left.");
      });

      it("refuses finished before the container's last step has run, changing nothing", () => {
        const before = stateOf("FD-12");

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout:
            "Container alpha has not reached its Stop step, so it is not finished; go on with its next step\n",
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it.each([
        ["another container's session", "s-beta"],
        ["the hub's session", hub],
      ])("refuses a report from %s, changing nothing", (_from, sessionId) => {
        endedIn(review, "s-alpha");
        const before = stateOf("FD-12");

        expect(report(["alpha", "finished"], sessionId)).toMatchObject({
          status: 1,
          stdout: `The report for alpha runs in container alpha's session ${nameOf("alpha")} (s-alpha), but this session is ${sessionId}; leave it to that session\n`,
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it("refuses a report from no Claude session, changing nothing", () => {
        const before = stateOf("FD-12");

        expect(report(["alpha", "stopped"])).toMatchObject({
          status: 1,
          stdout: `The report for alpha runs in container alpha's session ${nameOf("alpha")} (s-alpha), but this session is (none); leave it to that session\n`,
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it("refuses a report for a container whose session is not recorded, changing nothing", () => {
        const { beta, gamma } = sessions();
        writeState({ sessions: { beta, gamma } });
        const before = stateOf("FD-12");

        expect(report(["alpha", "stopped"], "s-alpha")).toMatchObject({
          status: 1,
          stdout: `The report for alpha runs in container alpha's own session, which has not been started; start it with ${containerStartLine(ws, "alpha")}\n`,
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it("records a stopped container by clearing every queued step, so next shows the stop instead of another container's step", () => {
        expect(report(["alpha", "stopped"], "s-alpha")).toMatchObject({
          status: 0,
          stdout:
            "Recorded alpha as stopped. Send your `alpha stopped at NODE <id>: <what the step shows>` line to hub-name with SendMessage, then end your turn.\n",
        });

        expect(stateOf("FD-12")).toMatchObject({ frontier: [], ended: { alpha: "stopped" } });
        expect(run("next").stdout).toBe(stoppedLine(""));
      });

      it("names the node a stopped container stopped at, once its session's reply named it", () => {
        expect(report(["alpha", "stopped"], "s-alpha").status).toBe(0);
        expect(
          runLog({
            ...fixture("stop.json"),
            cwd: ws,
            session_id: "s-alpha",
            last_assistant_message: "The tests fail.\nSTOPPED NODE session-1-review",
          }).status,
        ).toBe(0);

        expect(run("next").stdout).toBe(stoppedLine(" at NODE session-1-review"));
      });

      it("refuses finished after stopped, keeping the stop", () => {
        endedIn(review, "s-alpha");
        expect(report(["alpha", "stopped"], "s-alpha").status).toBe(0);
        const before = stateOf("FD-12");

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout:
            "Container alpha already reported stopped; send the workspace session that line again instead\n",
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
        expect(run("next").stdout).toBe(stoppedLine(""));
      });

      it("refuses a second finished, leaving the next container's step as it was", () => {
        endedIn(review, "s-alpha");
        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
        const before = stateOf("FD-12");

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout:
            "Container alpha already reported finished; send the workspace session that line again instead\n",
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it.each([
        [["alpha", "done"], "report needs a container slug and finished or stopped"],
        [["alpha"], "report needs a container slug and finished or stopped"],
        [["workspace", "finished"], "No session container is called workspace"],
        [["nope", "finished"], "No session container is called nope"],
      ])("refuses %j and changes nothing", (args, reason) => {
        const before = stateOf("FD-12");

        expect(report(args, "s-alpha")).toMatchObject({ status: 1, stdout: `${reason}\n` });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it("names the hub's name as the run records it now", () => {
        endedIn(review, "s-alpha");
        writeState({ hubName: "hub-name-resumed" });

        expect(report(["alpha", "finished"], "s-alpha").stdout).toContain(
          "to hub-name-resumed with SendMessage",
        );
      });

      it("refuses, recording nothing, when the run records no hub name", () => {
        endedIn(review, "s-alpha");
        const state: Partial<RunState> = stateOf("FD-12");
        delete state.hubName;
        writeFileSync(`${runFolder(ws, "FD-12")}/state.json`, canonicalJson(state));
        const before = stateOf("FD-12");

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout:
            "Run FD-12 records no name for its workspace session; write what you would send it into your output and end your turn\n",
        });

        expect(stateOf("FD-12")).toStrictEqual(before);
      });

      it("refuses when no run is in progress", () => {
        expect(run("close").status).toBe(0);

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout: "No run is in progress\n",
        });
      });
    });

    describe("in a container with a Branch", () => {
      const fix = "session-1-fix";
      const skip = "session-1-skip";
      const choice = "session-1-branch";

      const branchingAlpha = (): Flow => {
        const base = sessionsWorkflow([
          { name: "alpha", repo: repo.path, branch: "main", members: ["Review", "Fix", "Skip"] },
          { name: "beta", repo: repo.path, branch: "main", members: ["Check"] },
        ]);
        return parseFlow({
          ...base,
          settings: { ...base.settings, variables: [trueFalse("go")] },
          nodes: [...base.nodes, branch(choice, "go")],
          wires: [
            ...base.wires.filter(
              (each) =>
                each.from.node !== "workspace-1" &&
                each.from.node !== review &&
                each.from.node !== fix,
            ),
            thenWire(review, choice),
            wire(choice, "true", fix, "in"),
            wire(choice, "false", skip, "in"),
            thenWire(fix, "session-1-stop"),
            wire("workspace-1", "flow-out", "session-1", "flow-in"),
            wire("session-1", "flow-out", "session-2", "flow-in"),
            wire("session-2", "flow-out", "canvas-stop", "in"),
          ],
          containers: base.containers.map((container) =>
            container.id === "session-1"
              ? { ...container, nodes: [...container.nodes, choice] }
              : container,
          ),
        });
      };

      beforeEach(async () => {
        await lay([], branchingAlpha());
        open("FD-12 fix the login");
        const { alpha, beta } = sessions();
        writeState({
          sessionId: hub,
          hubName: "hub-name",
          frontier: [review],
          sessions: { alpha, beta },
        });
      });

      it("refuses finished after the step before the Branch, while the Branch's path has not run, and hands on to the next container only once finished", () => {
        endedIn(review, "s-alpha");
        const before = stateOf("FD-12");
        expect(before.frontier).toEqual([fix, skip]);

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(1);

        expect(stateOf("FD-12")).toStrictEqual(before);
        endedIn(fix, "s-alpha");
        expect(stateOf("FD-12").frontier).toEqual([skip]);
        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
        expect(stateOf("FD-12").frontier).toEqual([check]);
      });

      it("keeps a finished container ended when a step's outcome lands after the report", () => {
        endedIn(review, "s-alpha");
        endedIn(fix, "s-alpha");
        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);

        expect(outcome({ ...ended(review, true), session_id: "s-alpha" }).status).toBe(0);

        expect(stateOf("FD-12").frontier).toEqual([check]);
      });

      it("accepts finished once the Branch's path ran to the Stop, leaving the next container's step", () => {
        endedIn(review, "s-alpha");
        endedIn(fix, "s-alpha");

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);

        expect(stateOf("FD-12")).toMatchObject({ frontier: [check], ended: { alpha: "finished" } });
      });
    });

    const fixingAlpha = (fixVariable: Variable = trueFalse("fix")): Flow => {
      const fix = "session-1-fix";
      const choice = "session-1-branch";
      const base = sessionsWorkflow([
        { name: "alpha", repo: repo.path, branch: "main", members: ["Review", "Fix"] },
        { name: "beta", repo: repo.path, branch: "main", members: ["Check"] },
      ]);
      return parseFlow({
        ...base,
        settings: { ...base.settings, variables: [fixVariable] },
        nodes: [
          ...base.nodes.map((node) =>
            node.id === review
              ? {
                  ...node,
                  settings: {
                    ...node.settings,
                    produces: [
                      { variable: "fix", trueIf: "it needs a fix", falseIf: "it does not" },
                    ],
                  },
                }
              : node,
          ),
          branch(choice, "fix"),
        ],
        wires: [
          ...base.wires.filter(
            (each) =>
              each.from.node !== "workspace-1" &&
              each.from.node !== review &&
              each.from.node !== fix,
          ),
          thenWire(review, choice),
          wire(choice, "true", fix, "in"),
          wire(choice, "false", "session-1-stop", "in"),
          thenWire(fix, "session-1-stop"),
          wire("workspace-1", "flow-out", "session-1", "flow-in"),
          wire("session-1", "flow-out", "session-2", "flow-in"),
          wire("session-2", "flow-out", "canvas-stop", "in"),
        ],
        containers: base.containers.map((container) =>
          container.id === "session-1"
            ? { ...container, nodes: [...container.nodes, choice] }
            : container,
        ),
      });
    };

    describe("in a container whose Branch reads its Review's answer: yes runs Fix, no goes to the Stop", () => {
      const fix = "session-1-fix";

      const reviewed = (needsFix: boolean) => {
        const base = { ...ended(review, true), session_id: "s-alpha" };
        const payload = {
          ...base,
          tool_response: {
            ...(fixture("post-tool-use-agent.json")["tool_response"] as Record<string, unknown>),
            content: [
              {
                type: "text",
                text: `Reviewed.\n\n\`\`\`json\n${JSON.stringify({ fix: needsFix })}\n\`\`\``,
              },
            ],
          },
        };
        expect(outcome(payload).status).toBe(0);
        expect(runLog(payload).status).toBe(0);
      };

      beforeEach(async () => {
        await lay([], fixingAlpha());
        open("FD-12 fix the login");
        const { alpha, beta } = sessions();
        writeState({
          sessionId: hub,
          hubName: "hub-name",
          frontier: [review],
          sessions: { alpha, beta },
        });
      });

      it("refuses finished when the answer took yes and Fix has not run, then accepts it once Fix ran", () => {
        reviewed(true);
        const before = stateOf("FD-12");
        expect(before.frontier).toEqual([fix]);

        expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
          status: 1,
          stdout:
            "Container alpha has not reached its Stop step, so it is not finished; go on with its next step\n",
        });
        expect(stateOf("FD-12")).toStrictEqual(before);

        endedIn(fix, "s-alpha");
        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
        expect(stateOf("FD-12").frontier).toEqual([check]);
      });

      it("accepts finished right after the Review when the answer took no, dropping Fix", () => {
        reviewed(false);

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);

        expect(stateOf("FD-12")).toMatchObject({ frontier: [check], ended: { alpha: "finished" } });
      });

      describe("routing by the run's variables.json", () => {
        const notFinished =
          "Container alpha has not reached its Stop step, so it is not finished; go on with its next step\n";
        const record = (values: Record<string, unknown>) =>
          writeFileSync(`${runFolder(ws, "FD-12")}/variables.json`, JSON.stringify(values));

        it("refuses finished after a Review with no json answer when the run file says true, then accepts it once Fix ran", () => {
          record({ fix: true });
          endedIn(review, "s-alpha");

          expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
            status: 1,
            stdout: notFinished,
          });

          endedIn(fix, "s-alpha");
          expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
        });

        it("follows the run file over the Review's answer", () => {
          reviewed(false);
          record({ fix: true });

          expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
            status: 1,
            stdout: notFinished,
          });
        });

        it("follows a value recorded with variable", () => {
          expect(run("variable", ["fix", "true"]).status).toBe(0);
          endedIn(review, "s-alpha");

          expect(report(["alpha", "finished"], "s-alpha")).toMatchObject({
            status: 1,
            stdout: notFinished,
          });
        });
      });
    });

    describe("in a container whose Branch reads an Optional variable defaulting to true: true runs Fix, false goes to the Stop", () => {
      const fix = "session-1-fix";

      beforeEach(async () => {
        await lay([], fixingAlpha({ ...trueFalse("fix"), mode: "optional", default: "true" }));
        open("FD-12 fix the login");
        const { alpha, beta } = sessions();
        writeState({
          sessionId: hub,
          hubName: "hub-name",
          frontier: [review],
          sessions: { alpha, beta },
        });
      });

      it("refuses finished right after the Review while nothing is recorded, taking the default's true path", () => {
        endedIn(review, "s-alpha");

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(1);

        endedIn(fix, "s-alpha");
        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
      });
    });

    describe("in a container with a Loop around its Draft, capped at 3 rounds", () => {
      const draft = "session-1-draft";
      const roundOf = "session-1-loop";
      const events = () => `${runFolder(ws, "FD-12")}/events.jsonl`;
      const rounds = () =>
        fullEventLines(readFileSync(events(), "utf8")).filter((line) => line.event === "LoopRound");
      const round = (args: readonly string[], sessionId?: string) =>
        run(
          "round",
          args,
          "",
          sessionId === undefined ? {} : { CLAUDE_CODE_SESSION_ID: sessionId },
        );
      const decided = (decision: string) => {
        expect(round(["alpha", roundOf, decision], "s-alpha").status).toBe(0);
      };

      const loopingAlpha = (): Flow => {
        const base = sessionsWorkflow([
          { name: "alpha", repo: repo.path, branch: "main", members: ["Draft"] },
          { name: "beta", repo: repo.path, branch: "main", members: ["Check"] },
        ]);
        return parseFlow({
          ...base,
          nodes: [
            ...base.nodes.map((node) => (node.id === draft ? { ...node, parent: roundOf } : node)),
            loop(roundOf, { settings: { condition: "the draft is good", cap: 3, onCap: "ask" } }),
          ],
          wires: [
            ...base.wires.filter(
              (each) =>
                each.from.node !== "workspace-1" &&
                each.from.node !== "session-1-start" &&
                each.from.node !== draft,
            ),
            thenWire("session-1-start", roundOf),
            thenWire(roundOf, draft),
            thenWire(roundOf, "session-1-stop"),
            wire("workspace-1", "flow-out", "session-1", "flow-in"),
            wire("session-1", "flow-out", "session-2", "flow-in"),
            wire("session-2", "flow-out", "canvas-stop", "in"),
          ],
          containers: base.containers.map((container) =>
            container.id === "session-1"
              ? { ...container, nodes: [...container.nodes, roundOf] }
              : container,
          ),
        });
      };

      beforeEach(async () => {
        await lay([], loopingAlpha());
        open("FD-12 fix the login");
        writeState({
          sessionId: hub,
          hubName: "hub-name",
          frontier: [draft],
          sessions: { alpha: sessions().alpha },
        });
      });

      it("records a round's decision from the container's own session as one LoopRound line", () => {
        expect(round(["alpha", roundOf, "continue"], "s-alpha").status).toBe(0);

        expect(rounds()).toEqual([
          {
            at: expect.any(String),
            event: "LoopRound",
            sessionId: "s-alpha",
            payload: { node: roundOf, decision: "continue" },
          },
        ]);
      });

      it.each([
        ["from another session", ["alpha", roundOf, "continue"], "s-hub"],
        ["for a Loop of another container", ["alpha", "session-2-check", "continue"], "s-alpha"],
        ["for an id the flow does not have", ["alpha", "nope", "continue"], "s-alpha"],
        ["with a decision other than continue or done", ["alpha", roundOf, "again"], "s-alpha"],
      ])("refuses a round %s, appending nothing", (_case, args, sessionId) => {
        const before = readFileSync(events(), "utf8");

        const result = round(args, sessionId);

        expect(result.status).toBe(1);
        expect(result.stdout).not.toBe("");
        expect(readFileSync(events(), "utf8")).toBe(before);
      });

      it("refuses finished after a round that recorded continue, naming the Loop and its round lines, changing nothing", () => {
        endedIn(draft, "s-alpha");
        decided("continue");
        const before = stateOf("FD-12");

        const result = report(["alpha", "finished"], "s-alpha");

        expect(result.status).toBe(1);
        expect(result.stdout).toContain(`Loop NODE ${roundOf}`);
        expect(result.stdout).toContain(containerRoundLine(ws, "alpha", roundOf, "done"));
        expect(result.stdout).toContain(containerRoundLine(ws, "alpha", roundOf, "continue"));
        expect(stateOf("FD-12")).toStrictEqual(before);
        expect(run("next").stdout).not.toContain(containerStartLine(ws, "beta"));
      });

      it("accepts finished once a later round recorded done, and next starts beta", () => {
        endedIn(draft, "s-alpha");
        decided("continue");
        endedIn(draft, "s-alpha");
        decided("done");

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);

        expect(stateOf("FD-12").ended).toEqual({ alpha: "finished" });
        expect(run("next").stdout).toContain(containerStartLine(ws, "beta"));
      });

      it("accepts finished once three rounds recorded continue, reaching the cap", () => {
        for (let pass = 0; pass < 3; pass += 1) {
          endedIn(draft, "s-alpha");
          decided("continue");
        }

        expect(report(["alpha", "finished"], "s-alpha").status).toBe(0);
      });
    });
  });

  describe("container sessions through resume, stop and close", () => {
    const prefix = "fd-mt-test";
    const control = "fd-mt-test-other";
    const slugs = ["alpha", "beta", "gamma"] as const;
    let bin: string;
    let names: Record<(typeof slugs)[number], string>;
    let flowFor = threeSessionFlow;
    const env = () => ({
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FLOWDECK_SESSION_PREFIX: prefix,
      CLAUDE_CONFIG_DIR: join(home, "claude-config"),
    });
    const tmux = (name: string, ...args: string[]) =>
      spawnSync("tmux", ["-L", name, ...args], { encoding: "utf8" });
    const alive = (name: string) => tmux(name, "has-session", "-t", `=${name}`).status === 0;
    const keepAlive = (name: string) =>
      expect(tmux(name, "new-session", "-d", "-s", name, "sleep 600").status).toBe(0);
    const panePid = (name: string) =>
      tmux(name, "display-message", "-p", "-t", `=${name}:`, "#{pane_pid}").stdout.trim();
    const starts = () =>
      existsSync(join(bin, "starts.jsonl"))
        ? readFileSync(join(bin, "starts.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
        : [];
    const startEnvs = () =>
      readFileSync(join(bin, "starts.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { env: Record<string, string> }).env);
    const resumeHub = () =>
      run(
        "session-start",
        [],
        JSON.stringify({
          hook_event_name: "SessionStart",
          source: "resume",
          session_id: hub,
          cwd: ws,
        }),
        env(),
      );

    beforeEach(async () => {
      await lay([], flowFor(repo.path));
      names = {
        alpha: containerSessionName(prefix, basename(ws), "alpha"),
        beta: containerSessionName(prefix, basename(ws), "beta"),
        gamma: containerSessionName(prefix, basename(ws), "gamma"),
      };
      for (const container of slugs) mkdirSync(sessionWorktree(ws, container), { recursive: true });
      bin = join(home, "fake-claude-bin");
      await writeFakeClaude(bin);
      writeFileSync(
        join(bin, "agents.json"),
        JSON.stringify([{ sessionId: hub, name: "hub-name" }]),
      );
      run("open", [], "FD-12 fix the login. Run choices: auto mode", env());
      startSession(hub);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          hubName: "hub-name",
          sessions: Object.fromEntries(
            slugs.map((container) => [
              container,
              { name: names[container], sessionId: `s-${container}` },
            ]),
          ),
        }),
      );
      keepAlive(control);
    });

    afterEach(async () => {
      for (const name of [...Object.values(names), control]) await killTmuxServer(name);
    });

    it("records the hub's new name when it resumes under another name, and hub prints it", () => {
      expect(run("stop", [], "", env()).status).toBe(0);
      writeFileSync(
        join(bin, "agents.json"),
        JSON.stringify([{ sessionId: hub, name: "hub-name-resumed" }]),
      );

      expect(resumeHub().status).toBe(0);

      expect(stateOf("FD-12")).toMatchObject({ status: "running", hubName: "hub-name-resumed" });
      expect(run("hub", [], "", env())).toMatchObject({
        status: 0,
        stdout: "hub-name-resumed\n",
      });
    });

    it("restarts only the dead unfinished container, resuming its session, and wakes the live one the stop parked, when the hub resumes", () => {
      const shipped = { ...ended("session-3-ship", true), session_id: "s-gamma" };
      expect(runLog(shipped).status).toBe(0);
      expect(run("stop", [], "", env()).status).toBe(0);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          frontier: [review, "session-2-check"],
          ended: { gamma: "finished" },
        }),
      );
      expect(
        tmux(
          names.beta,
          "new-session",
          "-d",
          "-s",
          names.beta,
          `${join(bin, "claude")} --name ${names.beta}`,
        ).status,
      ).toBe(0);
      const betaPane = panePid(names.beta);
      const parking = guard(
        dispatch("session-2-check", { session_id: "s-beta", cwd: sessionWorktree(ws, "beta") }),
      );
      expect(deniedReason(parking.stdout)).toContain("Run FD-12 is stopped");
      expect(stateOf("FD-12").parked).toEqual(["beta"]);

      const result = resumeHub();

      expect(result.status, result.stderr).toBe(0);
      expect(contextOf(result.stdout)).not.toContain("Could not");
      expect(contextOf(result.stdout).split("\n")).not.toContain("Run choices: auto mode");
      const prefixOf = (slug: string) =>
        (
          JSON.parse(readFileSync(join(ws, "flow.json"), "utf8")) as {
            containers: { slug: string; prefix?: string }[];
          }
        ).containers.find((each) => each.slug === slug)?.prefix ?? "";
      const prompts = existsSync(join(bin, "prompts.jsonl"))
        ? readFileSync(join(bin, "prompts.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { name: string; prompt: string })
        : [];
      expect(prompts.filter((each) => each.name === names.alpha)).toEqual([
        { name: names.alpha, prompt: `/${prefixOf("alpha")}:run` },
      ]);
      expect(prompts.filter((each) => each.name === names.beta)).toEqual([
        { name: names.beta, prompt: `/${prefixOf("beta")}:run` },
      ]);
      expect(stateOf("FD-12").status).toBe("running");
      expect(stateOf("FD-12").parked ?? []).toEqual([]);
      const started = starts();
      expect(started).toHaveLength(1);
      const argv = started[0] ?? [];
      expect(argv[argv.indexOf("--resume") + 1]).toBe("s-alpha");
      expect(argv[argv.indexOf("--name") + 1]).toBe(names.alpha);
      expect(startEnvs()[0]).toMatchObject({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1" });
      expect(alive(names.alpha)).toBe(true);
      expect(panePid(names.beta)).toBe(betaPane);
      expect(alive(names.gamma)).toBe(false);
    });

    it("neither restarts nor wakes a container that reported its end, though its steps are still listed, when the hub resumes", () => {
      const shipped = { ...ended("session-3-ship", true), session_id: "s-gamma" };
      expect(runLog(shipped).status).toBe(0);
      expect(run("stop", [], "", env()).status).toBe(0);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          frontier: [review, "session-2-check"],
          ended: { alpha: "finished", beta: "finished", gamma: "finished" },
        }),
      );
      expect(
        tmux(
          names.beta,
          "new-session",
          "-d",
          "-s",
          names.beta,
          `${join(bin, "claude")} --name ${names.beta}`,
        ).status,
      ).toBe(0);

      const result = resumeHub();

      expect(result.status, result.stderr).toBe(0);
      expect(contextOf(result.stdout)).not.toContain("Could not");
      expect(existsSync(join(bin, "prompts.jsonl"))).toBe(false);
      expect(starts()).toEqual([]);
      expect(alive(names.alpha)).toBe(false);
    });

    it("shows the stop and starts no other container when the hub resumes after a container stopped the run", () => {
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), frontier: ["session-2-check"] }),
      );
      expect(run("stop", [], "", env()).status).toBe(0);
      expect(
        run("report", ["alpha", "stopped"], "", { ...env(), CLAUDE_CODE_SESSION_ID: "s-alpha" })
          .status,
      ).toBe(0);

      const result = resumeHub();

      expect(result.status, result.stderr).toBe(0);
      const context = contextOf(result.stdout);
      expect(context).toContain(
        `Container alpha stopped the run. Start no other step: tell the user, then close the run with ${runCloseLine(ws)}`,
      );
      expect(context).not.toContain("session-2-check");
      expect(starts()).toEqual([]);
      expect(existsSync(join(bin, "prompts.jsonl"))).toBe(false);
    });

    it("restarts a container whose session ended after its last step but before its report, resuming its session, when the hub resumes", () => {
      const reviewed = { ...ended(review, true), session_id: "s-alpha" };
      expect(runLog(reviewed).status).toBe(0);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          frontier: [],
          sessions: { alpha: { name: names.alpha, sessionId: "s-alpha" } },
        }),
      );
      const ending = {
        hook_event_name: "SessionEnd",
        session_id: "s-alpha",
        reason: "other",
        cwd: sessionWorktree(ws, "alpha"),
      };
      expect(run("session-end", [], JSON.stringify(ending), env()).status).toBe(0);
      expect(stateOf("FD-12").status).toBe("stopped");

      const result = resumeHub();

      expect(result.status, result.stderr).toBe(0);
      expect(contextOf(result.stdout)).not.toContain("Could not");
      expect(stateOf("FD-12").status).toBe("running");
      const started = starts();
      expect(started).toHaveLength(1);
      const argv = started[0] ?? [];
      expect(argv[argv.indexOf("--resume") + 1]).toBe("s-alpha");
      expect(argv[argv.indexOf("--name") + 1]).toBe(names.alpha);
      expect(alive(names.alpha)).toBe(true);
    });

    it("waits on a live container that has not reported, starting no other container, when the hub resumes", () => {
      const reviewed = { ...ended(review, true), session_id: "s-alpha" };
      expect(runLog(reviewed).status).toBe(0);
      expect(run("stop", [], "", env()).status).toBe(0);
      keepAlive(names.alpha);
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          frontier: [],
          sessions: { alpha: { name: names.alpha, sessionId: "s-alpha" } },
        }),
      );

      const result = resumeHub();

      expect(result.status, result.stderr).toBe(0);
      const context = contextOf(result.stdout);
      expect(context).toContain(
        `Container alpha has not reported its end yet. Start no step: end your turn; its session ${names.alpha} messages you when its run ends.`,
      );
      expect(context).not.toContain("session-2-check");
      expect(context).not.toContain("No step is left.");
      expect(starts()).toEqual([]);
      expect(existsSync(join(bin, "prompts.jsonl"))).toBe(false);
    });

    it("starts nothing when the hub resumes a finished run", () => {
      expect(run("close", [], "", env()).status).toBe(0);

      expect(resumeHub().status).toBe(0);

      expect(starts()).toEqual([]);
      expect(alive(names.alpha)).toBe(false);
    });

    it("stop ends the recorded sessions and nothing else", () => {
      keepAlive(names.alpha);
      keepAlive(names.beta);

      expect(run("stop", [], "", env()).status).toBe(0);

      expect(alive(names.alpha)).toBe(false);
      expect(alive(names.beta)).toBe(false);
      expect(alive(control)).toBe(true);
      expect(stateOf("FD-12")).toMatchObject({ status: "stopped", sessionId: hub });
    });

    it("close ends every recorded session still alive and nothing else", () => {
      keepAlive(names.alpha);
      keepAlive(names.gamma);

      expect(run("close", [], "", env()).status).toBe(0);

      expect(alive(names.alpha)).toBe(false);
      expect(alive(names.gamma)).toBe(false);
      expect(alive(control)).toBe(true);
      expect(stateOf("FD-12").status).toBe("done");
    });

    describe("with a Gate between alpha's Review and Fix", () => {
      const fix = "session-1-fix";
      const askAt = "session-1-gate";

      beforeAll(() => {
        flowFor = (repoPath) => {
          const base = sessionsWorkflow([
            { name: "alpha", repo: repoPath, branch: "main", members: ["Review", "Fix"] },
            { name: "beta", repo: repoPath, branch: "main", members: ["Check"] },
            { name: "gamma", repo: repoPath, branch: "main", members: ["Ship"] },
          ]);
          return parseFlow({
            ...base,
            nodes: [...base.nodes, gate(askAt)],
            wires: [
              ...base.wires.filter(
                (each) => each.from.node !== "workspace-1" && each.from.node !== review,
              ),
              thenWire(review, askAt),
              thenWire(askAt, fix),
              wire("workspace-1", "flow-out", "session-1", "flow-in"),
              wire("session-1", "flow-out", "session-2", "flow-in"),
              wire("session-2", "flow-out", "session-3", "flow-in"),
              wire("session-3", "flow-out", "canvas-stop", "in"),
            ],
            containers: base.containers.map((container) =>
              container.id === "session-1"
                ? { ...container, nodes: [...container.nodes, askAt] }
                : container,
            ),
          });
        };
      });

      afterAll(() => {
        flowFor = threeSessionFlow;
      });

      const alphaPrompts = () =>
        existsSync(join(bin, "prompts.jsonl"))
          ? readFileSync(join(bin, "prompts.jsonl"), "utf8")
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as { name: string; prompt: string })
              .filter((each) => each.name === names.alpha)
          : [];

      const askedAndHubClosed = () => {
        writeFileSync(
          `${runFolder(ws, "FD-12")}/state.json`,
          canonicalJson({
            ...stateOf("FD-12"),
            sessions: { alpha: { name: names.alpha, sessionId: "s-alpha" } },
          }),
        );
        const reviewed = { ...ended(review, true), session_id: "s-alpha" };
        expect(outcome(reviewed).status).toBe(0);
        expect(runLog(reviewed).status).toBe(0);
        expect(stateOf("FD-12").frontier).toEqual([fix]);
        expect(
          tmux(
            names.alpha,
            "new-session",
            "-d",
            "-s",
            names.alpha,
            `${join(bin, "claude")} --name ${names.alpha}`,
          ).status,
        ).toBe(0);
        const closing = {
          hook_event_name: "SessionEnd",
          session_id: hub,
          reason: "other",
          cwd: ws,
        };
        expect(run("session-end", [], JSON.stringify(closing), env()).status).toBe(0);
        expect(stateOf("FD-12").status).toBe("stopped");
      };

      it("prompts nothing into alpha while it waits on the Gate's answer, when the hub resumes", () => {
        askedAndHubClosed();

        const result = resumeHub();

        expect(result.status, result.stderr).toBe(0);
        expect(contextOf(result.stdout)).not.toContain("Could not");
        expect(stateOf("FD-12").status).toBe("running");
        expect(alphaPrompts()).toEqual([]);
        expect(starts()).toEqual([]);
        expect(alive(names.alpha)).toBe(true);
      });

      it("prompts alpha once after the stop denied its Fix, when the hub resumes", () => {
        askedAndHubClosed();
        const parking = guard(
          dispatch(fix, { session_id: "s-alpha", cwd: sessionWorktree(ws, "alpha") }),
        );
        expect(deniedReason(parking.stdout)).toContain("Run FD-12 is stopped");
        expect(stateOf("FD-12").parked).toEqual(["alpha"]);
        const alphaPrefix =
          (
            JSON.parse(readFileSync(join(ws, "flow.json"), "utf8")) as {
              containers: { slug: string; prefix?: string }[];
            }
          ).containers.find((each) => each.slug === "alpha")?.prefix ?? "";

        const result = resumeHub();
        const again = resumeHub();

        expect(result.status, result.stderr).toBe(0);
        expect(again.status, again.stderr).toBe(0);
        expect(contextOf(result.stdout)).not.toContain("Could not");
        expect(alphaPrompts()).toEqual([{ name: names.alpha, prompt: `/${alphaPrefix}:run` }]);
        expect(stateOf("FD-12").parked ?? []).toEqual([]);
        expect(starts()).toEqual([]);
      });
    });
  });

  describe("a session container holding only a Gate", () => {
    const prefix = "fd-mt-test";
    const flowSlugs = ["alpha", "gamma", "beta", "quiet"] as const;
    let bin: string;
    let names: Record<(typeof flowSlugs)[number], string>;
    const env = () => ({
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      FLOWDECK_SESSION_PREFIX: prefix,
      CLAUDE_CONFIG_DIR: join(home, "claude-config"),
    });
    const as = (sessionId: string) => ({ ...env(), CLAUDE_CODE_SESSION_ID: sessionId });
    const next = () => run("next", [], "", env()).stdout;
    const writeRunState = (patch: Partial<RunState>) =>
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({ ...stateOf("FD-12"), ...patch }),
      );
    const sessionEnd = (sessionId: string) =>
      run(
        "session-end",
        [],
        JSON.stringify({
          hook_event_name: "SessionEnd",
          session_id: sessionId,
          reason: "prompt_input_exit",
          cwd: ws,
        }),
        env(),
      );
    const starts = () =>
      existsSync(join(bin, "starts.jsonl"))
        ? readFileSync(join(bin, "starts.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => (JSON.parse(line) as { argv: string[] }).argv)
        : [];

    const gated = (first: "alpha" | "quiet" | undefined): Flow => {
      const specs = [
        ...(first === "alpha" ? [{ name: "alpha", members: ["Review"] }] : []),
        ...(first === "quiet" ? [{ name: "quiet", members: [] }] : []),
        ...(first === "quiet" ? [] : [{ name: "gamma", members: [] }]),
        { name: "beta", members: ["Check"] },
      ];
      const base = sessionsWorkflow(
        specs.map((spec) => ({ ...spec, repo: repo.path, branch: "main" })),
      );
      const ids = specs.map((_, index) => `session-${index + 1}`);
      const gammaId =
        first === "quiet" ? undefined : ids[specs.findIndex((spec) => spec.name === "gamma")];
      const askAt = `${gammaId ?? "none"}-gate`;
      return parseFlow({
        ...base,
        nodes:
          gammaId === undefined
            ? base.nodes
            : [...base.nodes, gate(askAt, { settings: { instruction: "Go on?" } })],
        wires: [
          ...base.wires.filter(
            (each) => each.from.node !== "workspace-1" && each.from.node !== `${gammaId}-start`,
          ),
          ...(gammaId === undefined
            ? []
            : [thenWire(`${gammaId}-start`, askAt), thenWire(askAt, `${gammaId}-stop`)]),
          wire("workspace-1", "flow-out", "session-1", "flow-in"),
          ...ids.slice(1).map((id, index) => wire(ids[index] ?? "", "flow-out", id, "flow-in")),
          wire(ids.at(-1) ?? "", "flow-out", "canvas-stop", "in"),
        ],
        containers: base.containers.map((container) =>
          container.id === gammaId
            ? { ...container, nodes: [...container.nodes, askAt] }
            : container,
        ),
      });
    };

    const setUp = async (first?: "alpha" | "quiet") => {
      await lay([], gated(first));
      names = Object.fromEntries(
        flowSlugs.map((each) => [each, containerSessionName(prefix, basename(ws), each)]),
      ) as typeof names;
      for (const each of flowSlugs) mkdirSync(sessionWorktree(ws, each), { recursive: true });
      bin = join(home, "fake-claude-bin");
      await writeFakeClaude(bin);
      writeFileSync(
        join(bin, "agents.json"),
        JSON.stringify([{ sessionId: hub, name: "hub-name" }]),
      );
      run("open", [], "FD-12 fix the login", env());
      startSession(hub);
      writeRunState({ hubName: "hub-name" });
    };
    const gateOf = (id: string) => `${id}-gate`;
    const recordGamma = () =>
      writeRunState({ sessions: { gamma: { name: names.gamma, sessionId: "s-gamma" } } });

    afterEach(async () => {
      for (const name of Object.values(names ?? {})) await killTmuxServer(name);
    });

    it("is named by next with its start line when it comes first, its Gate on the frontier", async () => {
      await setUp();

      const lines = next();

      expect(lines).toContain(containerStartLine(ws, "gamma"));
      expect(lines).not.toContain(containerStartLine(ws, "beta"));
      expect(lines).not.toContain("No step is left.");
      expect(stateOf("FD-12").frontier).toEqual([gateOf("session-1")]);
    });

    it("is named by next with its start line once the container before it finished", async () => {
      await setUp("alpha");
      writeRunState({ sessions: { alpha: { name: names.alpha, sessionId: "s-alpha" } } });
      const reviewed = { ...ended(review, true), session_id: "s-alpha" };
      expect(outcome(reviewed).status).toBe(0);
      expect(runLog(reviewed).status).toBe(0);

      expect(run("report", ["alpha", "finished"], "", as("s-alpha")).status).toBe(0);

      expect(next()).toContain(containerStartLine(ws, "gamma"));
    });

    it("gets its own recorded session from start, shown running", async () => {
      await setUp();

      const result = run("start", ["gamma"], "", env());

      expect(result.status, result.stderr).toBe(0);
      expect(stateOf("FD-12").sessions?.["gamma"]?.name).toBe(names.gamma);
      expect(readFileSync(join(runsFolder(ws), "session-states"), "utf8")).toContain(
        `${names.gamma} running\n`,
      );
    });

    it("hands on to the next container once its session reports finished", async () => {
      await setUp();
      recordGamma();

      expect(run("report", ["gamma", "finished"], "", as("s-gamma")).status).toBe(0);

      expect(stateOf("FD-12")).toMatchObject({
        ended: { gamma: "finished" },
        frontier: ["session-2-check"],
      });
      expect(next()).toContain(containerStartLine(ws, "beta"));
    });

    it("stops the run at its Gate when its session reports stopped, never starting the next container", async () => {
      await setUp();
      recordGamma();

      expect(run("report", ["gamma", "stopped"], "", as("s-gamma")).status).toBe(0);
      expect(
        runLog({
          hook_event_name: "Stop",
          session_id: "s-gamma",
          last_assistant_message: `Stopping.\n${"STOPPED NODE"} ${gateOf("session-1")}`,
        }).status,
      ).toBe(0);

      expect(stateOf("FD-12")).toMatchObject({ ended: { gamma: "stopped" }, frontier: [] });
      expect(next()).toBe(
        `Container gamma stopped the run at NODE ${gateOf("session-1")}. Start no other step: tell the user, then close the run with ${runCloseLine(ws)}\n`,
      );
      expect(stateOf("FD-12").sessions?.["beta"]).toBeUndefined();
    });

    it("refuses its report from the hub's session, changing nothing", async () => {
      await setUp();
      recordGamma();
      const before = stateOf("FD-12");

      expect(run("report", ["gamma", "finished"], "", as(hub)).status).toBe(1);

      expect(stateOf("FD-12")).toStrictEqual(before);
    });

    it("leaves the run running when its session ends after it reported finished", async () => {
      await setUp();
      recordGamma();
      expect(run("report", ["gamma", "finished"], "", as("s-gamma")).status).toBe(0);

      expect(sessionEnd("s-gamma").status).toBe(0);

      expect(stateOf("FD-12").status).toBe("running");
    });

    it("stops the run when its session ends before it reported", async () => {
      await setUp();
      recordGamma();

      expect(sessionEnd("s-gamma").status).toBe(0);

      expect(stateOf("FD-12").status).toBe("stopped");
    });

    it("stops the run when the hub's session ends", async () => {
      await setUp();
      recordGamma();

      expect(sessionEnd(hub).status).toBe(0);

      expect(stateOf("FD-12").status).toBe("stopped");
    });

    it("is restarted, resuming its session, when the hub resumes while it is unreported and gone", async () => {
      await setUp();
      recordGamma();
      expect(run("stop", [], "", env()).status).toBe(0);

      const result = run(
        "session-start",
        [],
        JSON.stringify({
          hook_event_name: "SessionStart",
          source: "resume",
          session_id: hub,
          cwd: ws,
        }),
        env(),
      );

      expect(result.status, result.stderr).toBe(0);
      const argv = starts()[0] ?? [];
      expect(argv[argv.indexOf("--resume") + 1]).toBe("s-gamma");
      expect(argv[argv.indexOf("--name") + 1]).toBe(names.gamma);
    });

    it("skips a session container with neither an Agent nor a Gate, naming the next one", async () => {
      await setUp("quiet");

      const lines = next();

      expect(lines).toContain(containerStartLine(ws, "beta"));
      expect(lines).not.toContain(containerStartLine(ws, "quiet"));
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
      writeFileSync(
        `${runFolder(ws, "FD-12")}/state.json`,
        canonicalJson({
          ...stateOf("FD-12"),
          sessionId: hub,
          sessions: { [slug]: { name: "fd-mt-test-web", sessionId: "s-web" } },
        }),
      );
    });

    const fromWeb = (cwd: string) => dispatch(review, { cwd, session_id: "s-web" });

    it("next lists each step with its container, worktree and branch", () => {
      const result = run("next");

      expect(result.status).toBe(0);
      const line = result.stdout.split("\n").find((each) => each.includes(review)) ?? "";
      expect(line).toContain(slug);
      expect(line).toContain(worktree);
      expect(line).toContain(branch);
    });

    it("denies a step dispatched outside its worktree, naming both places", () => {
      const reason = deniedReason(guard(fromWeb(ws)).stdout) ?? "";

      expect(reason).toContain(worktree);
      expect(reason.replaceAll(worktree, "")).toContain(ws);
    });

    it("denies a step whose worktree is on another branch, naming both branches", () => {
      git(worktree, "switch", "--quiet", "-c", "elsewhere");

      const reason = deniedReason(guard(fromWeb(worktree)).stdout);

      expect(reason).toContain(branch);
      expect(reason).toContain("elsewhere");
    });

    it("allows the step in its worktree on its branch", () => {
      expect(guard(fromWeb(worktree))).toMatchObject({ status: 0, stdout: "" });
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
    startSession("s-1");
    const id = (n: number) => `workspace-1-s${n}`;

    for (let n = 1; n <= 20; n++) {
      await Promise.all([
        startProcess(
          scriptPath,
          ["guard", ws],
          JSON.stringify(dispatch(id(n), { session_id: "s-1" })),
        ).closed,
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
        sessionId: "s-1",
      });
    }
  }, 120_000);
});
