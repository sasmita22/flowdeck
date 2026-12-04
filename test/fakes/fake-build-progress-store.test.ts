import { describe } from "vitest";
import { describeBuildProgressStore } from "./build-progress-store-contract.js";
import { FakeBuildProgressStore } from "./fake-build-progress-store.js";

describe("FakeBuildProgressStore", () => {
  describeBuildProgressStore(() => {
    const backing = new Map();
    return { open: () => new FakeBuildProgressStore({ backing }) };
  });
});
