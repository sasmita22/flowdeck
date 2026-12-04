import { describe, expect, it } from "vitest";
import { attribute, type NodeWindow } from "../../../src/core/run/attribution.js";

const ended = (nodeId: string, sentAt: number, endedAt: number): NodeWindow => ({
  nodeId,
  sentAt,
  endedAt,
});

const p1 = ended("p1", 100, 200);
const threeNodes = [p1, ended("p2", 300, 400), ended("p3", 500, 600)];

describe("attribute", () => {
  const windows = threeNodes;

  it.each([
    [300, "p2"],
    [399, "p2"],
    [299, undefined],
    [400, undefined],
    [199, "p1"],
    [500, "p3"],
  ])("places a stamp of %i on %s, inclusive at send and exclusive at turn end", (stamp, node) => {
    expect(attribute(windows, stamp)).toBe(node);
  });

  it.each([50, 450, 700])("drops a stamp of %i that is outside every window", (stamp) => {
    expect(attribute(windows, stamp)).toBeUndefined();
  });

  it("places a stamp by its time, not by when it arrives", () => {
    const p3Open = [...threeNodes.slice(0, 2), { nodeId: "p3", sentAt: 500 }];

    expect(attribute(p3Open, 350)).toBe("p2");
  });

  it("places any later stamp on a window that has not ended", () => {
    const open = [p1, { nodeId: "p2", sentAt: 300 }];

    expect(attribute(open, 10_000)).toBe("p2");
  });
});

describe("attribute with an owner", () => {
  const section: NodeWindow[] = [
    { nodeId: "fork", sentAt: 100 },
    { nodeId: "a1", sentAt: 100 },
    { nodeId: "a2", sentAt: 100 },
  ];

  it("places a stamp on the owner when its open window covers the stamp", () => {
    expect(attribute(section, 150, "a2")).toBe("a2");
  });

  it("places a stamp with no owner on the first open window", () => {
    expect(attribute(section, 150)).toBe("fork");
  });

  it("falls back to the first open window when no window of the owner covers the stamp", () => {
    expect(attribute(section, 150, "a3")).toBe("fork");
    expect(attribute([p1, { nodeId: "p2", sentAt: 300 }], 350, "p1")).toBe("p2");
  });
});
