import type { ReactNode } from "react";

export function RowButton({
  testId,
  onAction,
  children,
}: {
  testId: string;
  onAction: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        const focused = document.activeElement;
        if (focused instanceof HTMLElement && focused !== event.currentTarget) focused.blur();
        onAction();
      }}
    >
      {children}
    </button>
  );
}
