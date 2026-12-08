import { describe, expect, it } from "vitest";
import {
  BAR_LABEL_RESERVE,
  barBounds,
  bodyFrameBounds,
  boundsOf,
  branchHeights,
  centerOf,
  containerLabelWidth,
  containerText,
  flowContainerAt,
  flowContainerBounds,
  FRAME_PADDING,
  labelTextWidth,
  nodeWidth,
  padded,
  sideLabelSpan,
  textWidth,
  type Bounds,
} from "../../../../src/app/renderer/canvas/frames.js";
import { nodeLook } from "../../../../src/app/renderer/nodes/look.js";
import { nodeOutline } from "../../../../src/app/renderer/nodes/outlines.js";
import type { Flow } from "../../../../src/core/flow/schema.js";
import { branchHeight } from "../../../../src/core/flow/wire-router.js";
import { libraryGiving, reviewUse } from "../../../fixtures/known-library.js";
import {
  agent,
  branch,
  flow,
  flowSettings,
  fork,
  join,
  loop,
  output,
  sessionContainer,
  thenWire,
  trigger,
  wire,
  workspaceContainer,
} from "../../../fixtures/flow-builders.js";

const noHeights = new Map<string, number>();

const long = "Review every changed file against the plan and list each gap";

describe("nodeWidth", () => {
  it("keeps a short-label node at its type's base width", () => {
    expect(nodeWidth({ type: "agent", label: "agent" })).toBe(170);
    expect(nodeWidth({ type: "branch", label: "E2E?", sub: "x" })).toBe(116);
    expect(nodeWidth({ type: "fork", label: "fork" })).toBe(28);
    expect(nodeWidth({ type: "join", label: "join" })).toBe(28);
  });

  it.each(["trigger", "output"] as const)(
    "keeps a %s at its 48 px circle whatever the label length",
    (type) => {
      expect(nodeWidth({ type, label: "S" })).toBe(48);
      expect(nodeWidth({ type, label: long })).toBe(48);
    },
  );

  it("widens an Agent to fit a 60-character label", () => {
    expect(long).toHaveLength(60);
    expect(nodeWidth({ type: "agent", label: long })).toBe(textWidth("agent", long));
    expect(textWidth("agent", long)).toBeGreaterThan(170);
  });

  it("takes the width from a sub-line longer than the label", () => {
    expect(nodeWidth({ type: "branch", label: "E2E?", sub: long })).toBe(textWidth("branch", long));
    expect(textWidth("branch", long)).toBeGreaterThan(textWidth("branch", "E2E?"));
  });

  it.each(["loop"] as const)("sizes a %s as its container label does today", (type) => {
    const sub = "max 3";
    expect(nodeWidth({ type, label: long, sub })).toBe(
      containerLabelWidth(type, containerText(type, long, sub)),
    );
  });

  it("estimates a Loop title at 7 px a character when nothing can measure it", () => {
    const text = containerText("loop", long, "max 3");
    expect(nodeWidth({ type: "loop", label: long, sub: "max 3" })).toBe(
      text.length * 7 + 2 * nodeOutline("loop").padL,
    );
  });
});

describe("frame geometry of a wide node", () => {
  const wide = flow(
    [
      { ...loop("L"), position: { x: 40, y: 40 } },
      { ...agent("A", { parent: "L" }), label: long, position: { x: 40, y: 130 } },
    ],
    [],
  );
  const wideAgent = wide.nodes.find((node) => node.id === "A");
  const theLoop = wide.nodes.find((node) => node.id === "L");
  if (wideAgent === undefined || theLoop === undefined) throw new Error("expected L and A");
  const width = () => nodeWidth({ type: "agent", label: long });

  it("bounds a wide node by its width", () => {
    expect(boundsOf(wideAgent, noHeights).right).toBe(40 + width());
  });

  it("centres a wide node on its width", () => {
    expect(centerOf(wideAgent, noHeights)).toEqual({
      x: 40 + width() / 2,
      y: 130 + nodeLook("agent").box.height / 2,
    });
  });

  it("reaches a Loop's frame past its wide body node by the frame padding", () => {
    expect(bodyFrameBounds(wide, theLoop, noHeights).right).toBe(40 + width() + FRAME_PADDING);
  });
});

describe("flow container frames", () => {
  const placed = <N extends object>(node: N, x: number, y: number) => ({
    ...node,
    position: { x, y },
  });

  const framed = (): Flow =>
    flow(
      [
        placed(trigger("w-start"), 0, 0),
        placed(output("w-stop"), 300, 0),
        placed(trigger("s"), 0, 400),
        placed(agent("A"), 200, 420),
        placed(loop("L"), 600, 400),
        placed(agent("P", { parent: "L" }), 600, 500),
        placed(output("t"), 1000, 400),
      ],
      [],
      flowSettings,
      {
        containers: [
          workspaceContainer(["w-start", "w-stop"]),
          sessionContainer(["s", "A", "L", "t"]),
        ],
      },
    );

  const node = (source: Flow, id: string) => {
    const found = source.nodes.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`no node ${id}`);
    return found;
  };

  const labelled = (source: Flow, id: string): Bounds => {
    const bounds = boundsOf(node(source, id), noHeights);
    return { ...bounds, right: bounds.right + sideLabelSpan(node(source, id).label) };
  };

  it("fits a container round its members with the Loop frame's padding", () => {
    const source = framed();

    expect(flowContainerBounds(source, "workspace-1", noHeights)).toEqual(
      padded([labelled(source, "w-start"), labelled(source, "w-stop")]),
    );
  });

  it("fits a container round a member Loop's whole frame, body included", () => {
    const source = framed();

    expect(flowContainerBounds(source, "session-1", noHeights)).toEqual(
      padded([
        labelled(source, "s"),
        boundsOf(node(source, "A"), noHeights),
        bodyFrameBounds(source, node(source, "L"), noHeights),
        labelled(source, "t"),
      ]),
    );
  });

  it("follows a member when it moves", () => {
    const source = framed();
    const moved: Flow = {
      ...source,
      nodes: source.nodes.map((candidate) =>
        candidate.id === "w-stop" ? { ...candidate, position: { x: 900, y: 0 } } : candidate,
      ),
    };

    expect(flowContainerBounds(moved, "workspace-1", noHeights).right).toBe(
      labelled(moved, "w-stop").right + FRAME_PADDING,
    );
  });

  it("reaches past a Stop's side label, so the frame never cuts it", () => {
    const source = framed();
    const stop = node(source, "w-stop");

    expect(flowContainerBounds(source, "workspace-1", noHeights).right).toBe(
      boundsOf(stop, noHeights).right + sideLabelSpan(stop.label) + FRAME_PADDING,
    );
  });

  const barOnTop = (bar: "fork" | "join", agentTop = 300, label = "B"): Flow => {
    const [barNode, wires] =
      bar === "fork"
        ? [fork("B"), [thenWire("B", "b1"), thenWire("B", "b2")]]
        : [join("B"), [thenWire("b1", "B"), thenWire("b2", "B")]];
    return flow(
      [
        placed({ ...barNode, label }, bar === "fork" ? 0 : 400, 100),
        placed(agent("b1"), 150, 100),
        placed(agent("b2"), 150, 200),
        placed(agent("A"), 150, agentTop),
      ],
      wires,
      flowSettings,
      { containers: [sessionContainer(["B", "b1", "b2", "A"])] },
    );
  };

  it.each(["fork", "join"] as const)(
    "rises above a %s at the top of the frame by its label",
    (bar) => {
      const source = barOnTop(bar);

      expect(flowContainerBounds(source, "session-1", noHeights).top).toBe(
        100 - BAR_LABEL_RESERVE - FRAME_PADDING,
      );
    },
  );

  it.each(["fork", "join"] as const)(
    "keeps the frame's left and right when a %s's label sets its top",
    (bar) => {
      const source = barOnTop(bar);
      const members = padded(
        ["B", "b1", "b2", "A"].map((id) => boundsOf(node(source, id), noHeights)),
      );

      const { left, right } = flowContainerBounds(source, "session-1", noHeights);

      expect({ left, right }).toEqual({ left: members.left, right: members.right });
    },
  );

  const longLabel = "Gather every finding from the review";

  const longLabelSpan = (source: Flow) => {
    const bar = boundsOf(node(source, "B"), noHeights);
    const centre = (bar.left + bar.right) / 2;
    const half = labelTextWidth(longLabel, "body") / 2;
    return { left: centre - half, right: centre + half };
  };

  it("reaches past a leftmost fork's long label on the left", () => {
    const source = barOnTop("fork", 300, longLabel);

    expect(flowContainerBounds(source, "session-1", noHeights).left).toBeLessThanOrEqual(
      longLabelSpan(source).left,
    );
  });

  it("reaches past a rightmost join's long label on the right", () => {
    const source = barOnTop("join", 300, longLabel);

    expect(flowContainerBounds(source, "session-1", noHeights).right).toBeGreaterThanOrEqual(
      longLabelSpan(source).right,
    );
  });

  it("keeps the frame's top at an Agent that sits higher than a bar's label", () => {
    const agentTop = 100 - BAR_LABEL_RESERVE - 1;
    const source = barOnTop("fork", agentTop);

    expect(flowContainerBounds(source, "session-1", noHeights).top).toBe(agentTop - FRAME_PADDING);
  });

  it("finds the container under a point, and none outside every frame", () => {
    const source = framed();

    expect(flowContainerAt(source, { x: 150, y: 10 }, noHeights)).toBe("workspace-1");
    expect(flowContainerAt(source, { x: 250, y: 430 }, noHeights)).toBe("session-1");
    expect(flowContainerAt(source, { x: 650, y: 510 }, noHeights)).toBe("session-1");
    expect(flowContainerAt(source, { x: 3000, y: 3000 }, noHeights)).toBeUndefined();
  });
});

describe("a Branch's drawn height", () => {
  const eight = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const reviewOptions = ["bug", "feature", "chore"];
  const libraries = libraryGiving([
    { name: "kind", type: "enum", options: reviewOptions, mode: "optional", role: "internal" },
  ]);
  const placed = <N extends object>(node: N, x: number, y: number) => ({
    ...node,
    position: { x, y },
  });

  const source = (): Flow =>
    flow(
      [
        placed(branch("tall", "eight"), 0, 100),
        placed(branch("lib", "review-kind"), 400, 100),
        placed(reviewUse("review", { kind: "review-kind" }), 400, 0),
        placed(branch("tf", "approved"), 800, 100),
        placed(agent("a"), 1000, 100),
        placed(join("J"), 1200, 100),
      ],
      [wire("tall", "h", "J", "in"), wire("lib", "gone", "a", "in")],
      {
        ...flowSettings,
        variables: [
          { name: "eight", type: "enum", options: eight, mode: "optional", role: "internal" },
        ],
      },
      { containers: [sessionContainer(["tall", "lib", "review", "tf", "a", "J"])] },
    );

  const node = (flow: Flow, id: string) => {
    const found = flow.nodes.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`no node ${id}`);
    return found;
  };

  it("maps every Branch to its height and leaves other nodes out", () => {
    expect(Object.fromEntries(branchHeights(source(), libraries))).toEqual({
      tall: 146,
      lib: branchHeight(reviewOptions.length + 1),
      tf: 48,
    });
  });

  const grown = new Map([
    ["tall", 146],
    ["lib", 76],
    ["tf", 48],
  ]);

  it("bounds a Branch by its grown height and other nodes by their type's", () => {
    const flow = source();
    const height = (id: string) => {
      const { top, bottom } = boundsOf(node(flow, id), grown);
      return bottom - top;
    };

    expect(height("tall")).toBe(146);
    expect(height("tf")).toBe(48);
    expect(height("a")).toBe(nodeLook("agent").box.height);
  });

  it("centres a grown Branch on its grown height", () => {
    const flow = source();
    expect(centerOf(node(flow, "tall"), grown).y).toBe(100 + 73);
  });

  it("stretches a Join over a grown Branch to the Branch's bottom", () => {
    const flow = source();
    expect(barBounds(flow, node(flow, "J"), grown)?.bottom).toBe(100 + 146);
  });

  it("frames a session container round a grown Branch's bottom", () => {
    const flow = source();
    expect(flowContainerBounds(flow, "session-1", grown).bottom).toBe(100 + 146 + FRAME_PADDING);
  });
});
