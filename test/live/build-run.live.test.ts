import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeCli } from "../../src/adapters/claude/claude-cli.js";
import { TmuxSessionHost } from "../../src/adapters/tmux/tmux-session-host.js";
import { prepareKit } from "../../src/adapters/node-fs/kit-copy.js";
import { shellQuote } from "../../src/core/compiler/hook-settings.js";
import { type Flow } from "../../src/core/flow/schema.js";
import { runsFolder } from "../../src/core/run/workspace.js";
import { killTmuxServer, removeClaudeSessions, sleep } from "../fixtures/live-claude.js";
import { paneText } from "../fixtures/live-evidence.js";
import {
  liveBuildAgents,
  liveEngine,
  sessionIdsIn,
  type LiveEngine,
} from "../fixtures/live-engine.js";
import { asWorkspaceWorkflow, liveInstructions } from "../fixtures/flow-builders.js";
import { createTmpRepo, type TmpRepo } from "../fixtures/tmp-repo.js";
import { useTempClaudeConfig } from "../fixtures/claude-config.js";

const run = promisify(execFile);
const kitSourceDir = fileURLToPath(new URL("../../kit", import.meta.url));
const buildTimeoutMs = 900_000;
const testTimeoutMs = 1_500_000;
const runDeadlineMs = 300_000;
const at = (x: number) => ({ x, y: 0 });
const then = (from: string, to: string) => ({
  kind: "then",
  from: { node: from, port: "out" },
  to: { node: to, port: "in" },
});

type Step = {
  type: "agent";
  id: string;
  label: string;
  instructions: string;
};

function liveFlow(steps: Step[]): Flow {
  const ids = ["t", ...steps.map((step) => step.id), "o"];
  return asWorkspaceWorkflow(
    {
      nodes: [
        { id: "t", label: "Start", type: "trigger", position: at(0), settings: {} },
        ...steps.map((step, index) => ({
          id: step.id,
          label: step.label,
          type: step.type,
          position: at(index + 1),
          settings: {
            instructions: liveInstructions(step.instructions),
            model: "haiku",
          },
        })),
        {
          id: "o",
          label: "Done",
          type: "output",
          position: at(steps.length + 1),
          settings: { name: "result", type: "text" },
        },
      ],
      wires: ids.slice(1).map((id, index) => then(ids[index] ?? "", id)),
      settings: { buildModel: "haiku", permissionMode: "acceptEdits" },
    },
    { model: "haiku" },
  );
}

async function contentOrEmpty(path: string): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch {
    return "";
  }
}

describe.skipIf(process.env.FLOWDECK_LIVE !== "1")("built flows run with real claude", () => {
  useTempClaudeConfig();
  let home: string;
  let repo: TmpRepo;
  let engine: LiveEngine | undefined;
  let socketName: string;
  let workFolder: string | undefined;

  const builds = () => {
    const kit = prepareKit({ sourceDir: kitSourceDir, home });
    engine = liveEngine({
      home,
      repo: repo.path,
      buildAgents: liveBuildAgents(home),
      kit: () => kit,
      buildTimeoutMs,
    });
    return engine;
  };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "fd-home-"));
    repo = await createTmpRepo({ commit: true });
    engine = undefined;
    socketName = `fd-lt-${randomBytes(4).toString("hex")}`;
    workFolder = undefined;
  });

  afterEach(async () => {
    console.error(
      `pane of ${socketName} before cleanup:\n${await paneText(socketName, socketName)}`,
    );
    await killTmuxServer(socketName);
    if (workFolder !== undefined) {
      await removeClaudeSessions(workFolder, await sessionIdsIn(await realpath(workFolder)));
    }
    await engine?.cleanup();
    await repo.cleanup();
    await rm(home, { recursive: true, force: true });
  }, 120_000);

  describe("AT-14", () => {
    it(
      "runs /<build-name>:run in plain claude in the worktree, leaving every declared output and no hook error",
      { timeout: testTimeoutMs },
      async () => {
        const name = "live-plain";
        const flow = liveFlow([
          {
            type: "agent",
            id: "p1",
            label: "Write plan",
            instructions:
              'Write this one line to plan.md: "Plan: greet the user by name on the home page."',
          },
          {
            type: "agent",
            id: "a1",
            label: "Expand plan",
            instructions:
              "Read plan.md and write to steps.md two numbered steps that carry out that plan.",
          },
          {
            type: "agent",
            id: "a2",
            label: "Review steps",
            instructions:
              "Read steps.md and write to review.md one line: OK, or the one problem you see. The flow ends here; the line is a record and nothing acts on it.",
          },
        ]);
        const built = await builds().saveAndBuild(flow, { name });
        expect(built.outcome.outcome).toBe("built");
        const folder = built.workFolder;
        console.log(
          [...built.files]
            .filter(
              ([path]) => path.startsWith("plugin/skills/") || path.startsWith("plugin/agents/"),
            )
            .map(([path, content]) => `== ${path}\n${content}`)
            .join("\n"),
        );
        workFolder = folder;
        const outputs = ["plan.md", "steps.md", "review.md"];
        const sessions = new TmuxSessionHost({ socketName });
        const cli = new ClaudeCli({ sessions });

        await sessions.start(
          socketName,
          folder,
          `claude --add-dir ${shellQuote(runsFolder(built.dir))} --settings settings.json --plugin-dir plugin --model haiku`,
        );
        await cli.waitUntilReady(socketName);
        await cli.sendPrompt(socketName, `/${name}:run`);
        const written = async () =>
          (await Promise.all(outputs.map((file) => contentOrEmpty(join(folder, file))))).every(
            (content) => content !== "",
          );
        for (let waited = 0; waited < runDeadlineMs && !(await written()); waited += 1000) {
          await sleep(1000);
        }
        for (
          let waited = 0;
          waited < 60_000 && (await sessions.capture(socketName)).includes("esc to interrupt");
          waited += 1000
        ) {
          await sleep(1000);
        }

        const { stdout: scrollback } = await run("tmux", [
          "-L",
          socketName,
          "capture-pane",
          "-p",
          "-S",
          "-",
          "-t",
          `=${socketName}:`,
        ]);
        const contents = Object.fromEntries(
          await Promise.all(
            outputs.map(async (file) => [file, await contentOrEmpty(join(folder, file))] as const),
          ),
        );
        const { stdout: found } = await run("find", [
          built.dir,
          "-name",
          "*.md",
          "-newer",
          join(built.dir, "manifest.json"),
        ]);
        console.log(
          `outputs: ${JSON.stringify(contents)}\nmd files written after the build:\n${found}\nscrollback:\n${scrollback}`,
        );
        expect(outputs.filter((file) => contents[file] === "")).toEqual([]);
        expect(scrollback).not.toMatch(/hook error|hook failed|non-blocking status code/i);
      },
    );
  });
});
