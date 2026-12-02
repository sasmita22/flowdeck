import { describe, expect, it } from "vitest";
import { FakeFileSystem } from "./fake-file-system.js";

describe("FakeFileSystem", () => {
  it("reads back what was written", async () => {
    const fs = new FakeFileSystem();

    await fs.writeFile("a/b/c.md", "hello");

    expect(await fs.readFile("a/b/c.md")).toBe("hello");
  });

  it("removes one file and nothing else, and does not mind a file already gone", async () => {
    const fs = new FakeFileSystem({ "a/keep.md": "k", "a/drop.md": "d" });

    await fs.remove("a/drop.md");
    await fs.remove("a/drop.md");

    expect(await fs.list("a")).toEqual(["keep.md"]);
    expect(fs.calls.filter((call) => call.method === "remove")).toHaveLength(2);
  });

  it("reads back a private file and remembers it was written privately", async () => {
    const fs = new FakeFileSystem();

    await fs.writeFile("a/open.md", "o");
    await fs.writePrivateFile("a/secret.json", "s");

    expect(await fs.readFile("a/secret.json")).toBe("s");
    expect(fs.isPrivate("a/secret.json")).toBe(true);
    expect(fs.isPrivate("a/open.md")).toBe(false);
  });

  it("replaces a file's content and keeps whether it was private", async () => {
    const fs = new FakeFileSystem({ "a/open.json": "o" });
    await fs.writePrivateFile("a/secret.json", "s");

    await fs.replaceFile("a/open.json", "o2");
    await fs.replaceFile("a/secret.json", "s2");

    expect(await fs.readFile("a/open.json")).toBe("o2");
    expect(await fs.readFile("a/secret.json")).toBe("s2");
    expect(fs.isPrivate("a/open.json")).toBe(false);
    expect(fs.isPrivate("a/secret.json")).toBe(true);
    expect(fs.calls).toContainEqual({ method: "replaceFile", path: "a/open.json" });
  });

  it("rejects replacing a missing file and creates nothing", async () => {
    const fs = new FakeFileSystem();

    await expect(fs.replaceFile("a/missing.json", "x")).rejects.toMatchObject({ code: "ENOENT" });

    expect(await fs.exists("a/missing.json")).toBe(false);
  });

  it("removes every file under a folder tree and records the call", async () => {
    const fs = new FakeFileSystem({
      "ws/b1/CLAUDE.md": "c",
      "ws/b1/plugin/agents/a.md": "a",
      "ws/b10/CLAUDE.md": "other",
    });

    await fs.removeTree("ws/b1");

    expect(await fs.exists("ws/b1")).toBe(false);
    expect(await fs.list("ws")).toEqual(["b10/CLAUDE.md"]);
    expect(fs.calls).toContainEqual({ method: "removeTree", path: "ws/b1" });
  });

  it("removes a folder tree except the files under the kept child", async () => {
    const fs = new FakeFileSystem({
      "ws/b1/CLAUDE.md": "c",
      "ws/b1/repo/src/work.ts": "w",
      "ws/b1/repo2/x.md": "x",
    });

    await fs.removeTree("ws/b1", { keep: ["ws/b1/repo"] });

    expect(await fs.list("ws/b1")).toEqual(["repo/src/work.ts"]);
  });

  it("removes a folder tree except the files under every kept child", async () => {
    const fs = new FakeFileSystem({
      "b1/workspace/CLAUDE.md": "w",
      "b1/sessions/android/CLAUDE.md": "a",
      "b1/sessions/android/android/src/work.kt": "k",
      "b1/sessions/ios/plugin/agents/plan.md": "p",
      "b1/sessions/ios/ios/src/work.swift": "s",
    });

    await fs.removeTree("b1", {
      keep: ["b1/sessions/android/android", "b1/sessions/ios/ios"],
    });

    expect(await fs.list("b1")).toEqual([
      "sessions/android/android/src/work.kt",
      "sessions/ios/ios/src/work.swift",
    ]);
  });

  it("rejects reading a missing file", async () => {
    await expect(new FakeFileSystem().readFile("missing.md")).rejects.toThrow();
  });

  it("knows a written file and the folders above it", async () => {
    const fs = new FakeFileSystem();

    await fs.writeFile("a/b/c.md", "hello");

    expect(await fs.exists("a/b/c.md")).toBe(true);
    expect(await fs.exists("a")).toBe(true);
    expect(await fs.exists("a/b/c")).toBe(false);
    expect(await fs.exists("elsewhere")).toBe(false);
  });

  it("lists every file under a folder, relative and sorted", async () => {
    const fs = new FakeFileSystem();

    await fs.writeFile("root/z.md", "z");
    await fs.writeFile("root/a/b.md", "b");
    await fs.writeFile("other/x.md", "x");

    expect(await fs.list("root")).toEqual(["a/b.md", "z.md"]);
  });

  it("lists every file under a folder except those in the skipped folder, and records the skip", async () => {
    const fs = new FakeFileSystem();
    await fs.writeFile("root/z.md", "z");
    await fs.writeFile("root/repo/a.md", "a");
    await fs.writeFile("root/repository/b.md", "b");

    expect(await fs.list("root", { skip: ["root/repo"] })).toEqual(["repository/b.md", "z.md"]);
    expect(fs.calls.filter((call) => call.method === "list")).toEqual([
      { method: "list", path: "root", skip: ["root/repo"] },
    ]);
  });

  it("lists only the folders directly inside a folder, by name and sorted, and records the call", async () => {
    const fs = new FakeFileSystem();
    await fs.writeFile("root/z.md", "z");
    await fs.writeFile("root/b/inner/c.md", "c");
    await fs.writeFile("root/a/x.md", "x");
    await fs.writeFile("rooted/d/y.md", "y");

    expect(await fs.folders("root")).toEqual(["a", "b"]);
    expect(await fs.folders("missing")).toEqual([]);
    expect(fs.calls.filter((call) => call.method === "folders")).toEqual([
      { method: "folders", path: "root" },
      { method: "folders", path: "missing" },
    ]);
  });

  it("lists one level of a folder, folders before files, each sorted, and records the call", async () => {
    const fs = new FakeFileSystem({
      "build/repo/z.md": "z",
      "build/repo/src/x.ts": "x",
      "build/repo/node_modules/a/b/c.js": "c",
      "build/repo/README.md": "r",
      "build/repository/y.md": "y",
    });

    expect(await fs.entries("build/repo", { inside: "build" })).toEqual([
      { name: "node_modules", kind: "folder" },
      { name: "src", kind: "folder" },
      { name: "README.md", kind: "file" },
      { name: "z.md", kind: "file" },
    ]);
    expect(await fs.entries("build/repo/node_modules", { inside: "build" })).toEqual([
      { name: "a", kind: "folder" },
    ]);
    expect(fs.calls.filter((call) => call.method === "entries")).toEqual([
      expect.objectContaining({ method: "entries", path: "build/repo" }),
      expect.objectContaining({ method: "entries", path: "build/repo/node_modules" }),
    ]);
  });

  it("lists one level of the folder it must stay inside", async () => {
    const fs = new FakeFileSystem({ "build/CLAUDE.md": "c", "build/repo/x.md": "x" });

    expect(await fs.entries("build", { inside: "build" })).toEqual([
      { name: "repo", kind: "folder" },
      { name: "CLAUDE.md", kind: "file" },
    ]);
  });

  it.each(["build/..", "build/repo/../../other", "other", "/other", "buildings"])(
    "refuses to list %j outside the folder it must stay inside",
    async (dir) => {
      const fs = new FakeFileSystem({
        "build/repo/x.md": "x",
        "other/secret.md": "s",
        "/other/secret.md": "s",
        "buildings/y.md": "y",
      });

      await expect(fs.entries(dir, { inside: "build" })).rejects.toThrow();
    },
  );

  it("rejects listing a missing folder", async () => {
    const fs = new FakeFileSystem();
    await fs.writeFile("root/a.md", "a");

    await expect(fs.list("missing")).rejects.toThrow(/ENOENT/);
    await expect(fs.list("roo")).rejects.toThrow(/ENOENT/);
  });

  it("serves seeded files without recording them as calls", async () => {
    const fs = new FakeFileSystem({ "seed/one.md": "one" });

    expect(fs.calls).toEqual([]);
    expect(await fs.exists("seed/one.md")).toBe(true);
    expect(await fs.readFile("seed/one.md")).toBe("one");
  });

  it("records every call in order", async () => {
    const fs = new FakeFileSystem();

    await fs.exists("a");
    await fs.writeFile("a/x.md", "x");
    await fs.readFile("a/x.md");
    await fs.list("a");

    expect(fs.calls).toEqual([
      { method: "exists", path: "a" },
      { method: "writeFile", path: "a/x.md" },
      { method: "readFile", path: "a/x.md" },
      { method: "list", path: "a" },
    ]);
  });

  it("makes an empty folder that exists, is listed among its parent's folders and holds no files", async () => {
    const fs = new FakeFileSystem({ "/w/manifest.json": "{}" });

    await fs.mkdir("/w/runs");

    expect(await fs.exists("/w/runs")).toBe(true);
    expect(await fs.folders("/w")).toContain("runs");
    expect(await fs.list("/w/runs")).toEqual([]);
    expect(fs.calls).toContainEqual({ method: "mkdir", path: "/w/runs" });
  });

  it("makes a folder that already exists without throwing", async () => {
    const fs = new FakeFileSystem();
    await fs.mkdir("/w/runs");

    await expect(fs.mkdir("/w/runs")).resolves.toBeUndefined();
    expect(await fs.exists("/w/runs")).toBe(true);
  });
});
