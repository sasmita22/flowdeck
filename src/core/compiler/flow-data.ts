import { z } from "zod";
import { canvasStart } from "../flow/main-flow.js";
import type { Flow } from "../flow/schema.js";
import { typedValue, VariableType, type Variable } from "../flow/variables.js";
import { producedRows } from "../nodes/agent/execute.js";
import { producersOf } from "../nodes/branch/execute.js";
import { branchExits, elsePort } from "../nodes/branch/ports.js";
import type { BranchSettings } from "../nodes/branch/settings.js";
import { flowOut } from "../flow/structure.js";
import type { Manifest, ManifestContainer, ManifestNode } from "./lower.js";
import { outOf } from "./orchestrator.js";
import { containerSlugs } from "./pieces.js";

export const flowDataPath = "flow.json";

const stop = "stop";

export const stepRetries = 2;

export const flowDataSchema = z.object({
  start: z.array(z.string()),
  containers: z.array(
    z.object({
      slug: z.string(),
      kind: z.enum(["workspace", "session"]),
      worktree: z.string().nullable(),
      next: z.array(z.string()),
      prefix: z.string().optional(),
      model: z.string().optional(),
    }),
  ),
  steps: z.array(
    z.object({
      node: z.string(),
      type: z.string(),
      label: z.string(),
      container: z.string(),
      parent: z.string().nullable(),
      next: z.array(z.string()),
      branch: z
        .object({
          variable: z.string(),
          producers: z.array(z.string()),
          paths: z.record(z.string(), z.array(z.string())),
          else: z.array(z.string()).optional(),
        })
        .optional(),
      produces: z.array(z.object({ variable: z.string() })).optional(),
    }),
  ),
  loops: z.array(z.object({ node: z.string(), cap: z.number() })),
  retries: z.number(),
  variables: z
    .array(
      z.object({
        name: z.string(),
        type: VariableType,
        options: z.array(z.string()),
        mode: z.enum(["mandatory", "optional"]),
        default: z.union([z.string(), z.boolean()]).optional(),
      }),
    )
    .optional(),
});

export type FlowData = z.infer<typeof flowDataSchema>;

function branchOf(
  node: ManifestNode,
  container: ManifestContainer,
  variables: readonly Variable[],
) {
  if (node.type !== "branch") return {};
  const settings = node.settings as BranchSettings;
  const exits = branchExits(settings, variables);
  const pathOf = (port: string) => outOf(container.wires, node.id, port);
  return {
    branch: {
      variable: settings.variable,
      producers: [...producersOf(container.nodes, settings.variable)],
      paths: Object.fromEntries(
        exits.filter((port) => port !== elsePort).map((port) => [port, pathOf(port)]),
      ),
      ...(exits.includes(elsePort) ? { else: pathOf(elsePort) } : {}),
    },
  };
}

function producesOf(node: ManifestNode) {
  if (node.type !== "agent") return {};
  const rows = producedRows(node.settings);
  return rows.length === 0 ? {} : { produces: rows.map(({ variable }) => ({ variable })) };
}

const writtenVariable = (variable: Variable) => {
  const { default: raw, ...declared } = variable;
  return raw === undefined ? declared : { ...declared, default: typedValue(variable, raw) };
};

export function flowData(flow: Flow, manifest: Pick<Manifest, "containers">): FlowData {
  const slugs = containerSlugs(flow);
  const idOf = new Map([...slugs].map(([id, slug]) => [slug, id]));
  const outputs = new Set(
    flow.nodes.filter((node) => node.type === "output").map((node) => node.id),
  );
  const handedTo = (id: string, port?: string): string[] =>
    outOf(flow.wires, id, port).flatMap((to) => {
      const slug = slugs.get(to);
      if (slug !== undefined) return [slug];
      return outputs.has(to) ? [stop] : [];
    });
  const start = canvasStart(flow);
  const nodes = manifest.containers.flatMap((container) =>
    container.nodes.map((node) => ({ node, container })),
  );
  return {
    start: start === undefined ? [] : handedTo(start),
    containers: manifest.containers.map((container) => ({
      slug: container.slug,
      kind: container.kind,
      worktree: container.kind === "session" ? container.slug : null,
      next: handedTo(idOf.get(container.slug) ?? container.slug, flowOut),
      prefix: container.prefix,
      model: container.model,
    })),
    steps: nodes.map(({ node, container }) => ({
      node: node.id,
      type: node.type,
      label: node.label,
      container: container.slug,
      parent: node.parent ?? null,
      next: outOf(container.wires, node.id),
      ...branchOf(node, container, flow.settings.variables ?? []),
      ...producesOf(node),
    })),
    loops: nodes.flatMap(({ node }) =>
      node.type === "loop" ? [{ node: node.id, cap: (node.settings as { cap: number }).cap }] : [],
    ),
    retries: stepRetries,
    variables: (flow.settings.variables ?? []).map(writtenVariable),
  };
}
