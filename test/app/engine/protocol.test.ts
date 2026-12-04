import { describe, expectTypeOf, it } from "vitest";
import type { EngineRequest } from "../../../src/app/engine/protocol.js";

type RemovedRequest =
  | "run-build"
  | "run-options"
  | "retry-node"
  | "resume-run"
  | "run-cost"
  | "answer-wait"
  | "write-story"
  | "step-full-text";

describe("engine protocol", () => {
  it("names none of the run-driving requests", () => {
    expectTypeOf<Extract<EngineRequest["type"], RemovedRequest>>().toEqualTypeOf<never>();
  });
});
