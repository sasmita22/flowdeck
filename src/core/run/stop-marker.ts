type StopNode = { type: string; settings?: Record<string, unknown> };

export const stopsTheRun = (node: StopNode): boolean =>
  (node.type === "gate" && node.settings?.["stopWhen"] === "conditional") ||
  (node.type === "loop" && node.settings?.["onCap"] !== "ask");

const stopLead = "STOPPED NODE ";

export function stopMarker(nodeId: string): string {
  return `${stopLead}${nodeId}`;
}
