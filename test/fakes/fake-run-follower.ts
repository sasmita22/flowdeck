import type { RunFollower, RunUpdate } from "../../src/ports/run-follower.js";

type RunListener = { runDir: string; onUpdate: (update: RunUpdate) => void };
type RunsListener = { home: string; onChange: () => void };

export class FakeRunFollower implements RunFollower {
  private runListeners: RunListener[] = [];
  private runsListeners: RunsListener[] = [];

  followRun(runDir: string, onUpdate: (update: RunUpdate) => void): () => void {
    const listener = { runDir, onUpdate };
    this.runListeners.push(listener);
    return () => {
      this.runListeners = this.runListeners.filter((each) => each !== listener);
    };
  }

  followRuns(home: string, onChange: () => void): () => void {
    const listener = { home, onChange };
    this.runsListeners.push(listener);
    return () => {
      this.runsListeners = this.runsListeners.filter((each) => each !== listener);
    };
  }

  push(runDir: string, update: RunUpdate): void {
    for (const listener of this.runListeners) {
      if (listener.runDir === runDir) listener.onUpdate(update);
    }
  }

  changeRuns(): void {
    for (const listener of [...this.runsListeners]) listener.onChange();
  }

  following(): string[] {
    return this.runListeners.map((listener) => listener.runDir);
  }

  followingRuns(): string[] {
    return this.runsListeners.map((listener) => listener.home);
  }
}
