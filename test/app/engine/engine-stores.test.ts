import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { EngineStores } from "../../../src/app/engine/engine-handler.js";
import type { BuildFlowDeps } from "../../../src/core/compiler/build-version.js";

const repoFile = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

describe("the run and build store is gone", () => {
  it("leaves the engine only the blueprint store and the migration report", () => {
    expectTypeOf<keyof EngineStores>().toEqualTypeOf<"flows" | "migrations">();
  });

  it("builds without recording into a store", () => {
    expectTypeOf<Extract<keyof BuildFlowDeps, "store">>().toEqualTypeOf<never>();
  });

  it.each([
    "src/ports/store.ts",
    "src/core/run/store.ts",
    "src/adapters/sqlite/sqlite-store.ts",
    "test/fakes/fake-store.ts",
  ])("has no %s", (path) => {
    expect(existsSync(repoFile(path))).toBe(false);
  });
});
