export function CommandCopy({
  command,
  commandTestId,
  copyTestId,
  copyTitle,
}: {
  command: string;
  commandTestId: string;
  copyTestId: string;
  copyTitle: string;
}) {
  return (
    <div className="fd-page-bar">
      <code className="fd-hash" data-testid={commandTestId}>
        {command}
      </code>
      <button
        className="fd-btn"
        data-testid={copyTestId}
        title={copyTitle}
        onClick={() => void navigator.clipboard.writeText(command)}
      >
        Copy
      </button>
    </div>
  );
}
