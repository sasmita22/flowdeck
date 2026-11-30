import { FakeSessionHost } from "./fake-session-host.js";

export class RacingStopHost extends FakeSessionHost {
  private release: () => void = () => undefined;
  private readonly gate = new Promise<void>((resolve) => (this.release = resolve));
  private stops = 0;

  override async stop(name: string): Promise<void> {
    if (++this.stops === 1) {
      await this.gate;
    } else {
      this.release();
    }
    await super.stop(name);
  }
}
