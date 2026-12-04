# pi-orchestrator

A plan/execute/review state machine for one Pi session, with a planner model and an executor model, each in its own conversation. Plan state is stored in a version-1 session-scoped Durable document; persisted sessions use SQLite, while `--no-session` uses memory. By default a plan is approved as soon as the model records it and the executor starts on the executor model. With auto-approval off, an explicit `/orchestrator approve` confirmation is required instead.

## Install

```sh
cd ~/Work/pi-extension/pi-orchestrator && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-orchestrator
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. Ask the model to use `orchestrator_plan` with a goal, ordered steps, files, verification commands, and replan conditions. With auto-approval on it runs at once; otherwise review it with `/orchestrator status`, then run `/orchestrator approve`. The executor marks each step done with verification evidence; the planner reviews the result. `/orchestrator on|off|status|log|models|approve|planner|executor|auto on|off|default on|off` controls the mode.

## Config

Roles and auto-approval are global, in `<agent dir>/pi-orchestrator.json` (`~/.pi/agent/pi-orchestrator.json` by default), and apply to every session:

```json
{ "autoApprove": true, "planner": { "model": "anthropic/claude-opus-5-5", "thinking": "high" }, "executor": { "model": "anthropic/claude-sonnet-5-5" } }
```

A missing file means auto-approval on and no roles. In interactive Pi, `/orchestrator models` opens one screen with the planner, the executor, each one's thinking level, and auto-approval, and whether new sessions start on: Enter on a role opens a searchable list of the models that have credentials, Enter on the other rows cycles their values, and each change is saved at once. Outside the TUI it prints them. `/orchestrator planner|executor provider/id [thinking]`, `off`, `/orchestrator auto on|off`, and `/orchestrator default on|off` write the same file. With `"enabled": true`, a session that has no saved orchestrator state starts in plan mode in interactive Pi; a session with saved state keeps it, and `pi -p` and RPC runs never start on. A file that does not parse turns auto-approval and the roles off, is reported, and is not overwritten by the commands until fixed.

The session Pi shows is always the planner: approval never changes its model, tools or prompt, so the prompt cache survives every phase. Approval starts the executor, a conversation of its own in the orchestrator's durable runtime, on the executor model with the tools a swarm worker has (coding, search, MCP, codemode) and the pi-guards gate. The executor records each verified step with its own `orchestrator_step` tool; the session shows the checklist and a short line per step, and `/orchestrator log [limit] [before]` shows the executor's transcript. A message the user sends meanwhile does not stop the executor: the planner answers, and passes what matters on with `orchestrator_message`, which steers the executor mid-run. The executor can ask the planner with `orchestrator_step(ask)` and ends its turn; the question reaches the planner as an `[executor question]` message, the plan stays approved, and the planner's `orchestrator_message` starts the executor again. The last step, a replan request, or the executor stopping with steps left sends the planner a `[plan review]` message. The planner then calls `orchestrator_review`: `resume` sends the executor back to work, `finish` ends the plan after the last step (and plan mode, unless `"enabled": true` keeps it on), `replan` stops the executor. A risky executor command waits for `/guards-approve orchestrator:N`. The system prompt section is the same in every phase, and a message after the conversation so far names the phase when it changes (and again after a compaction). The steps are listed above the editor while the mode is on.

A replan, `/orchestrator off`, finish or a new plan stops the executor. Without auto-approval a restart revokes approval and stops it; with auto-approval the executor carries on from its saved conversation. The planner model applies while the mode is on and the session's own model and thinking level come back when it ends. A model that is missing or has no credentials leaves the session on its model, with a warning.

## Two sessions, and what they cost

The planner is the Pi session; the executor is a second conversation in the same durable runtime, with its own model, prompt and context. Nothing about the planner changes when a plan starts, so its cached prompt prefix stays valid. The price: the executor starts from the plan text alone and does not see the planner's conversation (put what it needs in the steps), each side pays for its own context, and the executor's edits reach the planner only through its step evidence and /orchestrator log. The executor keeps running while the user talks to the planner; both work in the same directory, so the planner does not edit files while a plan runs. The executor's step handler is one per Pi process.

## Safety boundary

No tool is hidden or blocked in any phase: the phase tells the model what it may do, and nothing but the session's own tool permission hooks, such as pi-guards, stops a call. Plan mode adds `orchestrator_plan` and `orchestrator_review` to the active tools and `/orchestrator off` takes `orchestrator_review` away again; no other tool is changed. The approval gate is an execution-mode permission boundary, not a sandbox: approved execution commands still require normal review. With auto-approval on (the default) there is no human gate between a plan and its execution: only the session's tool permission hooks, such as pi-guards, stand between the executor and a risky command. Turn it off with `/orchestrator auto off` when every plan should be reviewed first. Plans and evidence are model-authored session data. Persisted SQLite state is stored in the Pi session directory with owner-only permissions, and a second process cannot open the same session database concurrently; a lock left by a process that has exited is reclaimed on the next open. A tool call or command that first opens the runtime while the session shuts down fails with `Durable runtime closed while opening`, instead of reopening it. In-memory Pi sessions use in-memory Durable storage and do not survive process exit. Run checks with `npm test`.
