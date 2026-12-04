export type NodeWindow = { nodeId: string; sentAt: number; endedAt?: number };

const covers = (window: NodeWindow, stamp: number) =>
  window.sentAt <= stamp && (window.endedAt === undefined || stamp < window.endedAt);

export const attribute = (
  windows: readonly NodeWindow[],
  stamp: number,
  owner?: string,
): string | undefined =>
  windows.find((window) => window.nodeId === owner && covers(window, stamp))?.nodeId ??
  windows.find((window) => covers(window, stamp))?.nodeId;
