import { describe, expect, it } from "vitest";
import { FakeRunFollower } from "./fake-run-follower.js";

type Update = { state: string | null; lines: string[] };

const update: Update = { state: '{"status":"stopped"}', lines: ['{"event":"Stop"}'] };

describe("FakeRunFollower", () => {
  it("hands a pushed update to the follower of that folder only", () => {
    const follower = new FakeRunFollower();
    const one: Update[] = [];
    const two: Update[] = [];
    follower.followRun("/ws/runs/FD-1", (each) => one.push(each));
    follower.followRun("/ws/runs/FD-2", (each) => two.push(each));

    follower.push("/ws/runs/FD-1", update);

    expect(one).toEqual([update]);
    expect(two).toEqual([]);
  });

  it("lists the followed folders and drops one once unfollowed, which then gets no pushes", () => {
    const follower = new FakeRunFollower();
    const got: Update[] = [];
    expect(follower.following()).toEqual([]);

    const unfollow = follower.followRun("/ws/runs/FD-1", (each) => got.push(each));
    follower.followRun("/ws/runs/FD-2", () => undefined);
    expect(follower.following()).toEqual(["/ws/runs/FD-1", "/ws/runs/FD-2"]);

    unfollow();
    follower.push("/ws/runs/FD-1", update);

    expect(follower.following()).toEqual(["/ws/runs/FD-2"]);
    expect(got).toEqual([]);
  });

  it("tells each runs listener of a change, lists the homes followed, and stops once unfollowed", () => {
    const follower = new FakeRunFollower();
    let a = 0;
    let b = 0;
    expect(follower.followingRuns()).toEqual([]);

    const unfollowA = follower.followRuns("/fd-home", () => a++);
    follower.followRuns("/fd-home", () => b++);
    expect(follower.followingRuns()).toEqual(["/fd-home", "/fd-home"]);

    follower.changeRuns();
    unfollowA();
    follower.changeRuns();

    expect(a).toBe(1);
    expect(b).toBe(2);
    expect(follower.followingRuns()).toEqual(["/fd-home"]);
  });
});
