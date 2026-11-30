import { describe, expect, it, vi } from "vitest";
import { endIfStillThere } from "../../../src/core/run/end-session.js";
import { FailingStopHost } from "../../fakes/fake-failing-stop-host.js";
import { RacingStopHost } from "../../fakes/fake-racing-stop-host.js";

describe("endIfStillThere", () => {
  it("counts a session another end already ended as ended", async () => {
    const sessions = new RacingStopHost();
    await sessions.start("fd-run", "/repo", "claude");

    await expect(
      Promise.all([endIfStillThere(sessions, "fd-run"), endIfStillThere(sessions, "fd-run")]),
    ).resolves.toBeDefined();
    expect(await sessions.list()).toEqual([]);
  });

  it("reports a kill that fails while the session is still running", async () => {
    const sessions = new FailingStopHost();
    await sessions.start("fd-run", "/repo", "claude");

    await expect(endIfStillThere(sessions, "fd-run")).rejects.toThrow("kill failed");
    expect(await sessions.list()).toEqual(["fd-run"]);
  });

  it("asks nothing of a session that is not there", async () => {
    const sessions = new FailingStopHost();
    const stop = vi.spyOn(sessions, "stop");

    await endIfStillThere(sessions, "fd-run");
    expect(stop).not.toHaveBeenCalled();
  });
});
