import type { RunLock } from "../../src/ports/run-lock.js";

export class FakeRunLock implements RunLock {
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly holders = new Set<string>();

  async withLock<T>(runDir: string, work: () => Promise<T>): Promise<T> {
    const before = this.tails.get(runDir) ?? Promise.resolve();
    const turn = before.then(async () => {
      this.holders.add(runDir);
      try {
        return await work();
      } finally {
        this.holders.delete(runDir);
      }
    });
    this.tails.set(
      runDir,
      turn.catch(() => undefined),
    );
    return turn;
  }

  held(runDir: string): boolean {
    return this.holders.has(runDir);
  }
}
