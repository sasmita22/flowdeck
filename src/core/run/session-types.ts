const maxSocketPath = 104;

export function runSocketPath(
  home: string,
  sessionName: string,
): { kind: "ok"; path: string } | { kind: "error"; message: string } {
  const path = `${home}/sockets/${sessionName}.sock`;
  return path.length > maxSocketPath
    ? { kind: "error", message: `Socket path "${path}" is longer than ${maxSocketPath} characters` }
    : { kind: "ok", path };
}
