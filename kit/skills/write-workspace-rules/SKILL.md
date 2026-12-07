---
name: write-workspace-rules
description: How to write a build container's CLAUDE.md - what the container's flow does, its own rules, and a pointer to its repo's CLAUDE.md, added on top of the standard rules, which stay byte for byte. Read before editing a container's CLAUDE.md in a Flowdeck build.
---

# Write the Workspace Rules

Each container has its own `CLAUDE.md`: `workspace/CLAUDE.md` for the workspace container, `sessions/<slug>/CLAUDE.md` for each session container. The hub, the workspace session, runs in the build folder and reads `workspace/CLAUDE.md` through the flowdeck `run` skill. Each session container's session starts in its worktree with its `sessions/<slug>/CLAUDE.md` as its rules, and also loads `workspace/CLAUDE.md`.

Code wrote `workspace/CLAUDE.md` in two parts. `# For every session in this workspace` is the Workspace map every session reads: `## Workspace files`, `## Changing run state`, `## Run variables`, `## Before acting`, `## Repos` and `## The hub`. `# For the hub only` follows it: the hub's lines, its `## Session containers` list with each container's tmux variable and start command, its `## Session states` section and, where sessions are connected, `## Connected sessions`. `## Standard rules` ends the file. You add the workspace container's flow part under `# For the hub only`, before `## Standard rules`.

A session container's `CLAUDE.md` has a build summary (`# Build <name>` and its `- …` lines, and, where sessions are connected, a `## Connected sessions` list at its end) and `## Standard rules`. You add the container's flow part between them.

A session works in its repo's worktree, `<slug>/` in the build folder, beside `workspace/` and `sessions/`; its `CLAUDE.md`, plugin and settings stay in `sessions/<slug>/`. Hand-off files live in the run's hand-off folder under `runs/`, never in the worktree. A session may only read the read-only workspace folder, `workspace/`, and never edits or writes in it. A session's summary carries this as its emitted read-only note, the line `- Workspace folder (read only): …; never edit or write files in it` and the line after it.

## Steps

1. Read the container's `nodes` and `wires` in `manifest.json`, every piece in the container's folder, and, for a session container, the `CLAUDE.md` of the repo at its `REPO <path>`.
2. Add these sections where the paragraphs above say:
   - `## What this flow does`: two or three sentences, from the container's first node to its outputs.
   - `## Flow rules`: the rules this container's flow needs beyond the standard ones, each with the node or nodes of this container it governs. Take them from the node settings: Gates (an Always Gate always asks and waits; a Conditional Gate stops when its condition is met), loop caps, branch variables, what may and may not be skipped.
   - `## Target repo`: for a session container, the path to the repo's `CLAUDE.md`, `CLAUDE.md` at the root of the worktree the session starts in, saying its rules come first. Leave this out for the workspace container, or if the repo has none.
3. As the hand-off auditor only: repeat each flow rule in the pieces of the same container that must follow it, in the words of that piece's step.

## Hard limits

- In `workspace/CLAUDE.md`, code owns everything from `# For every session in this workspace` through `# For the hub only`: the two part headings, the six map sections and every line in them stay byte for byte, in their order. Write nothing into the map; it is for every session, and the flow part is for the hub only.
- `## Standard rules` stays byte for byte as code wrote it, at the end of the file.
- Never change the summary lines or the hub's lines, and add no variable values anywhere: sessions read them from the run's variables file. In a session's `CLAUDE.md` this keeps the read-only workspace note as code wrote it; in the workspace's, the `## Session containers` list with every start command, and the `## Session states` section stay byte for byte.
- `## Connected sessions`, where present, stays byte for byte as code wrote it, as do the SendMessage rules in the summary and a session's reply line, `- If you cannot go on without the reply, write the open question into your output and end your turn; the workspace's reply wakes you. Never wait inside a turn.`
- Every `CLAUDE.md` keeps its send rule byte for byte as code wrote it. The workspace's: `- Send each message only to the name in the variable given for its session. If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.` A session's: `- Send each message only to the name these rules give for its session: for the workspace session, the name the workspace script's hub or report command prints; for a connected session, the name in its variable. If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.`
- Add no rule that has a session edit or write in the read-only workspace folder, and no rule for another container's nodes.
- Add no rule the flow or the repo does not have.

## Checklist

- [ ] What the flow does, its rules and the repo pointer are present; in `workspace/CLAUDE.md`, under `# For the hub only`.
- [ ] In `workspace/CLAUDE.md`, the two part headings and the Workspace map are unchanged and in their order.
- [ ] Every flow rule names the nodes it governs, and appears in each piece that must follow it.
- [ ] The summary, the hub's lines and `## Standard rules` are unchanged; a session's read-only workspace note and reply line, and the workspace's `## Session containers` list and `## Session states` section, are still there.
- [ ] `## Connected sessions`, where present, and the summary's SendMessage rules are unchanged.
- [ ] Every `CLAUDE.md` still has its send rule unchanged. The workspace's: `- Send each message only to the name in the variable given for its session. If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.` A session's: `- Send each message only to the name these rules give for its session: for the workspace session, the name the workspace script's hub or report command prints; for a connected session, the name in its variable. If a send fails, never send it to another address, even one ListAgents shows: write the failed send and the message into your output, and end your turn if you cannot go on without it.`
- [ ] No rule has a session edit or write in the workspace folder.
