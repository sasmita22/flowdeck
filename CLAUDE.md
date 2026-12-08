# Flowdeck

A Mac app for building and running multi-step Claude Code work by drawing it: nodes, flows and
session containers on a canvas, compiled into a build and run turn by turn.

Design and architecture: https://claude.ai/artifact/8eZ29Uq672kmaG3B6mxkSY (see `#arch`).

These rules are this repo's engineering standards.

## Development

Development runs through the workflows plugin (`carousell/agent-workflows-plugin`); install it
before starting work. `.claude/settings.json` enables it, so Claude Code offers to install it when
the folder is first trusted. Otherwise run `/plugin marketplace add carousell/agent-workflows-plugin`
and `/plugin install workflows@agent-workflow`. How tickets run through it is in `.claude/rules/`.

## Gates

| Gate                                            | Command                                        |
| ----------------------------------------------- | ---------------------------------------------- |
| Pre-PR (all of the below)                       | `npm run check`                                |
| Typecheck                                       | `npm run typecheck`                            |
| Lint, including the layer rule                  | `npm run lint`                                 |
| Formatting                                      | `npm run format:check` (fix: `npm run format`) |
| All unit and integration tests                  | `npm test`                                     |
| A single test file                              | `npx vitest run <file>`                        |
| Live tests (start real Claude Code, cost money) | `FLOWDECK_LIVE=1 npx vitest run <file>`        |
| Drive the app                                   | `npm run drive -- <steps.json>`                |

`npm test` never runs live tests. CI runs `npm run check` on every PR.

E2E and drive runs started by an agent (Claude Code sets `CLAUDECODE=1`) keep the app window
hidden; runs started from your own terminal show it. Force either way with
`FLOWDECK_SHOW_WINDOW=1` or `FLOWDECK_HIDE_WINDOW=1`. Test launches always draw on the CPU at 1x
in sRGB in a fixed 1536x864 window, CI's size
(`--force-device-scale-factor=1 --force-color-profile=srgb --disable-gpu-rasterization --flowdeck-test-window-size=1536x864`),
so screenshots match on any display. On a screen shorter than 864 px, macOS shrinks a shown
window's height to fit, so screenshots match only from hidden runs there.

## Architecture

Hexagonal (ports and adapters) with an event-driven engine. Declarative UI with one-way data
flow.

### Layers

| Folder          | Holds                                                                                                                                                                                                    | May import                                                                                                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `src/core/`     | Pure logic: flow schema, node registry, validator, compiler, workspace and run readers                                                                                                                   | `core` only                                                                                                              |
| `src/ports/`    | Interfaces only: BlueprintSessions, BuildAgents, BuildProgressStore, ConnectorSource, EventSource, FileSystem, FlowStore, GitState, RunFollower, RunLock, SessionHost, ToolSocket, UsageSource, Worktree | `core`                                                                                                                   |
| `src/adapters/` | Real implementations: tmux, claude-cli, hook-socket, sqlite, git, process, node-fs                                                                                                                       | `core`, `ports`                                                                                                          |
| `src/app/`      | Electron: `main` (composition root, IPC), `engine` (utilityProcess), `preload` (typed bridge), `renderer` (React)                                                                                        | all of the above; the renderer only `core`, and `preload` for types, never `ports`, `adapters`, `main`, `engine` or Node |

`test/` may import any layer. The layer rule is enforced by ESLint (`eslint-plugin-boundaries`,
with `eslint-import-resolver-typescript` so `.js` import paths resolve to `.ts` files; without the
resolver the rule silently passes every import). Never disable it to make an import work; move the
code to the right layer instead.

### Rules

- **No I/O in `core`.** Files, processes, network, time and randomness go through a port.
- **Every port has a fake** in `test/fakes/`. Core logic is tested against fakes, not real tools.
- **Constructor injection, no DI framework.** Classes take their ports in the constructor, for
  example `new ClaudeBuildAgents({ home, sessions, cli, events })`. Real adapters are created only in the
  composition roots, `src/app/main` and `src/app/engine/engine.ts`.
- **One folder per node type** in `src/core/nodes/<type>/`: settings schema, ports, compile,
  execute. A new node type is a new folder; `src/core/nodes/registry.ts` lists them.
- **The zod schema is the single source of truth** for a type, its validation and its settings
  form.
- **Events are append-only.** A run's step states are derived from its `state.json` and
  `events.jsonl`; nothing edits an event. A run or build the user deletes is removed from disk.
- **UI state lives in Zustand stores.** React draws from state; nothing edits the screen by hand.
  Canvas edits are command objects with do and undo.
- **The renderer has no Node access.** `contextIsolation` is on; everything goes through the typed
  preload bridge.
- **Every interactive control has a `data-testid`.**
- **All Flowdeck data lives under `$FLOWDECK_HOME`** (default `~/.flowdeck`): the database,
  builds and the event socket. Builds never write into the repo being worked on.
- **Flowdeck only touches its own tmux sessions**, named `fd-*`.

## Tech stack

TypeScript (strict) on Node 24 LTS (`.nvmrc`) · Electron with Electron Forge and its Vite plugin · React,
React Flow (`@xyflow/react`), Zustand · `@xterm/xterm`, node-pty, tmux · zod · better-sqlite3 with
plain SQL migrations · Vitest · Playwright for Electron · ESLint, Prettier.

Packages: npm, exact versions, lockfile committed. `@electron/rebuild` runs after install so
better-sqlite3 and node-pty match Electron.

## Tests

| Level       | What                                                                 | Runs                        |
| ----------- | -------------------------------------------------------------------- | --------------------------- |
| Unit        | One piece against fakes                                              | `npm test`, seconds, free   |
| Integration | An adapter against the real tool (tmux, git, SQLite)                 | `npm test`                  |
| Live        | Real Claude Code on a throwaway repo; file name ends `.live.test.ts` | Only with `FLOWDECK_LIVE=1` |
| E2E         | The app through Playwright for Electron, in `e2e/`                   | `npx playwright test`       |

- A test that cannot fail is not a test. When adding a check, make it fail once on purpose and
  watch it fail.
- Live tests use the smallest model and the shortest prompt that proves the point.
- Manual tests follow [`.claude/rules/manual-test.md`](.claude/rules/manual-test.md).

## Conventions

- Ticket ids: `FD-NN`, matching the board.
- Branches: `feature/FD-NN-<slug>`, cut from `main`.
- **`main` only changes through a merged PR.** A GitHub ruleset protects it: required checks
  `check` and `e2e`, no direct pushes. Admins can bypass only on a PR, to merge past failing
  checks. An agent merges with `--admin` only when the failing check is proven unrelated to the
  PR (it fails the same way on `main`, or it is a known flake), and says so in the PR body.
- Commit and PR titles: conventional, ending with the ticket id, for example
  `feat(engine): start tmux sessions (FD-03)`.
- Code explains itself: no comments that restate the code, and no ticket ids in code.
- After any ticket that adds or changes a skill, an agent or model-facing text, run the
  `audit-ai-guidelines` skill (`.claude/skills/audit-ai-guidelines/`) and update
  `docs/ai-guidelines-audit.md`.
