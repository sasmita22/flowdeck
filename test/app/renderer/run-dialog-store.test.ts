import { describe, expect, it, vi } from "vitest";
import { createRunDialogStore } from "../../../src/app/renderer/run-dialog-store.js";
import type { FlowData } from "../../../src/core/compiler/flow-data.js";

type WrittenVariable = NonNullable<FlowData["variables"]>[number];

const ticket: WrittenVariable = {
  name: "ticket",
  type: "text",
  options: [],
  mode: "mandatory",
};
const useE2e: WrittenVariable = {
  name: "use-e2e",
  type: "true/false",
  options: [],
  mode: "optional",
  default: false,
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe("createRunDialogStore", () => {
  it("opens on a build with its declared variables and a draft holding their defaults as text", async () => {
    const buildVariables = vi.fn(async () => [ticket, useE2e]);
    const store = createRunDialogStore({ bridge: { buildVariables } });

    await store.getState().open("b-1");

    expect(buildVariables).toHaveBeenCalledWith({ buildId: "b-1" });
    expect(store.getState().dialog).toEqual({
      buildId: "b-1",
      variables: [ticket, { ...useE2e, default: "false" }],
      draft: { brief: "", values: { "use-e2e": "false" } },
      error: null,
    });
  });

  it("edits the draft through a field's commit and refuses nothing", async () => {
    const store = createRunDialogStore({ bridge: { buildVariables: async () => [ticket] } });
    await store.getState().open("b-1");

    expect(store.getState().edit(["values", "ticket"], "FD-7")).toBeNull();
    expect(store.getState().dialog?.draft.values).toEqual({ ticket: "FD-7" });
  });

  it("shows why the variables could not be loaded", async () => {
    const store = createRunDialogStore({
      bridge: { buildVariables: async () => Promise.reject(new Error("No build b-9")) },
    });

    await store.getState().open("b-9");

    expect(store.getState().dialog).toMatchObject({ buildId: "b-9", error: "No build b-9" });
  });

  it("drops an answer that arrives after the dialog was closed", async () => {
    const answer = deferred<WrittenVariable[]>();
    const store = createRunDialogStore({ bridge: { buildVariables: () => answer.promise } });

    const opening = store.getState().open("b-1");
    store.getState().close();
    answer.resolve([ticket]);
    await opening;

    expect(store.getState().dialog).toBeNull();
  });
});
