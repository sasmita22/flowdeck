import { FakeSessionHost } from "./fake-session-host.js";

export class FailingStopHost extends FakeSessionHost {
  override async stop(): Promise<void> {
    throw new Error("kill failed");
  }
}
