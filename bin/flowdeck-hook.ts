import { connect } from "node:net";
import { FORWARD_CAP_MS, PRETOOL_CAP_MS, STDIN_CAP_MS } from "./hook-limits.ts";

const stdinCap = setTimeout(() => process.exit(0), STDIN_CAP_MS);

function forward(input: string): void {
  clearTimeout(stdinCap);
  setTimeout(() => process.exit(0), FORWARD_CAP_MS);
  const socketPath = process.env["FLOWDECK_SOCK"];
  if (input.length === 0 || !socketPath) process.exit(0);
  const socket = connect(socketPath);
  socket.on("error", () => process.exit(0));
  socket.end(toLine(input), () => process.exit(0));
}

function awaitToolStart(input: string): void {
  clearTimeout(stdinCap);
  setTimeout(() => process.exit(0), PRETOOL_CAP_MS);
  const socketPath = process.env["FLOWDECK_SOCK"];
  if (input.length === 0 || !socketPath) process.exit(0);
  const socket = connect(socketPath);
  socket.on("error", () => process.exit(0));
  socket.on("close", () => process.exit(0));
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    if (chunk.includes("\n")) process.exit(0);
  });
  socket.write(toLine(input));
}

const stamped = (value: unknown): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? { ...value, flowdeck_hook_at: Date.now() }
    : value;

function toLine(input: string): string {
  try {
    return JSON.stringify(stamped(JSON.parse(input))) + "\n";
  } catch {
    return input.replace(/[\r\n]/g, " ") + "\n";
  }
}

function hookEventName(input: string): unknown {
  try {
    const payload = JSON.parse(input) as { hook_event_name?: unknown } | null;
    return payload?.hook_event_name;
  } catch {
    return undefined;
  }
}

const isPreToolUse = (input: string) => hookEventName(input) === "PreToolUse";

const chunks: Buffer[] = [];
process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
process.stdin.on("end", () => {
  const input = Buffer.concat(chunks).toString("utf8");
  if (isPreToolUse(input)) awaitToolStart(input);
  else forward(input);
});
process.stdin.on("error", () => process.exit(0));
