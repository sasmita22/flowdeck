import { describe, expect, it } from "vitest";
import { hideWindow, testDisplayFlags, withWindowMode } from "../../scripts/window-mode.js";
import { testWindowBounds } from "../../src/app/main/window-size.js";

describe("hideWindow", () => {
  it.each([
    [{ CLAUDECODE: "1" }, true],
    [{ CLAUDECODE: "1", FLOWDECK_SHOW_WINDOW: "1" }, false],
    [{}, false],
    [{ FLOWDECK_HIDE_WINDOW: "1" }, true],
    [{ FLOWDECK_HIDE_WINDOW: "1", FLOWDECK_SHOW_WINDOW: "1" }, true],
    [{ CLAUDECODE: "0" }, false],
  ])("decides %o → hidden %s", (env, hidden) => {
    expect(hideWindow(env)).toBe(hidden);
  });
});

describe("withWindowMode", () => {
  it("tells the app to hide its window when an agent runs the tests", () => {
    expect(withWindowMode({ CLAUDECODE: "1", PATH: "/bin" })).toEqual({
      CLAUDECODE: "1",
      PATH: "/bin",
      FLOWDECK_HIDE_WINDOW: "1",
    });
  });

  it("drops an inherited hide flag for a person's run, so the window shows", () => {
    expect(withWindowMode({ FLOWDECK_HIDE_WINDOW: "", PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});

describe("testDisplayFlags", () => {
  it("opens every test launch at 1536x864, whatever the display", () => {
    expect(
      testWindowBounds(testDisplayFlags, { x: 0, y: 0, width: 1512, height: 851 }),
    ).toMatchObject({ width: 1536, height: 864 });
  });

  it("rasterises on the CPU, so a screenshot draws the same pixels on every run", () => {
    expect(testDisplayFlags).toContain("--disable-gpu-rasterization");
  });
});
