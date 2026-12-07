import { describe, expect, it } from "vitest";
import { layDown, type LayDownDeps } from "../../../src/core/compiler/build.js";
import { canonicalJson } from "../../../src/core/compiler/canonical-json.js";
import { flowData, flowDataSchema } from "../../../src/core/compiler/flow-data.js";
import type { BuildFile, Manifest } from "../../../src/core/compiler/lower.js";
import { orchestratorPath } from "../../../src/core/compiler/orchestrator.js";
import { pieceNames } from "../../../src/core/compiler/pieces.js";
import { scopeLine } from "../../../src/core/compiler/scope-line.js";
import type { Flow } from "../../../src/core/flow/schema.js";
import { frontmatter } from "../../fixtures/frontmatter.js";
import {
  agent,
  onMainFlow,
  sessionsWorkflow,
  thenWire,
  withSession,
} from "../../fixtures/flow-builders.js";

const labelled = <T extends { label: string }>(node: T, label: string): T => ({ ...node, label });

const sample = (): Flow =>
  onMainFlow(
    [
      labelled(agent("p"), "Draft the spec"),
      labelled(agent("a"), "Review the draft"),
      labelled(agent("s"), "Ship it"),
    ],
    [thenWire("p", "a"), thenWire("a", "s")],
  );

type Named = { id: string; name: string; repo: string; folder: string };

const alpha: Named = {
  id: "b-alpha-0001",
  name: "alpha",
  repo: "/work/carousell-web",
  folder: "carousell-web",
};
const beta: Named = {
  id: "b-beta-0002",
  name: "beta",
  repo: "/code/web-app",
  folder: "web-app",
};

const home = "/fd-home";
const workspaceDir = (named: Named) => `${home}/workspaces/${named.id}`;

const depsOf = (named: Named): LayDownDeps => ({
  home,
  workspace: {
    id: named.id,
    name: named.name,
    repo: named.repo,
    base: "main",
    branch: `flowdeck/${named.name}`,
    branchCreated: true,
    runLogScript: "flowdeck-run-log",
    workspaceRunScript: "flowdeck-workspace-run",
  },
});

const root = "sessions/main";
const prefixOf = (named: Named, path: string) =>
  path.startsWith(".claude/skills/flowdeck/")
    ? "flowdeck"
    : path.startsWith("workspace/")
      ? `${named.name}-workspace`
      : `${named.name}-main`;

const laidDown = async (named: Named): Promise<BuildFile[]> => {
  const result = await layDown(withSession(sample(), { repo: named.repo }), depsOf(named));
  expect(result.ok).toBe(true);
  const files = result.ok ? result.files : [];
  expect(files.map((file) => file.path)).toContain(orchestratorPath(root));
  return files;
};

const isPieceFile = (path: string) =>
  /^sessions\/main\/plugin\/agents\/[^/]+\.md$/.test(path) ||
  /^sessions\/main\/plugin\/skills\/[^/]+\/SKILL\.md$/.test(path);

const pieceFiles = (files: readonly BuildFile[]) => files.filter((file) => isPieceFile(file.path));

const normalised = (files: readonly BuildFile[], named: Named) => {
  const tokens: [string, string][] = [
    [workspaceDir(named), "<workspace>"],
    [named.repo, "<repo>"],
    [named.folder, "<repo-folder>"],
    [named.id, "<build-id>"],
    [named.name, "<build>"],
  ];
  const withoutHashes = (file: BuildFile) => {
    if (file.path !== "manifest.json") return file.content;
    const manifest = JSON.parse(file.content) as Record<string, unknown>;
    delete manifest.files;
    return canonicalJson(manifest);
  };
  return Object.fromEntries(
    files.map((file) => [
      file.path,
      tokens.reduce((text, [from, to]) => text.replaceAll(from, to), withoutHashes(file)),
    ]),
  );
};

const references = (content: string) =>
  [...content.matchAll(/(?:`|\/)([a-z0-9][a-z0-9-]*):([a-z0-9][a-z0-9-]*)/g)].map(
    ([, prefix = "", piece = ""]) => ({ prefix, piece }),
  );

describe("layDown", () => {
  describe("AT-1: the structure is fixed", () => {
    it("lays down byte-identical files for the same flow and inputs", async () => {
      expect(await laidDown(alpha)).toStrictEqual(await laidDown(alpha));
    });

    it("gives two builds of one blueprint the same relative paths and the same frontmatter names", async () => {
      const first = await laidDown(alpha);
      const second = await laidDown(beta);
      const names = (files: readonly BuildFile[]) =>
        pieceFiles(files).map((file) => frontmatter(file.content).name);

      expect(second.map((file) => file.path)).toEqual(first.map((file) => file.path));
      expect(names(second)).toEqual(names(first));
      expect(names(first)).toEqual(
        expect.arrayContaining(["draft-the-spec", "review-the-draft", "ship-it", "run"]),
      );
    });

    it("gives two builds of one blueprint equal contents once the build name, id, repo and workspace are normalised", async () => {
      const first = await laidDown(alpha);
      const second = await laidDown(beta);

      expect(normalised(second, beta)).toStrictEqual(normalised(first, alpha));
    });
  });

  describe("AT-18: every piece is scoped to its own build", () => {
    it.each([alpha, beta])(
      "opens every agent and skill description, the orchestrator's included, with the scope line of $name",
      async (named) => {
        const files = pieceFiles(await laidDown(named));
        const line = scopeLine({
          build: `${named.name}-main`,
          repo: named.folder,
          workspace: workspaceDir(named),
        });

        expect(files.map((file) => file.path).sort()).toEqual([
          "sessions/main/plugin/agents/draft-the-spec.md",
          "sessions/main/plugin/agents/review-the-draft.md",
          "sessions/main/plugin/agents/ship-it.md",
          "sessions/main/plugin/skills/run/SKILL.md",
        ]);
        for (const file of files) {
          const description = String(frontmatter(file.content).description);
          expect(description.slice(0, line.length), file.path).toBe(line);
        }
      },
    );
  });

  describe("AT-17: every reference stays inside the build", () => {
    it.each([alpha, beta])(
      "writes every <name>:<piece> reference with the prefix of $name's container that holds it, but for the workspace's command that runs the session's orchestrator",
      async (named) => {
        const found = (await laidDown(named)).flatMap((file) =>
          references(file.content).map((reference) => ({ ...reference, path: file.path })),
        );

        expect(found).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ prefix: `${named.name}-main`, piece: "review-the-draft" }),
          ]),
        );
        const startsTheSession = ({ prefix, piece, path }: (typeof found)[number]) =>
          path === "workspace/CLAUDE.md" && prefix === `${named.name}-main` && piece === "run";

        expect(
          found.filter(
            (reference) =>
              reference.prefix !== prefixOf(named, reference.path) && !startsTheSession(reference),
          ),
        ).toEqual([]);
      },
    );

    it("uses a bare piece name only as a frontmatter name or a path segment", async () => {
      const pieces = [...pieceNames(sample()).values()];
      const files = (await laidDown(alpha)).filter((file) => file.path !== "manifest.json");

      expect(pieces).toEqual(["draft-the-spec", "review-the-draft", "ship-it"]);
      for (const file of files) {
        for (const piece of pieces) {
          const left = file.content
            .replaceAll(`alpha-main:${piece}`, "")
            .replaceAll(`name: ${JSON.stringify(piece)}\n`, "")
            .replaceAll(`skills/${piece}/`, "")
            .replaceAll(`agents/${piece}.md`, "");
          expect(left, `${piece} in ${file.path}`).not.toContain(piece);
        }
      }
    });
  });

  describe("the flow as data", () => {
    it("writes flow.json at the workspace root, the flow data of the flow and its manifest", async () => {
      const source = withSession(sample(), { repo: alpha.repo });
      const files = await laidDown(alpha);
      const manifest = JSON.parse(
        files.find((file) => file.path === "manifest.json")?.content ?? "{}",
      ) as Manifest;
      const written = files.find((file) => file.path === "flow.json");

      expect(written?.content).toBe(canonicalJson(flowData(source, manifest)));
      expect(() => flowDataSchema.parse(JSON.parse(written?.content ?? ""))).not.toThrow();
    });
  });

  describe("the base each container's cut used", () => {
    const oneRepo = () =>
      sessionsWorkflow([
        { name: "android", repo: "/repos/app", branch: "main" },
        { name: "ios", repo: "/repos/app", branch: "main" },
      ]);

    const cutFromDevelop = () =>
      layDown(oneRepo(), {
        home,
        workspace: {
          id: alpha.id,
          name: alpha.name,
          repo: null,
          base: null,
          branch: null,
          branchCreated: null,
          branches: {
            android: { branch: "flowdeck/alpha-android", branchCreated: true, base: "develop" },
            ios: { branch: "flowdeck/alpha-ios", branchCreated: true, base: "develop" },
          },
          runLogScript: "flowdeck-run-log",
          workspaceRunScript: "flowdeck-workspace-run",
        },
      });

    it("records the base the cut used, not the blueprint's branch, in manifest.json", async () => {
      const result = await cutFromDevelop();
      const files = result.ok ? result.files : [];
      const manifest = JSON.parse(
        files.find((file) => file.path === "manifest.json")?.content ?? "{}",
      ) as { containers?: { slug: string; base?: string }[] };

      expect(manifest.containers?.map(({ slug, base }) => ({ slug, base }))).toEqual([
        { slug: "workspace", base: undefined },
        { slug: "android", base: "develop" },
        { slug: "ios", base: "develop" },
      ]);
    });

    it.each(["android", "ios"])(
      "names the base the cut used, not the blueprint's branch, in %s's branch line",
      async (slug) => {
        const result = await cutFromDevelop();
        const files = result.ok ? result.files : [];
        const claudeMd = files.find((file) => file.path === `sessions/${slug}/CLAUDE.md`);

        expect(result.ok ? [] : result.errors).toEqual([]);
        expect(claudeMd?.content.split("\n")).toContain(
          `- Branch: flowdeck/alpha-${slug} (new from develop)`,
        );
      },
    );
  });

  describe("connectors", () => {
    it("lays down a flow whose stored session still names a connector, resolving nothing", async () => {
      const stale = {
        ...sample(),
        session: { connectors: ["jira"] },
      } as Flow;

      const result = await layDown(stale, depsOf(alpha));

      expect(result.ok ? [] : result.errors).toEqual([]);
      expect(result.ok).toBe(true);
    });

    it("writes no tools line into any piece, even from an Agent stored with a tools list", async () => {
      const stored = onMainFlow(
        [labelled(agent("a", { settings: { tools: ["Grep"] } }), "Review the draft")],
        [],
      );
      const result = await layDown(stored, depsOf(alpha));
      const files = pieceFiles(result.ok ? result.files : []);

      expect(files).not.toEqual([]);
      for (const file of files) {
        expect(file.content, file.path).not.toMatch(/^tools:/m);
      }
    });
  });
});
