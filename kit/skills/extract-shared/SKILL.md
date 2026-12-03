---
name: extract-shared
description: How to find a procedure two or more agents of a build need alike and request one shared skill or command for it in build-report.json shared, and how to write that shared piece once code lays it down. Read in step 4 of a Flowdeck build after audit-duplicates, and before writing a KIND shared piece.
---

# Extract Shared Pieces

When several agents of one container need the same procedure, it is written once, as a shared piece in that container, and each agent runs it instead of restating it. A shared piece never serves agents of two containers. You request a shared piece; code lays down its draft, and the build agents then write it and change the agents to run it.

## Request shared pieces

1. Read `build-report.json` `needs` and `merges`.
2. For each container on its own, group the `Procedure:` items of its nodes by `name`. Two items with different names whose `"what"` lists the same steps are one procedure too. Inputs, outputs and tools are never shared.
3. A procedure is shared when two or more agents of the same container need it. The same procedure in agents of different containers is never shared. Count agents by piece: the nodes of one `merges` entry share a piece, so they count once, and only the first of them goes in `usedBy`.
4. Choose the kind: a skill by default; a command only when the agents' instructions call the procedure a command a person also runs by name.
5. Name it after the procedure: its `needs` name, in kebab-case. Never the name of a piece in that container, and never `run`.
6. Add one entry to `build-report.json` `shared`:

   `{ "name": "<kebab-case name>", "kind": "skill" | "command", "usedBy": ["<node id>", "<node id>", ...] }`

   Node ids of one container, in `manifest.json` order, each once.

## Write a shared piece

For `KIND shared`, the piece is `plugin/skills/<name>/SKILL.md` (a skill) or `plugin/commands/<name>.md` (a command) in its container's folder, `workspace/` or `sessions/<slug>/`. Its `## Used by` list names the agents that run it, and the `shared` entry with its name lists their node ids.

1. Read the `needs` items of those nodes that match the piece's name, and their agents' files.
2. Write one procedure: imperative, numbered steps that do what every one of those items says, and nothing they do not say. What differs per agent (its files, its report) stays in that agent.
3. Name every file the body reads or writes by a path from the repo root, the worktree the container's run starts in: `<slug>/` in the build folder, not `sessions/<slug>/`, which holds the container's own files. A hand-off file is the one exception: name it in the run's hand-off folder, as its agents' hand-off line does. Never "the current directory": a model running the piece may take that for the piece's own folder.
4. Keep the `## Used by` list. After the scope line, the `description` says what the procedure does and when to run it (`write-skill` covers the description).
5. Delete the draft marker line.

An agent runs the piece with the `Skill` tool as `<prefix>:<name>`, a command too; `<prefix>` is the container's plugin name, `<build>-<slug>`.

## Hard limits

- Never invent a need. A shared piece holds only a procedure the agents' instructions state, as their `needs` items record it.
- Never create, rename or delete a file: code lays down every shared piece. Never edit an agent while requesting.
- Never remove or change a `needs` entry.

## Checklist

- [ ] Every `shared` entry is a procedure two or more agents of one container hold in `needs`, with each agent once in `usedBy`.
- [ ] Each entry is a skill unless the instructions call the procedure a command a person runs by name.
- [ ] A shared piece's steps come from its agents' `needs` items, and every file it names has a path from the repo root.
