import { describe, expect, it } from "vitest";
import { layDown, type LayDownDeps } from "../../../src/core/compiler/build.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import {
  checkBuild,
  failureLine,
  type BuildCheckFailure,
  type BuildCheckInputs,
} from "../../../src/core/compiler/check-build.js";
import type { BuildFile, Manifest } from "../../../src/core/compiler/lower.js";
import { orchestratorPath, orchestratorSkill } from "../../../src/core/compiler/orchestrator.js";
import { scopeLine, type ScopeParts } from "../../../src/core/compiler/scope-line.js";
import { descriptionOf } from "../../../src/core/compiler/merge.js";
import { scopeOf } from "../../../src/core/compiler/scope-line.js";
import { applyShared, sharedPath } from "../../../src/core/compiler/shared.js";
import type { BuildReport } from "../../../src/core/compiler/build-report.js";
import { containerStartLine } from "../../../src/core/compiler/flowdeck-plugin.js";
import { standardRules } from "../../../src/core/compiler/standard-rules.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import {
  agent,
  gate,
  loop,
  onMainFlow,
  onWorkspaceMainFlow,
  thenWire,
  twoSessionWorkflow,
} from "../../fixtures/flow-builders.js";
import { oneSession } from "../../fixtures/one-session.js";

const labelled = <T extends { label: string }>(node: T, label: string): T => ({ ...node, label });

const longLabel = "Review the draft spec against the ticket and list every gap found";

const sample = (): Flow =>
  onMainFlow(
    [
      labelled(agent("p"), "Draft the spec"),
      labelled(agent("a"), longLabel),
      labelled(agent("s"), "Ship it"),
    ],
    [thenWire("p", "a"), thenWire("a", "s")],
  );

const twoReviewers = (): Flow =>
  onMainFlow(
    [
      labelled(agent("p"), "Draft the spec"),
      labelled(agent("a"), "Review the draft"),
      labelled(agent("b"), "Review the draft again"),
      labelled(agent("s"), "Ship it"),
    ],
    [thenWire("p", "a"), thenWire("a", "b"), thenWire("b", "s")],
  );

const home = "/fd-home";
const parts: ScopeParts = {
  build: "alpha-main",
  repo: "repo",
  workspace: `${home}/workspaces/b-alpha-0001`,
};
const otherParts: ScopeParts = {
  build: "beta",
  repo: "web-app",
  workspace: `${home}/workspaces/b-beta-0002`,
};

const deps: LayDownDeps = {
  home,
  workspace: {
    id: "b-alpha-0001",
    name: "alpha",
    repo: "/work/carousell-web",
    base: "main",
    branch: "flowdeck/alpha",
    branchCreated: true,
    runLogScript: "flowdeck-run-log",
    workspaceRunScript: "flowdeck-workspace-run",
  },
};

const filledDescription =
  "Checks the drafted spec line by line and hands back a list of the gaps it found to the next step.";

const frontmatterBlock = /^---\n([\s\S]*?)\n---\n/;

const withField = (content: string, key: string, value: string | undefined): string =>
  content.replace(frontmatterBlock, (_, fields: string) => {
    const kept = fields.split("\n").filter((line) => !line.startsWith(`${key}: `));
    const added = value === undefined ? [] : [`${key}: ${JSON.stringify(value)}`];
    const [name, ...rest] = kept;
    const lines = key === "name" ? [...added, ...kept] : [name ?? "", ...added, ...rest];
    return `---\n${lines.join("\n")}\n---\n`;
  });

const unfilledLine = /^@unfilled.*\n\n?/m;

const root = "sessions/main";
const inRoot = (path: string) => `${root}/${path}`;
const orchestrator = orchestratorPath(root);

const isPieceFile = (path: string) =>
  path !== orchestrator &&
  /^(workspace|sessions\/[^/]+)\/plugin\/(agents\/[^/]+\.md|skills\/[^/]+\/SKILL\.md|commands\/[^/]+\.md)$/.test(
    path,
  ) &&
  !path.endsWith("/skills/run/SKILL.md");

const describedOnly = (file: BuildFile): BuildFile => ({
  path: file.path,
  content: withField(
    file.content,
    "description",
    `${scopeLine(parts)} ${filledDescription}`,
  ).replace(unfilledLine, ""),
});

const filledOne = (file: BuildFile): BuildFile => {
  if (file.path.endsWith("CLAUDE.md")) {
    return { path: file.path, content: `${file.content}\n## Repo notes\n\nRun the tests first.\n` };
  }
  if (!isPieceFile(file.path)) return file;
  const described = describedOnly(file);
  return {
    path: file.path,
    content: `${described.content}\n## Worked example\n\nRead the spec, compare it with the ticket, write each gap down.\n`,
  };
};

const laid = async (source: Flow): Promise<BuildFile[]> => {
  const result = await layDown(source, deps);
  expect(result.ok).toBe(true);
  return result.ok ? result.files : [];
};

const manifestOf = (files: readonly BuildFile[]): Manifest =>
  JSON.parse(files.find((file) => file.path === "manifest.json")?.content ?? "{}") as Manifest;

const workspace = async (source: Flow = sample()): Promise<BuildCheckInputs> => {
  const laidDown = await laid(source);
  return {
    laidDown,
    readBack: laidDown.map(filledOne),
    manifest: manifestOf(laidDown),
    shared: [],
  };
};

const fileOf = (inputs: BuildCheckInputs, nodeId: string): string => {
  const file = oneSession(inputs.manifest).nodes.find((node) => node.id === nodeId)?.file;
  expect(file, nodeId).toBeDefined();
  return file ?? "";
};

const edited = (
  inputs: BuildCheckInputs,
  path: string,
  change: (content: string) => string,
): BuildCheckInputs => {
  expect(inputs.readBack.map((file) => file.path)).toContain(path);
  return {
    ...inputs,
    readBack: inputs.readBack.map((file) =>
      file.path === path ? { path, content: change(file.content) } : file,
    ),
  };
};

const without = (inputs: BuildCheckInputs, path: string): BuildCheckInputs => {
  expect(inputs.readBack.map((file) => file.path)).toContain(path);
  return { ...inputs, readBack: inputs.readBack.filter((file) => file.path !== path) };
};

const failedFiles = (failures: readonly BuildCheckFailure[]) =>
  [...new Set(failures.map((failure) => failure.file))].sort();

const expectFailsOn = (inputs: BuildCheckInputs, file: string) => {
  const failures = checkBuild(inputs);
  expect(failedFiles(failures)).toEqual([file]);
  for (const failure of failures) {
    expect(failure.rule).not.toBe("");
    expect(failure.detail).not.toBe("");
  }
};

const merged = async (): Promise<BuildCheckInputs & { kept: string }> => {
  const source = twoReviewers();
  const before = await laid(source);
  const original = manifestOf(before);
  const keptPiece = oneSession(original).nodes.find((node) => node.id === "a")?.piece ?? "";
  const keptFile = oneSession(original).nodes.find((node) => node.id === "a")?.file ?? "";
  const absorbed = oneSession(original).nodes.find((node) => node.id === "b")?.file ?? "";
  const nodes = oneSession(original).nodes.map((node) =>
    node.id === "b" ? { ...node, piece: keptPiece, file: keptFile } : node,
  );
  const files = Object.fromEntries(
    Object.entries(original.files).filter(([path]) => path !== absorbed),
  );
  const containers = (original.containers ?? []).map((container) =>
    container.slug === "main" ? { ...container, nodes } : container,
  );
  const session = containers.find((container) => container.slug === "main");
  const manifest: Manifest = { ...original, containers, files };
  const laidDown = before
    .filter((file) => file.path !== absorbed)
    .map((file) => {
      if (file.path === "manifest.json")
        return { path: file.path, content: canonicalJson(manifest) };
      if (file.path === orchestrator && session !== undefined)
        return orchestratorSkill(session, parts);
      return file;
    });
  return {
    laidDown,
    readBack: laidDown.map(filledOne),
    manifest,
    shared: [],
    kept: keptFile,
  };
};

describe("checkBuild", () => {
  it("passes a workspace whose pieces are filled and whose other files are untouched", async () => {
    expect(checkBuild(await workspace())).toEqual([]);
  });

  describe("AT-2: the structure is complete", () => {
    it("names an agent file that is missing", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(without(inputs, file), file);
    });

    it("counts a merged piece once, from the manifest's node-to-piece map", async () => {
      expect(checkBuild(await merged())).toEqual([]);
    });

    it("names a missing merged piece once", async () => {
      const { kept, ...inputs } = await merged();

      expect(checkBuild(without(inputs, kept))).toEqual([expect.objectContaining({ file: kept })]);
    });

    it("names an extra file under plugin/", async () => {
      const inputs = await workspace();
      const extra = { path: inRoot("plugin/skills/extra/SKILL.md"), content: "# Extra\n" };

      expectFailsOn({ ...inputs, readBack: [...inputs.readBack, extra] }, extra.path);
    });

    it("names a file that still has an @unfilled line", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(inputs, file, (content) =>
          content.replace(
            frontmatterBlock,
            (block) => `${block}@unfilled: the build agents replace this draft.\n\n`,
          ),
        ),
        file,
      );
    });

    it("names an agent whose description is its label once case and whitespace are folded", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");
      const shouted = `  ${longLabel.toUpperCase().replaceAll(" ", "   ")} `;

      expect(longLabel.length).toBeGreaterThanOrEqual(60);
      expectFailsOn(
        edited(inputs, file, (content) =>
          withField(content, "description", `${scopeLine(parts)} ${shouted}`),
        ),
        file,
      );
    });

    it("names an agent whose description is under the floor", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "p");

      expectFailsOn(
        edited(inputs, file, (content) =>
          withField(content, "description", `${scopeLine(parts)} Writes the spec down.`),
        ),
        file,
      );
    });
  });

  describe("AT-22: code-owned files are untouched", () => {
    it.each(
      ["plugin/hooks/hooks.json", "plugin/.claude-plugin/plugin.json", "settings.json"].map(inRoot),
    )("names %s when it differs by one byte", async (file) => {
      expectFailsOn(
        edited(await workspace(), file, (content) => `${content} `),
        file,
      );
    });

    it("names CLAUDE.md when the standard rules are missing", async () => {
      expectFailsOn(
        edited(await workspace(), inRoot("CLAUDE.md"), (content) =>
          content.replace(standardRules.text, ""),
        ),
        inRoot("CLAUDE.md"),
      );
    });

    it("names CLAUDE.md when one standard rule is altered", async () => {
      expectFailsOn(
        edited(await workspace(), inRoot("CLAUDE.md"), (content) =>
          content.replace("no force pushes", "no rebases"),
        ),
        inRoot("CLAUDE.md"),
      );
    });
  });

  describe("frontmatter and content", () => {
    it("names an agent whose frontmatter has no name", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "p");

      expectFailsOn(
        edited(inputs, file, (content) => withField(content, "name", undefined)),
        file,
      );
    });

    it("names an agent whose frontmatter has no description", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(inputs, file, (content) => withField(content, "description", undefined)),
        file,
      );
    });

    it("names an agent whose frontmatter name differs from its piece", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(inputs, file, (content) => withField(content, "name", "reviewer")),
        file,
      );
    });

    it("names an agent whose description opens with another build's scope line", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(inputs, file, (content) =>
          withField(content, "description", `${scopeLine(otherParts)} ${filledDescription}`),
        ),
        file,
      );
    });

    it.each(["Grep", "Read, Skill"])(
      "refuses an agent whose frontmatter has a tools line %j, naming its piece",
      async (tools) => {
        const inputs = await workspace();
        const file = fileOf(inputs, "a");
        const piece =
          oneSession(inputs.manifest).nodes.find((node) => node.id === "a")?.piece ?? "";

        const failures = checkBuild(
          edited(inputs, file, (content) => withField(content, "tools", tools)),
        );

        expect(piece).not.toBe("");
        expect(failures).toEqual([
          {
            file,
            rule: expect.any(String),
            detail: expect.stringContaining(piece),
            container: "main",
          },
        ]);
        expect(failures[0]?.detail).toMatch(/tools/);
      },
    );

    it("names an agent whose body has nothing beyond its draft", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");
      const draft = inputs.laidDown.find((laidFile) => laidFile.path === file);

      expectFailsOn(
        edited(inputs, file, () => (draft === undefined ? "" : describedOnly(draft).content)),
        file,
      );
    });
  });

  describe("references", () => {
    it("names a file that references a piece this build does not have", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(
          inputs,
          file,
          (content) => `${content}\nHand over to \`alpha-main:publish-notes\`.\n`,
        ),
        file,
      );
    });

    it("names a file that references a piece under another build's prefix", async () => {
      const inputs = await workspace();
      const file = fileOf(inputs, "a");
      const shipIt = oneSession(inputs.manifest).nodes.find((node) => node.id === "s")?.piece;

      expect(shipIt).toBe("ship-it");
      expectFailsOn(
        edited(inputs, file, (content) => `${content}\nThen call \`beta:${shipIt}\`.\n`),
        file,
      );
    });
  });

  describe("orchestrator", () => {
    const stepLine = /^\d+\. NODE /;

    it("names the orchestrator when its NODE markers are out of manifest order", async () => {
      expectFailsOn(
        edited(await workspace(), orchestrator, (content) => {
          const lines = content.split("\n");
          const first = lines.findIndex((line) => stepLine.test(line));
          const [one = "", two = ""] = lines.slice(first, first + 2);
          lines.splice(first, 2, two, one);
          return lines.join("\n");
        }),
        orchestrator,
      );
    });

    it("names the orchestrator as missing when the workspace has none", async () => {
      const failures = checkBuild(without(await workspace(), orchestrator));

      expect(failures).toContainEqual(
        expect.objectContaining({ file: orchestrator, rule: "missing" }),
      );
    });

    const stopping = (): Flow =>
      onMainFlow(
        [
          labelled(agent("p"), "Draft the spec"),
          gate("h", { settings: { stopWhen: "conditional", condition: "tests fail" } }),
          loop("l"),
          labelled(agent("la", { parent: "l" }), "Fix the tests"),
          labelled(agent("s"), "Ship it"),
        ],
        [thenWire("p", "h"), thenWire("h", "l"), thenWire("l", "la"), thenWire("l", "s")],
      );

    const unmarked = (nodeId: string) => (content: string) =>
      content.replace(`\`STOPPED NODE ${nodeId}\``, "a stop line");

    it("passes an orchestrator whose Conditional Gate and failing Loop keep their stop markers", async () => {
      expect(checkBuild(await workspace(stopping()))).toEqual([]);
    });

    it.each(["h", "l"])(
      "names the container when NODE %s's step line lost its stop marker",
      async (nodeId) => {
        const failures = checkBuild(
          edited(await workspace(stopping()), orchestrator, unmarked(nodeId)),
        );

        expect(failures).toEqual([
          expect.objectContaining({ file: orchestrator, rule: "stop-marker", container: "main" }),
        ]);
        expect(failures[0]?.detail).toContain(`NODE ${nodeId}`);
        expect(failures[0]?.detail).toContain("main");
      },
    );

    it.each([
      [
        "lost its refused line",
        (content: string) => content.replace(/^- `main refused: .*\n/m, ""),
      ],
      [
        "reworded its finished line",
        (content: string) => content.replace("- `main finished`", "- `main done`"),
      ],
      [
        "lost the record line before its finished line",
        (content: string) =>
          content.replace(
            / First record it with `[^`]*finished`, which prints the name to send it to\./,
            "",
          ),
      ],
      [
        "addresses the workspace session by a fixed name instead of the one its hub command prints",
        (content: string) =>
          content.replace(/the name `[^`]* hub [^`]*` prints/, "the name in $FD_WORKSPACE_TMUX"),
      ],
      [
        "lost its heading",
        (content: string) => content.replace("## Report to the workspace session\n", ""),
      ],
    ])("names the container when its report to the workspace session %s", async (_how, change) => {
      const failures = checkBuild(edited(await workspace(), orchestrator, change));

      expect(failures).toEqual([
        expect.objectContaining({ file: orchestrator, rule: "report", container: "main" }),
      ]);
      expect(failures[0]?.detail).toContain("main");
    });

    it.each(["done", "continue"])(
      "names the container and the Loop when NODE l's step line lost its %s round line",
      async (decision) => {
        const failures = checkBuild(
          edited(await workspace(stopping()), orchestrator, (content) =>
            content.replace(new RegExp(`\`[^\`]* round [^\`]* ${decision}\``), "a round line"),
          ),
        );

        expect(failures).toEqual([
          expect.objectContaining({ file: orchestrator, rule: "round", container: "main" }),
        ]);
        expect(failures[0]?.detail).toContain("NODE l");
        expect(failures[0]?.detail).toContain("main");
      },
    );

    const produceRows = {
      "true/false": { variable: "tests-passed", trueIf: "tests pass", falseIf: "a test fails" },
      enum: { variable: "kind", ifs: { bug: "it crashes", feature: "it asks for more" } },
      text: { variable: "summary", write: "one line on the fix" },
    };

    const producing = (row: object = produceRows["true/false"]): Flow => {
      const blueprint = onMainFlow(
        [
          labelled(agent("c", { settings: { produces: [row] } }), "Check the tests"),
          labelled(agent("s"), "Ship it"),
        ],
        [thenWire("c", "s")],
      );
      const variables = [
        { name: "tests-passed", type: "true/false", options: [], mode: "mandatory" },
        { name: "kind", type: "enum", options: ["bug", "feature"], mode: "mandatory" },
        { name: "summary", type: "text", options: [], mode: "mandatory" },
      ];
      return { ...blueprint, settings: { ...blueprint.settings, variables } } as Flow;
    };

    it("passes an orchestrator whose producing Agent keeps its stop line, asking none of an Agent that produces nothing", async () => {
      expect(checkBuild(await workspace(producing()))).toEqual([]);
    });

    it.each(Object.entries(produceRows))(
      "names the container when an Agent producing a %s variable lost its stop line",
      async (_type, row) => {
        const inputs = await workspace(producing(row));
        expect(checkBuild(inputs)).toEqual([]);

        const failures = checkBuild(edited(inputs, orchestrator, unmarked("c")));

        expect(failures).toEqual([
          expect.objectContaining({ file: orchestrator, rule: "stop-marker", container: "main" }),
        ]);
        expect(failures[0]?.detail).toContain("NODE c");
      },
    );

    it("names the orchestrator when a node's NODE marker is missing", async () => {
      expectFailsOn(
        edited(await workspace(), orchestrator, (content) =>
          content
            .split("\n")
            .filter((line) => !/^\d+\. NODE s /.test(line))
            .join("\n")
            .replaceAll(" Then go on to NODE s.", ""),
        ),
        orchestrator,
      );
    });
  });

  describe("shared pieces", () => {
    const sharedFlow = (): Flow => ({
      ...onMainFlow(
        [
          labelled(agent("p"), "Draft the spec"),
          labelled(agent("a"), "Review the draft"),
          labelled(agent("b"), "Review the draft again"),
          labelled(agent("s"), "Ship it"),
        ],
        [thenWire("p", "a"), thenWire("a", "b"), thenWire("b", "s")],
      ),
    });

    const conventions: BuildReport["shared"][number] = {
      name: "repo-conventions",
      kind: "skill",
      usedBy: ["a", "b"],
    };

    const sharing = async (
      entry: BuildReport["shared"][number] = conventions,
    ): Promise<BuildCheckInputs & { path: string }> => {
      const source = sharedFlow();
      const before = await laid(source);
      const applied = applyShared(before, manifestOf(before), [entry]);
      expect(applied.accepted).toEqual([entry]);
      const users = new Set(
        entry.usedBy.flatMap(
          (id) => oneSession(applied.manifest).nodes.find((node) => node.id === id)?.file ?? [],
        ),
      );
      const readBack = applied.files.map(filledOne).map((file) =>
        users.has(file.path)
          ? {
              ...file,
              content: `${file.content}\nRun \`alpha-main:${entry.name}\` with the Skill tool.\n`,
            }
          : file,
      );
      return {
        laidDown: applied.files,
        readBack,
        manifest: applied.manifest,
        shared: applied.accepted,
        path: sharedPath(entry, root),
      };
    };

    it("passes a shared file it declares and that was laid down, without calling it extra", async () => {
      const { path, ...inputs } = await sharing();

      expect(inputs.readBack.map((file) => file.path)).toContain(path);
      expect(checkBuild(inputs)).toEqual([]);
    });

    it("passes a shared command the same way", async () => {
      const { path, ...inputs } = await sharing({ ...conventions, kind: "command" });

      expect(path).toBe(inRoot("plugin/commands/repo-conventions.md"));
      expect(checkBuild(inputs)).toEqual([]);
    });

    it("still names a plugin/ file that nothing declares as extra", async () => {
      const inputs = await sharing();
      const stray = { path: inRoot("plugin/skills/stray/SKILL.md"), content: "# Stray\n" };

      expectFailsOn({ ...inputs, readBack: [...inputs.readBack, stray] }, stray.path);
    });

    it("names a shared file that is missing", async () => {
      const { path, ...inputs } = await sharing();

      expectFailsOn(without(inputs, path), path);
    });

    it("names a shared file that is empty", async () => {
      const { path, ...inputs } = await sharing();

      expectFailsOn(
        edited(inputs, path, () => ""),
        path,
      );
    });

    it("names a shared file whose frontmatter has no description", async () => {
      const { path, ...inputs } = await sharing();

      expectFailsOn(
        edited(inputs, path, (content) => withField(content, "description", undefined)),
        path,
      );
    });

    it("names a shared file that still holds the draft marker line", async () => {
      const { path, ...inputs } = await sharing();
      const draft = inputs.laidDown.find((file) => file.path === path)?.content ?? "";

      expectFailsOn(
        edited(inputs, path, () => draft),
        path,
      );
    });

    it("names a shared file whose body has nothing beyond its draft", async () => {
      const { path, ...inputs } = await sharing();
      const draft = inputs.laidDown.find((file) => file.path === path);

      expectFailsOn(
        edited(inputs, path, () => (draft === undefined ? "" : describedOnly(draft).content)),
        path,
      );
    });

    it("names an agent in usedBy whose file never runs the shared piece", async () => {
      const inputs = await sharing();
      const file = fileOf(inputs, "b");

      expectFailsOn(
        edited(inputs, file, (content) => content.replace("`alpha-main:repo-conventions`", "it")),
        file,
      );
    });

    it("still names a reference to a piece the build does not have", async () => {
      const inputs = await sharing();
      const file = fileOf(inputs, "a");

      expectFailsOn(
        edited(inputs, file, (content) => `${content}\nThen run \`alpha-main:repo-rules\`.\n`),
        file,
      );
    });
  });
});

describe("checkBuild per container", () => {
  const fillContainerFile = (file: BuildFile): BuildFile => {
    if (file.path.endsWith("CLAUDE.md")) {
      return {
        path: file.path,
        content: `${file.content}\n## Repo notes\n\nRun the tests first.\n`,
      };
    }
    if (!/(^|\/)plugin\/agents\/[^/]+\.md$/.test(file.path)) return file;
    const scope = scopeOf(descriptionOf(file.content));
    const described = withField(
      file.content,
      "description",
      `${scope === undefined ? "" : scopeLine(scope)} ${filledDescription}`,
    ).replace(unfilledLine, "");
    return {
      path: file.path,
      content: `${described}\n## Worked example\n\nRead the spec, compare it with the ticket, write each gap down.\n`,
    };
  };

  const twoSessions = async (): Promise<BuildCheckInputs> => {
    const source = twoSessionWorkflow();
    const laidDown = await laid(source);
    return {
      laidDown,
      readBack: laidDown.map(fillContainerFile),
      manifest: manifestOf(laidDown),
      shared: [],
    };
  };

  const expectOnlyIn = (failures: readonly BuildCheckFailure[], container: string) => {
    expect(failures).not.toEqual([]);
    for (const line of failures.map(failureLine))
      expect(line).toMatch(new RegExp(`^\\[${container}\\] `));
  };

  it("fails a build whose ios orchestrator was removed, naming ios, and android has no failure", async () => {
    const path = "sessions/ios/plugin/skills/run/SKILL.md";

    const failures = checkBuild(without(await twoSessions(), path));

    expect(failures).toContainEqual(expect.objectContaining({ file: path, container: "ios" }));
    expectOnlyIn(failures, "ios");
  });

  it("asks no round line of a workspace container's Loop", async () => {
    const laidDown = await laid(
      onWorkspaceMainFlow(
        [
          loop("l"),
          labelled(agent("la", { parent: "l" }), "Fix the tests"),
          labelled(agent("s"), "Ship it"),
        ],
        [thenWire("l", "la"), thenWire("l", "s")],
      ),
    );

    expect(
      checkBuild({
        laidDown,
        readBack: laidDown.map(fillContainerFile),
        manifest: manifestOf(laidDown),
        shared: [],
      }),
    ).toEqual([]);
  });

  it("accepts a reference to a piece under its own container's prefix", async () => {
    const inputs = edited(
      await twoSessions(),
      "sessions/ios/plugin/agents/plan.md",
      (content) => `${content}\nWhen unsure, run alpha-ios:plan again.\n`,
    );

    expect(checkBuild(inputs)).toEqual([]);
  });

  it("fails a reference to another container's piece, naming the container it is in", async () => {
    const path = "sessions/ios/plugin/agents/plan.md";
    const inputs = edited(
      await twoSessions(),
      path,
      (content) => `${content}\nWhen unsure, run alpha-android:plan.\n`,
    );

    const failures = checkBuild(inputs);

    expect(failures).toContainEqual(
      expect.objectContaining({ file: path, rule: "reference", container: "ios" }),
    );
    expectOnlyIn(failures, "ios");
  });

  it("checks the standard rules in each container's CLAUDE.md", async () => {
    const path = "sessions/android/CLAUDE.md";
    const inputs = edited(await twoSessions(), path, (content) =>
      content.replace(standardRules.text, ""),
    );

    const failures = checkBuild(inputs);

    expect(failures).toContainEqual(
      expect.objectContaining({ file: path, rule: "standard-rules", container: "android" }),
    );
    expectOnlyIn(failures, "android");
  });

  it("keeps each container's settings code-owned", async () => {
    const path = "sessions/ios/settings.json";
    const inputs = edited(await twoSessions(), path, (content) => `${content} `);

    const failures = checkBuild(inputs);

    expect(failures).toContainEqual(
      expect.objectContaining({ file: path, rule: "code-owned", container: "ios" }),
    );
    expectOnlyIn(failures, "ios");
  });

  describe("the workspace CLAUDE.md's session list", () => {
    const path = "workspace/CLAUDE.md";
    const buildDir = `${home}/workspaces/${deps.workspace.id}`;

    const commandOf = (slug: string) => containerStartLine(buildDir, slug);
    const variablesOf = (slug: string) =>
      `- Variables: FD_SESSION_${slug.toUpperCase()}_TMUX holds its tmux name`;

    const listed = async () => {
      const inputs = await twoSessions();
      const lines = (inputs.readBack.find((file) => file.path === path)?.content ?? "").split("\n");
      for (const slug of ["android", "ios"]) {
        expect(lines).toContain(commandOf(slug));
        expect(lines).toContain(variablesOf(slug));
      }
      return inputs;
    };

    const expectOnlyAndroid = (lines: readonly string[]) => {
      expect(lines).not.toEqual([]);
      expect(lines.every((line) => line.includes("android"))).toBe(true);
      expect(lines.some((line) => line.includes("ios"))).toBe(false);
    };

    const failuresOn = (failures: readonly BuildCheckFailure[]) =>
      failures.filter((failure) => failure.file === path).map(failureLine);

    it("passes the session list as emitted, with notes added below it", async () => {
      expect(checkBuild(await listed())).toEqual([]);
    });

    it("fails a workspace CLAUDE.md whose session list was removed, naming each session container", async () => {
      const inputs = await listed();
      const removed = edited(inputs, path, (content) =>
        content
          .split("\n")
          .filter((line) => !line.includes("/sessions/") && !line.includes("FD_SESSION_"))
          .join("\n"),
      );

      const lines = failuresOn(checkBuild(removed));

      expect(lines.some((line) => line.includes("android"))).toBe(true);
      expect(lines.some((line) => line.includes("ios"))).toBe(true);
    });

    it("fails a workspace CLAUDE.md whose android start command was altered, naming android and not ios", async () => {
      const inputs = await listed();
      const command = commandOf("android");
      const altered = edited(inputs, path, (content) =>
        content.replace(command, command.replace(" start ", " open ")),
      );

      expectOnlyAndroid(failuresOn(checkBuild(altered)));
    });

    it("fails a workspace CLAUDE.md whose android Variables line was altered, naming android and not ios", async () => {
      const inputs = await listed();
      const altered = edited(inputs, path, (content) =>
        content.replace(variablesOf("android"), `${variablesOf("android")} and its id`),
      );

      expectOnlyAndroid(failuresOn(checkBuild(altered)));
    });
  });

  describe("connected sessions", () => {
    const connected = async (): Promise<BuildCheckInputs> => {
      const source: Flow = {
        ...twoSessionWorkflow(),
        connections: [{ id: "c1", between: ["session-1", "session-2"] }],
      };
      const laidDown = await laid(source);
      return {
        laidDown,
        readBack: laidDown.map(fillContainerFile),
        manifest: manifestOf(laidDown),
        shared: [],
      };
    };
    const block = /\n## Connected sessions\n\n(- .*\n)+/;
    const androidPath = "sessions/android/CLAUDE.md";
    const workspacePath = "workspace/CLAUDE.md";
    const rulesOf = (failures: readonly BuildCheckFailure[]) =>
      failures.map((failure) => [failure.file, failure.rule, failure.container]);

    it("passes peer sections and the pair list as emitted, with notes added below", async () => {
      const inputs = await connected();
      for (const path of [androidPath, "sessions/ios/CLAUDE.md", workspacePath]) {
        const text = inputs.laidDown.find((file) => file.path === path)?.content;
        expect(text, path).toMatch(block);
      }

      expect(checkBuild(inputs)).toEqual([]);
    });

    it("finds no peer or pair failure in a read-back identical to the laid-down files", async () => {
      const inputs = await connected();

      const rules = checkBuild({ ...inputs, readBack: inputs.laidDown }).map(
        (failure) => failure.rule,
      );

      expect(rules).not.toEqual([]);
      expect(rules).not.toContain("session-peers");
      expect(rules).not.toContain("connected-pairs");
      expect(rules).not.toContain("session-states");
      expect(rules).not.toContain("reply-fallback");
      expect(rules).not.toContain("named-send");
    });

    it.each([
      ["removes", (content: string) => content.replace(block, "\n")],
      [
        "alters",
        (content: string) =>
          content.replace("- ios (ios): FD_SESSION_IOS_TMUX", "- ios (ios): FD_SESSION_IOS_ID"),
      ],
    ])(
      "fails a build agent that %s android's peer section, naming android only",
      async (_label, change) => {
        const inputs = edited(await connected(), androidPath, change);

        expect(rulesOf(checkBuild(inputs))).toEqual([[androidPath, "session-peers", "android"]]);
      },
    );

    it.each([
      ["removes", (content: string) => content.replace(block, "\n")],
      [
        "alters",
        (content: string) =>
          content.replace("- android (android) and ios (ios)", "- android and ios"),
      ],
    ])("fails a build agent that %s the workspace pair list", async (_label, change) => {
      const inputs = edited(await connected(), workspacePath, change);

      expect(rulesOf(checkBuild(inputs))).toEqual([
        [workspacePath, "connected-pairs", "workspace"],
      ]);
    });

    it("checks a build without connections as before", async () => {
      const inputs = await twoSessions();
      for (const file of inputs.laidDown) expect(file.content).not.toMatch(block);

      expect(checkBuild(inputs)).toEqual([]);
    });
  });

  describe("session states and the reply fallback", () => {
    const workspacePath = "workspace/CLAUDE.md";
    const androidPath = "sessions/android/CLAUDE.md";
    const stateLine =
      "- A session that sent you a question and ended its turn reads `running`; your reply wakes it.";
    const replyLine =
      "- If you cannot go on without the reply, write the open question into your output and end your turn; the workspace's reply wakes you. Never wait inside a turn.";
    const rulesOf = (failures: readonly BuildCheckFailure[]) =>
      failures.map((failure) => [failure.file, failure.rule, failure.container]);

    it("passes the session states section and the reply line as emitted", async () => {
      const inputs = await twoSessions();
      expect(inputs.laidDown.find((file) => file.path === workspacePath)?.content).toContain(
        stateLine,
      );
      expect(inputs.laidDown.find((file) => file.path === androidPath)?.content).toContain(
        replyLine,
      );

      expect(checkBuild(inputs)).toEqual([]);
    });

    it.each([
      ["edits a line of", (content: string) => content.replace(stateLine, "- Ask each session.")],
      [
        "removes the heading of",
        (content: string) => content.replace("## Session states\n", "## States\n"),
      ],
    ])("fails a build agent that %s the session states section", async (_label, change) => {
      const inputs = edited(await twoSessions(), workspacePath, change);

      expect(rulesOf(checkBuild(inputs))).toEqual([[workspacePath, "session-states", "workspace"]]);
    });

    it.each([
      [
        "edits",
        (content: string) =>
          content.replace(replyLine, replyLine.replace(" Never wait inside a turn.", "")),
      ],
      ["removes", (content: string) => content.replace(`${replyLine}\n`, "")],
    ])(
      "fails a build agent that %s android's reply line, naming android only",
      async (_label, change) => {
        const inputs = edited(await twoSessions(), androidPath, change);

        expect(rulesOf(checkBuild(inputs))).toEqual([[androidPath, "reply-fallback", "android"]]);
      },
    );
  });

  describe("the Workspace map", () => {
    const workspacePath = "workspace/CLAUDE.md";
    const sharedHeading = "# For every session in this workspace";
    const hubHeading = "# For the hub only";
    const mapHeadings = [
      "## Workspace files",
      "## Changing run state",
      "## Run variables",
      "## Before acting",
      "## Repos",
      "## The hub",
    ];
    const agentSections = [
      "## What this flow does",
      "",
      "- Fixes the login crash on both apps.",
      "",
      "## Flow rules",
      "",
      "- Android lands first.",
      "",
      "## Target repo",
      "",
      "- Run the unit tests before each commit.",
      "",
      "",
    ].join("\n");

    const mapped = async () => {
      const inputs = await twoSessions();
      const lines = (
        inputs.laidDown.find((file) => file.path === workspacePath)?.content ?? ""
      ).split("\n");
      for (const heading of [sharedHeading, hubHeading, ...mapHeadings]) {
        expect(lines, heading).toContain(heading);
      }
      return inputs;
    };
    const expectWorkspaceFailure = (failures: readonly BuildCheckFailure[]) => {
      expect(failures).not.toEqual([]);
      for (const failure of failures) {
        expect(failure.file).toBe(workspacePath);
        expect(failure.container).toBe("workspace");
      }
    };
    const firstLineUnder = (content: string, heading: string) => {
      const lines = content.split("\n");
      return lines.slice(lines.indexOf(heading)).find((line) => line.startsWith("- ")) ?? "";
    };

    it("passes the map as emitted, with the build agents' sections added in the hub-only part", async () => {
      const inputs = edited(await mapped(), workspacePath, (content) =>
        content.replace(standardRules.text, `${agentSections}${standardRules.text}`),
      );

      expect(checkBuild(inputs)).toEqual([]);
    });

    it.each([sharedHeading, hubHeading])(
      "fails a build agent that removes the part heading %s",
      async (heading) => {
        const inputs = edited(await mapped(), workspacePath, (content) =>
          content.replace(`${heading}\n`, ""),
        );

        expectWorkspaceFailure(checkBuild(inputs));
      },
    );

    it("fails a build agent that moves the hub-only part above the shared part", async () => {
      const inputs = edited(
        await mapped(),
        workspacePath,
        (content) => `${hubHeading}\n\n${content.replace(`\n${hubHeading}\n`, "\n")}`,
      );

      expectWorkspaceFailure(checkBuild(inputs));
    });

    it("fails a build agent that moves the shared part heading below the hub-only part", async () => {
      const inputs = edited(await mapped(), workspacePath, (content) =>
        content
          .replace(`${sharedHeading}\n`, "")
          .replace(standardRules.text, `${sharedHeading}\n\n${standardRules.text}`),
      );

      expectWorkspaceFailure(checkBuild(inputs));
    });

    it.each(mapHeadings)("fails a build agent that removes the map heading %s", async (heading) => {
      const inputs = edited(await mapped(), workspacePath, (content) =>
        content.replace(`${heading}\n`, ""),
      );

      expectWorkspaceFailure(checkBuild(inputs));
    });

    it.each(mapHeadings)(
      "fails a build agent that alters a line of the map under %s",
      async (heading) => {
        const inputs = edited(await mapped(), workspacePath, (content) => {
          const line = firstLineUnder(content, heading);
          expect(line, heading).not.toBe("");
          return content.replace(line, `${line} Ask the user first.`);
        });

        expectWorkspaceFailure(checkBuild(inputs));
      },
    );
  });

  describe("the send rule", () => {
    const failedSend =
      "If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.";
    const workspaceSendLine = `- Send each message only to the name in the variable given for its session. ${failedSend}`;
    const sessionSendLine = `- Send each message only to the name these rules give for its session: for the workspace session, the name the workspace script's hub or report command prints; for a connected session, the name in its variable. ${failedSend}`;
    const sendLineOf = (path: string) =>
      path.startsWith("workspace/") ? workspaceSendLine : sessionSendLine;
    const rulesOf = (failures: readonly BuildCheckFailure[]) =>
      failures.map((failure) => [failure.file, failure.rule, failure.container]);
    const changes = (line: string): [string, (content: string) => string][] => [
      [
        "edits",
        (content) => content.replace(line, line.replace(", even one ListAgents shows", "")),
      ],
      ["removes", (content) => content.replace(`${line}\n`, "")],
    ];

    it("passes the send rule as emitted in every container", async () => {
      const inputs = await twoSessions();
      for (const path of [
        "workspace/CLAUDE.md",
        "sessions/android/CLAUDE.md",
        "sessions/ios/CLAUDE.md",
      ])
        expect(
          inputs.laidDown.find((file) => file.path === path)?.content.split("\n"),
          path,
        ).toContain(sendLineOf(path));

      expect(checkBuild(inputs)).toEqual([]);
    });

    it.each([
      ["sessions/android/CLAUDE.md", "android"],
      ["workspace/CLAUDE.md", "workspace"],
    ])(
      "fails a build agent that edits or removes the send rule of %s, naming %s only",
      async (path, container) => {
        for (const [label, change] of changes(sendLineOf(path))) {
          const inputs = edited(await twoSessions(), path, change);

          expect(rulesOf(checkBuild(inputs)), label).toEqual([[path, "named-send", container]]);
        }
      },
    );

    it("fails a session whose send rule is swapped for the workspace's, naming that session only", async () => {
      const path = "sessions/android/CLAUDE.md";
      const inputs = edited(await twoSessions(), path, (content) =>
        content.replace(sessionSendLine, workspaceSendLine),
      );

      expect(rulesOf(checkBuild(inputs))).toEqual([[path, "named-send", "android"]]);
    });
  });

  it("names a file added to a container's plugin as extra", async () => {
    const path = "sessions/android/plugin/agents/stray.md";
    const inputs = await twoSessions();

    const failures = checkBuild({
      ...inputs,
      readBack: [...inputs.readBack, { path, content: "---\nname: stray\n---\nStray.\n" }],
    });

    expect(failures).toContainEqual(
      expect.objectContaining({ file: path, rule: "extra", container: "android" }),
    );
    expectOnlyIn(failures, "android");
  });
});
