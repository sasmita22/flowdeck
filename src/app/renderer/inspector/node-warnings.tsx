import type { CSSProperties } from "react";

const warningStyle: CSSProperties = {
  margin: 0,
  padding: "4px 8px",
  borderLeft: "2px dashed var(--warn)",
  color: "var(--muted)",
  fontSize: "var(--fs-xs)",
  lineHeight: 1.4,
};

export function NodeWarnings({ warnings }: { warnings: readonly string[] }) {
  return warnings.map((warning) => (
    <p key={warning} role="note" data-testid="node-settings-warning" style={warningStyle}>
      {warning}
    </p>
  ));
}
