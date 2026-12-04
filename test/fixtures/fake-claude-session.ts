import { FakeEventSource } from "../fakes/fake-event-source.js";

export function fakeClaudeSession() {
  const events = new FakeEventSource();
  return {
    events,
    startEvents: async () => ({ events, stop: async () => undefined }),
  };
}
