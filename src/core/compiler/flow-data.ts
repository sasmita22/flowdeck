import { z } from "zod";
import { canvasStart } from "../flow/main-flow.js";
import type { Flow } from "../flow/schema.js";
import { flowOut } from "../flow/structure.js";
import type { Manifest } from "./lower.js";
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
    }),
  ),
  loops: z.array(z.object({ node: z.string(), cap: z.number() })),
  retries: z.number(),
});

export type FlowData = z.infer<typeof flowDataSchema>;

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
    })),
    steps: nodes.map(({ node, container }) => ({
      node: node.id,
      type: node.type,
      label: node.label,
      container: container.slug,
      parent: node.parent ?? null,
      next: outOf(container.wires, node.id),
    })),
    loops: nodes.flatMap(({ node }) =>
      node.type === "loop" ? [{ node: node.id, cap: (node.settings as { cap: number }).cap }] : [],
    ),
    retries: stepRetries,
  };
}
