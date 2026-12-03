import { describe, expect, it } from "vitest";
import { handoffFolderLine } from "../../../src/core/flow/handoff.js";

describe.each(["workspace", "session"] as const)("handoffFolderLine(%j)", (kind) => {
  const line = () => handoffFolderLine(kind);

  it("names the run's handoff folder, its ticket read from ../runs/active", () => {
    expect(line()).toContain("../runs/<ticket>/handoff/");
    expect(line()).toContain("../runs/active");
  });

  it("names ../runs/app-handoff/ as the folder when ../runs/active is missing", () => {
    expect(line()).toContain("../runs/app-handoff/");
  });

  it("says the paths are relative to the folder the session starts in", () => {
    expect(line()).toMatch(/relative to the folder (this|the) session starts in/i);
  });

  it("names no repository folder", () => {
    expect(line()).not.toMatch(/repositor/i);
    expect(line()).not.toContain("this session's own folder");
    expect(line()).not.toContain(`\`${kind}/\``);
  });
});
