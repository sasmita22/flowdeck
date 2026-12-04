export type PermissionDecision = { behavior: "allow" } | { behavior: "deny"; message: string };

export type PermissionAsks = {
  onRequest(
    sessionId: string,
    handler: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<PermissionDecision>,
  ): () => void;
};

export const denied = (message: string): PermissionDecision => ({ behavior: "deny", message });
