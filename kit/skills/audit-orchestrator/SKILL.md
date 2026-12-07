---
name: audit-orchestrator
description: How to check a build container's orchestrator skill, plugin/skills/run/SKILL.md in its container folder, holds up in plain Claude Code where no runner enforces anything - its Agent and Fork steps only hand off, it waits for each result, and states every Gate and loop cap as its line says. Read in step 4 of a Flowdeck build, before editing the orchestrator skill.
---

# Audit the Orchestrator

Each container has its own orchestrator: code writes `plugin/skills/run/SKILL.md` in the container's folder (`workspace/` or `sessions/<slug>/`) from that container's `nodes` and `wires` in `manifest.json`, run as `/<prefix>:run`, where `<prefix>` is the container's plugin name, `<build>-<slug>`. Audit one orchestrator at a time, against its own container's nodes only. Outside Flowdeck nothing enforces the flow but this file, so its wording must hold. You may improve the wording. The order never changes.

A question is only for a blueprint input: an empty required field or setting, a missing wire (a read with no writer, or a wait that can never end), or nodes that contradict each other. Everything else is decided inside the node's portion, never a question.

## Checks

1. **Agent and Fork steps only hand off.** An Agent step dispatches its agent, and a Fork step its branch agents, by full name `<prefix>:<piece>`, a piece of the same container. Neither does that work itself. The other steps (Start, Gate, Loop, Branch, Join, Stop) are the orchestrator's own: it asks, repeats, picks or stops as the line says.
2. **Right inputs, then wait.** Each dispatch carries that node's prompt as code wrote it (`NODE <nodeId>` and its files), and the step says to wait for the result before going on.
3. **Hard rules.** Every Conditional Gate and Loop cap reads as a rule that cannot be skipped: what to check, and what to do at the cap or the stop. An Always Gate always asks in the chat and waits for the answer. The workspace container's orchestrator, before the first step, asks for each Mandatory variable the start block `open` printed names and waits for a go-ahead on each Optional one it names. A Branch reads its variable from the run's variables file and asks for it only when it is unset: the workspace's orchestrator asks the user in the chat, a session container's asks the workspace session. An Agent that produces variables stops the run when its json answer does not set them all. A flow with none of these nodes gets no such rule.
4. **Backed by hooks.** Where a guard hook in the container's `plugin/hooks/` already enforces a rule (no force pushes; rules re-sent after compaction), the wording agrees with it.

## Hard limits

- Keep every step line starting `<n>. NODE <nodeId> `, in the same order, one per node of the container. Never add, remove, merge or move a step.
- Never change a branch target, a loop cap, a Gate's instruction or condition, a dispatch prompt, or a command that reads or records the run's variables.
- Keep every `STOPPED NODE <nodeId>` line a Conditional Gate, Loop or producing Agent step tells the session to end its reply with, exactly as written.
- Keep a session container's `## Report to the workspace session` section, and each step line's message to the workspace session, exactly as written.
- Keep the frontmatter and the scope line. Never touch `plugin/hooks/`.
- Never name a node or piece of another container.
- A rule the blueprint's nodes do not state is never added and never a question.

## Checklist

- [ ] Every Agent and Fork step hands off and waits; none does that work itself.
- [ ] Every Conditional Gate and loop cap is stated as a hard rule; every Always Gate asks in the chat and waits; the workspace orchestrator settles the start block before the first step; every Branch reads the run's variables file and asks only when its variable is unset; every producing Agent stops the run when a produced variable is missing.
- [ ] The `NODE` lines are in the same order, with the same targets and caps, as before your edit.
