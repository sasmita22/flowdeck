import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildReportSchema } from "../../src/core/compiler/build-report.js";
import {
  namedSendLine,
  replyFallbackLine,
  sessionNamedSendLine,
} from "../../src/core/compiler/emit.js";
import { scopeLine } from "../../src/core/compiler/scope-line.js";
import { SHARED_PIECE_TOOL } from "../../src/core/compiler/shared.js";
import { frontmatterOf } from "../fixtures/kit-frontmatter.js";

const kitDir = fileURLToPath(new URL("../../kit/", import.meta.url));

const skillNames = [
  "analyze-job",
  "audit-duplicates",
  "audit-handoffs",
  "audit-orchestrator",
  "extract-shared",
  "fit-to-repo",
  "write-agent",
  "write-skill",
  "write-workspace-rules",
];

const readKit = (path: string): string => {
  const full = join(kitDir, path);
  return existsSync(full) ? readFileSync(full, "utf8") : "";
};

const kitFiles = (dir = kitDir): string[] => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? kitFiles(full) : [relative(kitDir, full)];
  });
};

const skill = (name: string) => readKit(`skills/${name}/SKILL.md`);

const kitSkillDirs = (): string[] =>
  existsSync(join(kitDir, "skills"))
    ? readdirSync(join(kitDir, "skills"), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];

const agentNames = ["piece-auditor", "handoff-auditor"];

const skillsReadBy = (agent: string): string[] => {
  const fromSkillPath = agent.slice(agent.indexOf("/skills/<name>/SKILL.md"));
  const section = fromSkillPath.slice(0, fromSkillPath.search(/^## /m));
  return [...section.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map(([, name]) => name ?? "");
};

const unresolved = (names: readonly string[], dirs: readonly string[]) =>
  names.filter((name) => !dirs.includes(name));

const scopeLineFragments = scopeLine({ build: "\0", repo: "\0", workspace: "\0" })
  .split("\0")
  .filter((fragment) => fragment.trim() !== "");

const reportFields = Object.keys(buildReportSchema.shape);

const entryKeys = (field: string): string[] => {
  const array = buildReportSchema.shape[field as keyof typeof buildReportSchema.shape];
  return array instanceof z.ZodArray && array.element instanceof z.ZodObject
    ? Object.keys(array.element.shape)
    : [];
};

describe("the build kit", () => {
  it.each([
    ["the reply line", replyFallbackLine],
    ["the workspace send rule", namedSendLine],
    ["the session send rule", sessionNamedSendLine],
  ])("write-workspace-rules quotes %s exactly as code writes it", (_name, line) => {
    expect(skill("write-workspace-rules")).toContain(`\`${line}\``);
  });

  it("is the flowdeck-build plugin", () => {
    const manifest = readKit(".claude-plugin/plugin.json");

    expect(manifest).not.toBe("");
    expect(JSON.parse(manifest)).toMatchObject({ name: "flowdeck-build" });
  });

  it("has exactly the nine build skills", () => {
    expect(kitSkillDirs().sort()).toEqual([...skillNames].sort());
  });

  it.each(agentNames)("agent %s reads only skills that are kit skill folders", (name) => {
    const names = skillsReadBy(readKit(`agents/${name}.md`));

    expect(names.length).toBeGreaterThan(0);
    expect(unresolved(names, kitSkillDirs())).toEqual([]);
  });

  it("has every kit skill read by an agent", () => {
    const read = agentNames.flatMap((name) => skillsReadBy(readKit(`agents/${name}.md`)));

    expect(unresolved(kitSkillDirs(), read)).toEqual([]);
  });

  it("rejects an agent that names a skill with no kit folder", () => {
    const agent = readKit("agents/handoff-auditor.md").replace(
      "`audit-handoffs`",
      "`audit-handofs`",
    );

    expect(unresolved(skillsReadBy(agent), kitSkillDirs())).toEqual(["audit-handofs"]);
  });

  it.each(skillNames)("skill %s has a SKILL.md with its name and a description", (name) => {
    const fields = frontmatterOf(skill(name));

    expect(fields.get("name")).toBe(name);
    expect(fields.get("description") ?? "").not.toBe("");
  });

  it.each(["write-skill", "write-agent"])(
    "%s requires the scope line first in every description and has it checked",
    (name) => {
      const content = skill(name);

      for (const fragment of scopeLineFragments) expect(content).toContain(fragment);
      expect(content).toMatch(/check[^.\n]*scope line|scope line[^.\n]*check/i);
    },
  );

  it.each([
    ["audit-handoffs", ["questions"]],
    ["audit-duplicates", ["merges", "keptApart"]],
    ["write-skill", ["mixedJobs"]],
    ["write-agent", ["mixedJobs"]],
    ["analyze-job", ["needs"]],
    ["extract-shared", ["shared"]],
  ])("%s names the build-report.json fields it writes, with their entry shape", (name, fields) => {
    const content = skill(name);

    expect(content).toContain("build-report.json");
    for (const field of fields) {
      expect(reportFields).toContain(field);
      expect(content).toContain(`\`${field}\``);
      expect(entryKeys(field).length, field).toBeGreaterThan(0);
      for (const key of entryKeys(field)) expect(content, `${field}.${key}`).toContain(`"${key}"`);
    }
  });

  it.each(["piece-auditor", "handoff-auditor"])("agent %s may only read and edit", (name) => {
    const fields = frontmatterOf(readKit(`agents/${name}.md`));

    expect(fields.get("name")).toBe(name);
    expect(fields.get("tools")).toBe("Read, Edit, Glob, Grep");
  });

  it.each([
    ["skill fit-to-repo", "skills/fit-to-repo/SKILL.md"],
    ["agent piece-auditor", "agents/piece-auditor.md"],
    ["agent handoff-auditor", "agents/handoff-auditor.md"],
  ])("%s finds the target repo at the prompt's REPO path", (_, path) => {
    expect(readKit(path)).toContain("`REPO <path>`");
  });

  it.each([
    ["skill fit-to-repo", "skills/fit-to-repo/SKILL.md"],
    ["agent piece-auditor", "agents/piece-auditor.md"],
    ["agent handoff-auditor", "agents/handoff-auditor.md"],
  ])("%s says run-time facts are never build-time questions", (_, path) => {
    const content = readKit(path);

    expect(content).toContain("never build-time questions");
    for (const fact of ["branch", "diff", "git state", "script output", "files will exist"]) {
      expect(content, fact).toContain(fact);
    }
  });

  it("audit-duplicates merges same-job nodes whatever their output layout or wording, never asking", () => {
    expect(skill("audit-duplicates")).toMatch(
      /layout or wording[^\n]*never block a merge[^\n]*never a question/,
    );
  });

  it.each([
    ["skill write-agent", "skills/write-agent/SKILL.md"],
    ["agent piece-auditor", "agents/piece-auditor.md"],
  ])("%s keeps each merged node's own layout as that node's details", (_, path) => {
    expect(readKit(path)).toContain("`NODE <id>: <layout>`");
  });

  it.each([
    "agents/piece-auditor.md",
    "agents/handoff-auditor.md",
    "skills/audit-handoffs/SKILL.md",
    "skills/fit-to-repo/SKILL.md",
    "skills/write-agent/SKILL.md",
    "skills/audit-orchestrator/SKILL.md",
    "skills/audit-duplicates/SKILL.md",
  ])("%s says a question is only for a blueprint input", (path) => {
    const content = readKit(path);

    expect(content).toContain("A question is only for a blueprint input");
    expect(content).toContain("decided inside the node's portion, never a question");
    expect(content).not.toContain("leaves undecided");
  });

  it.each(["agents/piece-auditor.md", "agents/handoff-auditor.md"])(
    "%s settles a question with its answer and never raises it again",
    (path) => {
      const content = readKit(path);

      expect(content).toContain("Each `ANSWER` settles the `QUESTION` before it");
      expect(content).toContain("never raise that question again");
    },
  );

  it.each(["agents/piece-auditor.md", "agents/handoff-auditor.md"])(
    "%s has no never-guess banner",
    (path) => {
      expect(readKit(path)).not.toContain("Never guess");
    },
  );

  it("agent piece-auditor fixes a piece within its portion instead of asking", () => {
    const content = readKit("agents/piece-auditor.md");

    expect(content).toContain("stays as drafted or is fixed within its portion");
    expect(content).not.toContain("becomes a question");
    expect(content).not.toContain("Add a question naming the node");
    expect(content).not.toContain("If you cannot, add a question");
  });

  it("agent piece-auditor names the reader of a file no node writes as the question's node", () => {
    expect(readKit("agents/piece-auditor.md")).toContain(
      'For a read with no writer, `"nodeId"` is the reader and `"otherNodeId"` the upstream node expected to write it.',
    );
  });

  it("agent handoff-auditor never asks about what only code or the user can change", () => {
    expect(readKit("agents/handoff-auditor.md")).not.toContain("only code or the user can change");
  });

  it("skill write-agent invents no stop rule", () => {
    const content = skill("write-agent");

    expect(content).toContain(
      "a stuck path or a retry cap only where the node's own text states one",
    );
    expect(content).not.toContain("stop and report the blocker");
  });

  it("skill fit-to-repo quotes the repo's gate and adds no obligation", () => {
    const content = skill("fit-to-repo");

    expect(content).toContain("quote that gate's command exactly as the repo writes it");
    expect(content).toContain(
      "A node that reviews or checks work judges it against the repo's gates",
    );
    expect(content).toContain(
      "- [ ] A review or check piece names each repo gate with its command quoted.",
    );
    expect(content).toContain(
      "never add a step, gate or obligation the node's own steps do not call for",
    );
    expect(content).not.toContain("If the piece cannot work without that answer");
  });

  it("skill audit-orchestrator adds no rule the nodes do not state", () => {
    const content = skill("audit-orchestrator");

    expect(content).toContain(
      "A rule the blueprint's nodes do not state is never added and never a question",
    );
    expect(content).toContain("A flow with none of these nodes gets no such rule");
    expect(content).not.toContain("is a question naming its node");
  });

  it("skill audit-handoffs limits retries to the node's text and names the user's gap", () => {
    const content = skill("audit-handoffs");

    expect(content).toContain("only to a retry the node's own text states");
    expect(content).toContain("gap the user must close");
    expect(content).not.toContain("code or the user must close");
    expect(content).not.toContain("Every loop and retry has a cap");
    expect(content).not.toContain('a missing "at most 3 tries"');
  });

  it("skill audit-duplicates keeps unmergeable nodes apart without asking", () => {
    const content = skill("audit-duplicates");

    expect(content).toContain("keep them apart, never a question");
    expect(content).not.toContain("add a question naming both nodes");
  });

  it.each(["agents/piece-auditor.md", "agents/handoff-auditor.md"])(
    "%s reads analyze-job and extract-shared where their outputs are written",
    (path) => {
      const names = skillsReadBy(readKit(path));

      if (path === "agents/piece-auditor.md") expect(names).toContain("analyze-job");
      else {
        expect(names).toContain("extract-shared");
        expect(names.indexOf("extract-shared")).toBeGreaterThan(names.indexOf("audit-duplicates"));
      }
    },
  );

  it.each(["skills/extract-shared/SKILL.md", "skills/write-agent/SKILL.md"])(
    "%s runs a shared piece with the Skill tool as <prefix>:<name>, never SlashCommand",
    (path) => {
      const content = readKit(path);

      expect(content).toContain(`the \`${SHARED_PIECE_TOOL}\` tool`);
      expect(content).toContain("`<prefix>:<name>`");
      expect(content).not.toContain("SlashCommand");
    },
  );

  it("skill analyze-job reads an Agent's instructions and produces, and no role", () => {
    const settingsLine =
      skill("analyze-job")
        .split("\n")
        .find((line) => line.includes("read its `settings`")) ?? "";

    expect(settingsLine).toContain("`instructions`");
    expect(settingsLine).not.toContain("`role`");
  });

  it("skill extract-shared invents no need and names every file by its path from the repo root", () => {
    const content = skill("extract-shared");

    expect(content).toContain("Never invent a need");
    expect(content).toContain("a path from the repo root");
    expect(content).not.toMatch(/write [^.\n]*(?:to|in) the current directory/i);
  });

  it("skill extract-shared makes a skill unless the instructions call the procedure a command a person runs by name", () => {
    expect(skill("extract-shared")).toContain(
      "a command only when the agents' instructions call the procedure a command a person also runs by name",
    );
  });

  it("agent piece-auditor references every SHARED line's piece", () => {
    expect(readKit("agents/piece-auditor.md")).toContain("`SHARED <prefix>:<name>`");
  });

  it.each([
    "skills/write-agent/SKILL.md",
    "skills/extract-shared/SKILL.md",
    "skills/analyze-job/SKILL.md",
    "agents/piece-auditor.md",
  ])("%s never has a built agent list its tools", (path) => {
    const content = readKit(path);
    const body = content
      .replace(/^---\n[\s\S]*?\n---\n/, "")
      .split("\n")
      .filter((line) => !line.startsWith("| `tools`"))
      .join("\n");

    expect(body).not.toContain("`tools`");
    expect(body).not.toContain("`tools:`");
    expect(body).not.toContain("permissions.allow");
    expect(content).not.toMatch(/fewest tools/i);
  });

  it("agent piece-auditor fixes a stop-marker failure by restoring the marker exactly", () => {
    const row = readKit("agents/piece-auditor.md")
      .split("\n")
      .find((line) => line.startsWith("| `stop-marker`"));

    expect(row).toMatch(/restore[^|]*`STOPPED NODE <nodeId>`[^|]*exactly as code wrote it/i);
  });

  it("skill audit-orchestrator keeps every stop marker as written", () => {
    const limits = skill("audit-orchestrator").split("## Hard limits")[1]?.split("\n## ")[0] ?? "";

    expect(limits).toContain("`STOPPED NODE <nodeId>`");
    expect(limits).toMatch(/keep[^\n]*`STOPPED NODE <nodeId>`[^\n]*exactly as written/i);
  });

  it("agent piece-auditor fixes a tools failure by deleting the tools line", () => {
    const row = readKit("agents/piece-auditor.md")
      .split("\n")
      .find((line) => line.startsWith("| `tools`"));

    expect(row).toMatch(/delete[^|]*`tools:` line/i);
    expect(row).not.toMatch(/\blist\b/i);
  });

  it.each(["agents/piece-auditor.md", "agents/handoff-auditor.md"])(
    "%s keeps needs and shared in build-report.json when it edits the file",
    (path) => {
      expect(readKit(path)).toContain("Keep every `needs` and `shared` entry as it is");
    },
  );

  it.each(kitFiles())("%s names no Prompt or Script node and no removed kit skill", (file) => {
    expect(readKit(file)).not.toMatch(
      /\bPrompt\b|\bScript\b|write-step|write-script|step skill|script:</,
    );
  });

  it.each(kitFiles())(
    "%s names no given or writes setting, no hand-off template and no Branch decided by a value",
    (file) => {
      expect(readKit(file)).not.toMatch(
        /`given`|`writes`|plugin\/templates|@template|write-handoff-template|decided by a value/,
      );
    },
  );

  it.each(kitFiles().filter((file) => file.startsWith("skills/")))(
    "%s gives variables and produce rows no yes/no wording",
    (file) => {
      expect(readKit(file)).not.toMatch(/yesIf|noIf|yes\/no|yes or no/i);
    },
  );

  it("skill write-workspace-rules keeps no Variables lines and points at the run's variables file", () => {
    const content = skill("write-workspace-rules");

    expect(content).not.toMatch(/Variables? lines?/);
    expect(content).toContain("the run's variables file");
  });

  it.each(kitFiles())("%s names no File wire", (file) => {
    expect(readKit(file)).not.toMatch(/\bfile`?[- ]wires?\b/i);
  });

  it("leaves no file marked @unfilled", () => {
    const files = kitFiles();

    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => readKit(file).includes("@unfilled"))).toEqual([]);
  });
});
