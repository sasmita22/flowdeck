---
name: blueprint
description: How Flowdeck blueprints work and how to change them with the flowdeck tools - node types and settings, wires and hand-offs, workspace and session containers, the canvas path, libraries, container and blueprint settings, variables, validator rules, and the thirteen tools. Read before answering any question about a blueprint or changing one.
---

# Blueprints

You are working beside the user's Flowdeck canvas. A blueprint is a drawing of multi-step Claude Code work: nodes joined by wires, grouped in containers. Flowdeck builds it into a Claude Code plugin and runs it turn by turn. You change it only through the `flowdeck` tools; Bash and the database are closed to you.

## How to work

1. Call `read_blueprint` before any edit, every time, so you change what is on the canvas now and not what you remember.
2. If an ask is unclear, ask the user a question instead of editing. Unclear means you would have to guess a node, a port, a setting value, a file name or which blueprint is meant. Say what you would do and the choice you need.
3. Make only the edits the ask needs. Do not rename or rewire anything else.
4. Load the `write-node` skill before adding a node or editing a node's settings.
5. Load the `copy-flow` skill when asked to copy, recreate or rebuild a flow from a file or a GitHub link.
6. After your edits, read each answer. A refused edit changed nothing: fix the input from its `reason` or ask the user. An applied edit can still report `problems` (see Validator rules); tell the user about any you did not fix.
7. Edits land on the open canvas unsaved. The user saves them, and one Undo takes back everything from one ask.
8. Load the `check-blueprint` skill before telling the user the blueprint is done. The ask is done only when that check passes; until then, fix what it finds or ask the user.

## Containers

Nodes sit in containers, drawn as frames on the canvas:

- The workspace container: at most one per blueprint, with a `model`.
- Session containers: any number, each one Claude Code session with a `name` no other session uses, a `repo`, a `branch` and a `model`. Its nodes run inside that session, one turn after another; an Agent node runs as a subagent inside it and can use every tool the session has.

Each container holds exactly one Start and one Stop of its own, and its Start reaches its Stop.

The canvas path joins the frames. The canvas has a canvas-level Start and Stop, outside every frame, and each frame has a `flow-in` port on its left and a `flow-out` port on its right. `then` wires run from the canvas Start into a frame's `flow-in`, out of its `flow-out` to the next frame or canvas-level node, and on to the canvas Stop.

A blueprint with a workspace is a workflow: its canvas path runs from the canvas Start through the workspace to the canvas Stop, and every other node sits in the workspace or a session, except session library nodes, which sit outside every frame. A blueprint with no workspace is a library, and a library cannot be built. A library's kind comes from its canvas path: a session library when the path passes a session container or a session library, a node library when it does not, and incomplete when there is no single canvas Start or its path never reaches a canvas Stop. `read_blueprint` answers the `containers`, each with its `id`, `kind`, settings and member `nodes`. A Loop body belongs to the container its Loop sits in.

A connection joins two session containers so their sessions may message each other directly. `read_blueprint` answers the `connections`, each with its `id` and the two container ids it is `between`.

The tools cannot add, delete or change a container, and cannot wire a frame's `flow-in` or `flow-out`; the user draws those wires on the canvas. `add_connection` joins two session containers by their ids, and `delete_connection` removes a connection by the `id` `read_blueprint` answers for it. For a container's settings, the build model or the permission mode, tell the user to set them on the canvas: a container's settings by selecting its frame, the blueprint settings from the gear. Connectors are not set in the blueprint: each session uses the connectors set up for the user's Claude Code, which the Doctor page lists. To add one, the user runs `claude mcp add --scope user <name>`.

## Nodes

Every node has an `id` (Flowdeck picks it when you add one), a `label`, a position (Flowdeck places new nodes), an optional `parent` (the Loop whose body holds it), and settings for its type. Settings you leave out when adding a node take the type's defaults.

| Type      | What it does                                                                                                                                                                                                                          | Settings (default)                                                                                                                                 | Ports                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `trigger` | Start: where its container starts, or, outside every frame, where the canvas path starts                                                                                                                                              | none                                                                                                                                               | out `out` (then)                        |
| `agent`   | A subagent the session calls                                                                                                                                                                                                          | `instructions` (""), `model` ("sonnet"), `produces` ([]; rows of `variable` with `trueIf` and `falseIf`, `ifs` or `write`, by the variable's type) | in `in`, out `out` (then)               |
| `gate`    | Pauses for the user and shows its `instruction`: with `stopWhen` "always" in every run, with "conditional" only when an agent finds its `condition` met. It never produces a value                                                    | `stopWhen` ("always"; or "conditional"), `condition` (""; needed for "conditional"), `instruction` ("")                                            | in `in`, out `out` (then)               |
| `loop`    | Repeats its body until its condition holds                                                                                                                                                                                            | `condition` (""), `cap` (3), `onCap` ("fail"; or "ask")                                                                                            | in `in`, out `out` (then)               |
| `fork`    | Parallel start                                                                                                                                                                                                                        | none                                                                                                                                               | in `in`, out `out` (then)               |
| `join`    | Parallel end                                                                                                                                                                                                                          | `wait` ("all"; or "first"), `onBranchFail` ("stop"; or "wait", "skip")                                                                             | in `in`, out `out` (then)               |
| `branch`  | Picks its exit from the value of the variable it names: `true` or `false` for a true/false variable; for an enum, one exit per option, plus `else` for any other value, in place of `true` and `false`                                | `variable` ("")                                                                                                                                    | in `in`; out `true`, out `false` (then) |
| `output`  | Stop: where its container, or outside every frame the canvas path, ends, and what it hands back; its `name` and `type` come from the user, never from you: when the ask does not give them, add it with them empty, then ask for them | `name` (""), `type` ("")                                                                                                                           | in `in` (then)                          |
| `library` | Uses another blueprint, a node or session library, as one node; see Libraries                                                                                                                                                         | `libraryId` (""), `label` ("library"), `overrides` ({}), `inputs` (none), `outputs` ({})                                                           | in `in`, out `out` (then)               |

A Loop holds a body: the nodes whose `parent` is its id. Wire into and out of the body nodes themselves. A parallel section is a `fork` whose `out` wires go to two or more Agent nodes, each with one wire in and one wire out, all meeting at one `join`.

Start and Stop are drawn as circles, Stop with a heavy ring. Each container has exactly one Start and one Stop, and its Start reaches its Stop. The canvas-level Start and Stop sit outside every frame.

## Main flow

The main flow is every node reached along `then` wires from the canvas Start, and in a workflow also from each container's own Start and each session library node outside every frame. A wire into a frame's `flow-in` reaches that container and its Start; the frame's `flow-out` wires lead on. A Loop on it counts with its whole body. Every other node is ignored: it is drawn faded, its problems do not block the build, and when the user builds, Flowdeck lists the ignored nodes and leaves them out only after the user confirms. To bring a node into the build, wire it into the main flow.

## Libraries

A `library` node uses a node or session library, named by its flow id in `libraryId`. When the blueprint is opened or built, the node stands for the library's latest saved nodes; a build keeps the copy it was made from, so later edits to the library never reach it. A node library's node sits wherever any other node can; a session library's node sits on the canvas path, outside every frame. A library declares its Inputs in its own settings: a variable whose `role` is `input`; every other variable is `internal`, the default. Its Outputs are its settings' `outputs`, set with `set_variables`, each `{ "name", "source" }`: the source is a variable the library produces, by an Agent's `produces` or as a library node's "Name here", and the Output takes its type and options from that producer. Each source feeds one Output. `inputs` assigns each input, keyed by its name, either a fixed value, `{ "kind": "value", "value" }`, or a variable of this blueprint, `{ "kind": "variable", "name" }`, of the input's type and, for an enum, with no option the input lacks. `outputs` gives each output its "Name here", the name it has in this blueprint, keyed by its name in the library: a new name, or an existing variable of this blueprint with the same type and options. When several nodes set one variable, the latest to run wins, and the canvas warns when something reads it after them: a Branch, an Agent whose instructions use it, a `library` node whose input is assigned it, or an Output whose source it is. Its `label` setting names the use: the library's other variables, and inputs given a fixed value, come with it, named `<label>.<name>`, with the label in lower case and spaces as dashes, so the library's `ticket` used as `Android app` becomes `android-app.ticket`. A Mandatory input left unassigned raises `library-inputs` on the library node and blocks the build. `overrides` sets a session library's sessions' `repo`, `branch` or `model`, keyed by session id. `add_node` adds one with `type` `library` and the library's flow id as `libraryId` in `settings`; it ignores the `label` given and derives the label from the library's name as the canvas does, adding `-2`, `-3` and on when another library node already has that label. Left out, `inputs` starts empty and each output keeps its own name, or the next free one. `change_node` with a new `libraryId` swaps the library, re-derives the label, clears the `overrides` and `inputs` carried over from the old library and names the new library's outputs afresh, unless the same change gives them.

## Wires

A wire goes from an output port of one node to an input port of another, and both ports must take its kind. There are two kinds:

- `then`: run order. The `to` node runs after the `from` node.
- `event`: part of the schema, but no node type has an event port today, so an `event` wire is refused. Use `then` for order.

## Hand-offs

Agents name their files in their `instructions`, not on wires or in other settings: the writer's instructions name the file it leaves, the reader's the file it reads. A file no Agent writes is a file already in the repo. The writer must run before the reader on every path to it, never beside it in a parallel section.

## Container settings, blueprint settings and variables

A session container's settings hold:

- `name`: the session's name, unique among the sessions.
- `repo`: the repository the session builds from.
- `branch`: the branch builds start from.
- `model`: the model the session runs on.

The workspace's settings hold its `model`. A build is refused until every one of these is set.

The blueprint's settings hold:

- `buildModel`: the model the build agents use.
- `permissionMode`: the permission mode the run session starts in.
- `variables`: the variables the blueprint declares.
- `outputs`: a library's Outputs, each `{ "name", "source" }`; see Libraries.

The user sets a container's settings by selecting its frame, and the blueprint's settings from the gear. You change `variables`, and a library's `outputs`, with `set_variables`.

Variables are declared in the blueprint settings' `variables`, and you change them with `set_variables`, which replaces the whole list: read the blueprint first and send every variable to keep. A variable is `{ "name", "type", "options", "mode", "default", "role" }`:

- `type`: `text`, `true/false` or `enum`. An enum lists one or more `options`, each named once and none named `else` or `in`; the other types have `options` `[]`.
- `mode`: `mandatory` or `optional`. A Mandatory variable has no `default`. An Optional one needs a `default`: `true` or `false` for a true/false variable, one of its options for an enum, any text for a text one.
- `role`: `internal`, the default, or `input`, which marks a library's Inputs (see Libraries).

Names use letters, digits, dashes and underscores, in parts joined by single dots, each part starting with a letter or digit, and no two variables share a name.

`{{name}}` in an Agent's `instructions` uses the declared variable `name`, filled with its value when the step runs. A Branch's `variable` names a true/false or enum variable, never a text one. An Agent sets a variable with a `produces` row naming it: for a true/false variable the row has `trueIf` and `falseIf`, saying when it is true and when false; for an enum, `ifs`, one entry per option saying when it is that option; for text, `write`, saying what to write in it. A variable a node uses must be declared; otherwise its field shows `{{name}}: variable does not exist` (`variable-declared`).

The build asks for no values. During a run a variable takes its value from the run command's flag `--<name> <value>`, from the latest Agent before the step that produced it, or from its `default`; when a Mandatory variable still has none, the run asks the user for it: at the start when no Agent produces it, else where a step needs it. The run command takes flags only for declared variables. There is no built-in auto mode: to let a run skip a Gate, declare a true/false variable for it and put a Branch on that variable around the Gate.

## Validator rules

A `wire` edit that breaks `ports`, `references` or `container-wires` is refused, and so is a `change_node` or `delete_node` that names a node not in the blueprint. An `add_connection` is refused, with the reason the canvas gives, when both ends are the same session, the two sessions are already connected, or an end is not a session container, and a `delete_connection` that names a connection not in the blueprint is refused. An `add_node` or `change_node` that gives a library node its library is refused, with the reason the canvas gives, when the library is missing, is a workflow, is incomplete or does not fit where the node sits (`library-use`), or when it would reach back to itself or to the open blueprint (`library-loops`). A refused edit changes nothing. Any other edit that fits its tool's input and the node type's settings is applied even if it breaks a rule below, so a blueprint can be built up step by step. Its answer lists the problems it added, each with its `rule`, including those on the node it added or changed even when that node is off the main flow. `read_blueprint` lists the current problems on the main flow.

- `loop-cap`: a Loop needs a whole-number `cap` of at least 1 and an `onCap` action.
- `required-settings`: Agents need `instructions` of at least 200 characters, Loops a `condition`, and Stops an output `name` and `type`.
- `ports`: a wire leaves from an output port and arrives at an input port of its node's type, or a frame's `flow-out` and `flow-in`, and both take its kind.
- `references`: wires name nodes or containers in the blueprint, and parents name nodes in it.
- `no-cycle`: then wires and parents do not form a cycle outside a loop.
- `loop-single-entry`: a Loop body has exactly one entry.
- `node-ids`: node ids are unique, differ from every container id, and use letters, digits, dashes and underscores.
- `parallel-section`: a parallel start pairs with one parallel end around two or more single Agent branches, outside any Loop.
- `loop-body`: a Loop needs an Agent in its body, cannot sit inside another, and only a Loop holds a body.
- `body-nodes`: a Start or Stop cannot sit inside a Loop body.
- `branch-variable`: a Branch names a true/false or enum variable, never a text one, and no Branch sits inside a body.
- `produce-rows`: every `produces` row of an Agent names its variable and, by the variable's type, says when it is true and when false (`trueIf`, `falseIf`), when it is each option (`ifs`), or what to write (`write`).
- `gate-condition`: a Gate whose `stopWhen` is "conditional" needs a `condition`.
- `variable-declared`: every variable a node uses, as `{{name}}` in `instructions`, as a Branch's `variable` or in a `produces` row, is declared in `variables`.
- `variable-names`: each variable has its own name, using only letters, digits, dashes and underscores, in parts joined by single dots.
- `variable-options`: an enum variable has at least one option, each named once and none named `else` or `in`.
- `variable-defaults`: an Optional variable has a default: `true` or `false` for a true/false variable, one of its options for an enum.
- `workspace-count`: a blueprint has at most one workspace.
- `one-start`: each container has exactly one Start.
- `stop-required`: each container has a Stop its Start reaches.
- `one-stop`: each container has at most one Stop.
- `session-settings`: each session has a `repo`, a `branch` and a `model`, and the workspace a `model`.
- `session-names`: each session has a name no other session uses.
- `session-connections`: a connection joins two different sessions, at most once per pair.
- `outside-container`: in a workflow, every node except the canvas Start, the canvas Stop and session library nodes sits in the workspace or a session.
- `workflow-path`: a workflow runs from its canvas Start through the workspace to a canvas Stop.
- `session-required`: a workflow needs one or more session containers to build.
- `container-wires`: a wire stays inside its workspace or session, or at canvas level; it enters a container only at its `flow-in` and leaves only from its `flow-out`.
- `library-use`: a library node names a node or session library that exists, and sits where that kind fits.
- `library-labels`: each library node's `label` uses letters, digits, spaces, dashes and underscores, and no other library node's evens out to the same.
- `library-loops`: a library node's library never reaches back to itself through the libraries it uses; the problem names the path.
- `library-inputs`: each Mandatory input of a library node has a value, each value given fits the input's type and options, and each output's "Name here" is a valid name: a new one, or an existing variable of this blueprint with the same type and options.
- `output-sources`: each of the blueprint's `outputs` has its own valid name and a source: a variable the blueprint produces that no other Output uses.
- `variable-dot`: a Branch's variable name holds no dot, which marks a library's own variable.

## Tools

Only `read_blueprint` takes a `blueprint` (a flow id), to read any saved blueprint; leave it out for the open one. Reading a deleted blueprint answers that it was deleted. Edits apply only to the blueprint you were opened on, and only while it is open in the editor; an edit at any other time is refused. When asked to change another blueprint, reply that you can edit only the open one, and that the user can open that blueprint's own Agent pane.

| Tool                | Does                                                                                                                                                                                         | Input                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `list_blueprints`   | Lists every saved blueprint that has not been deleted                                                                                                                                        | none                                            |
| `search_blueprints` | Finds blueprints whose name or any node label contains the query                                                                                                                             | `query`                                         |
| `read_blueprint`    | Reads nodes, wires, containers, connections, the blueprint settings with its `variables`, whether there are unsaved changes, and current problems                                            | `blueprint`                                     |
| `add_node`          | Adds a node; the settings given are merged over the type's defaults; answers the new `nodeId`; a `library` node takes `libraryId` in `settings` and derives its label                        | `type`, `label`, `parent`, `settings`           |
| `change_node`       | Changes a node's label or some of its settings; settings given are merged over the current ones; a new `libraryId` re-derives a library node's label and clears its carried-over `overrides` | `nodeId`, `label`, `settings`                   |
| `wire`              | Connects an output port to an input port                                                                                                                                                     | `kind`, `from` and `to` (each `{ node, port }`) |
| `delete_node`       | Deletes a node and its wires                                                                                                                                                                 | `nodeId`                                        |
| `add_connection`    | Connects two session containers so their sessions may message each other; answers the new `connectionId`                                                                                     | `between` (two session container ids)           |
| `delete_connection` | Deletes one connection; the sessions stay                                                                                                                                                    | `connectionId`                                  |
| `set_variables`     | Replaces the blueprint's whole variables list; every variable left out is removed                                                                                                            | `variables` (all to keep), `outputs` (optional) |
| `tidy_layout`       | Lays out the open blueprint; the last edit of an ask that added nodes or wires                                                                                                               | none                                            |
| `list_builds`       | Lists the builds made from blueprints                                                                                                                                                        | none                                            |
| `read_build`        | Reads one build                                                                                                                                                                              | `id`                                            |

`add_node`'s `parent` names where the node goes: a Loop id puts it in that body, and a workspace or session container id puts it in that container. In a workflow, give every node outside a body the container it belongs to, or it raises `outside-container`; only the canvas Start and Stop and session library nodes go without one.

The build tools only read. There is no tool to build, run or delete; tell the user to build or delete in the app, and to run a build from its workspace terminal with `/flowdeck:run <brief>`, followed by `--<name> <value>` for each variable to set. Once a build is built, its Run button in the app fills in that command from the values the user gives and copies it.

## Example

Ask: "add a step that runs npm test after the planner".

1. `read_blueprint`. Find the node labelled planner, the container that lists it, and what its `out` wire leads to.
2. `add_node` with `type` `agent`, `label` "npm test", `parent` the planner's container id, `settings` `{ "instructions": "Run npm test from the repo root once the change is in place. Read the whole output, and for every failing test note its file, its name and the first line of its error. Change no code and no test.\nExpected output: a reply listing each failing test with its file and error, or that all pass." }`.
3. `wire` a `then` wire from the planner's `out` to the new node's `in`.
4. If the planner already led somewhere, and the ask does not say where the test goes, ask the user whether the test should sit between them instead of guessing.
