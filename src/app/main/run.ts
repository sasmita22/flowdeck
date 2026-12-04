import type { EnginePush, WorkspaceRunState } from "../engine/protocol.js";

type RunRelay = {
  onPush(push: EnginePush): void;
};

export function createRunRelay(options: {
  send: (state: WorkspaceRunState) => void;
  sendRunsChanged?: () => void;
}): RunRelay {
  return {
    onPush(push) {
      if (push.push === "runs-changed") options.sendRunsChanged?.();
      if (push.push === "run-state") options.send(push.value);
    },
  };
}

export function stopEngine(options: {
  kill: () => void;
  exited: Promise<unknown>;
  timeoutMs: number;
}): Promise<"exited" | "timed-out"> {
  options.kill();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), options.timeoutMs);
  });
  return Promise.race([options.exited.then(() => "exited" as const), timedOut]).finally(() =>
    clearTimeout(timer),
  );
}
