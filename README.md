# pi-orchestrator

A plan/execute/review state machine for one Pi session, with a planner model and an executor model. Plan state is stored in a version-1 session-scoped Durable document; persisted sessions use SQLite, while `--no-session` uses memory. Plan mode enables only read-oriented tools. By default a plan is approved as soon as the model records it: execution tools come back and the session switches to the executor model for the next model call. With auto-approval off, an explicit `/orchestrator approve` confirmation is required instead.

## Install

```sh
cd ~/Work/pi-extension/pi-orchestrator && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-orchestrator
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. Ask the model to use `orchestrator_plan` with a goal, ordered steps, files, verification commands, and replan conditions. With auto-approval on it runs at once; otherwise review it with `/orchestrator status`, then run `/orchestrator approve`. During execution, the model marks the active step done with `orchestrator_review` and verification evidence, records a replan finding, or finishes once all steps are done. `/orchestrator on|off|status|models|approve|planner|executor|auto on|off|default on|off` controls the mode.

## Config

Roles and auto-approval are global, in `<agent dir>/pi-orchestrator.json` (`~/.pi/agent/pi-orchestrator.json` by default), and apply to every session:

```json
{ "autoApprove": true, "planner": { "model": "anthropic/claude-opus-5-5", "thinking": "high" }, "executor": { "model": "anthropic/claude-sonnet-5-5" } }
```

A missing file means auto-approval on and no roles. In interactive Pi, `/orchestrator models` opens one screen with the planner, the executor, each one's thinking level, and auto-approval, and whether new sessions start on: Enter on a role opens a searchable list of the models that have credentials, Enter on the other rows cycles their values, and each change is saved at once. Outside the TUI it prints them. `/orchestrator planner|executor provider/id [thinking]`, `off`, `/orchestrator auto on|off`, and `/orchestrator default on|off` write the same file. With `"enabled": true`, a session that has no saved orchestrator state starts in plan mode in interactive Pi; a session with saved state keeps it, and `pi -p` and RPC runs never start on. A file that does not parse turns auto-approval and the roles off, is reported, and is not overwritten by the commands until fixed.

When installed with teamwork or swarm, the approved-only `orchestrator_dispatch` tool invokes either package through Pi's normal tool permission hooks. A review result also names available dispatch tools. Teamwork workflows started and swarm workers added during an approved plan (whether through `orchestrator_dispatch` or directly) are cancelled or stopped when the plan loses approval (replan, `/orchestrator off`, finish, a new plan, or a restart), through the cancel contracts pi-teamwork and pi-swarm publish on `globalThis` (`Symbol.for("pi-teamwork.host")`, `Symbol.for("pi-swarm.host")`); when one is missing or fails, the user is told which workflow or worker ids may still run. The session runs on the planner while planning and on the executor once a plan is approved; a replan goes back to the planner, and with auto-approval the revised plan runs once recorded. Approval does not survive a restart or reload, except with auto-approval: an approved plan then resumes at its running step on the executor. The session's own model and thinking level come back when the mode ends (`/orchestrator off` or a finished plan). A phase whose role is unset runs on the session's own model, so an approved plan with only a planner set executes on the model the session had before planning. A model that is missing or has no credentials leaves the session on its model, with a warning.

## Safety boundary

Plan mode keeps only the session's read-only tools active and blocks calls to any other: Pi's `read`, `grep`, `find` and `ls`, a fixed list of search, web and recall tools from common extensions (such as `ffgrep`, `fffind`, `websearch`), and any tool whose author set the `readOnlyHint` annotation, which Pi does not verify. Approval brings back every tool the session had before plan mode. The approval gate is an execution-mode permission boundary, not a sandbox: approved execution commands still require normal review. With auto-approval on (the default) there is no human gate between a plan and its execution: only the session's tool permission hooks, such as pi-guards, stand between the executor and a risky command. Turn it off with `/orchestrator auto off` when every plan should be reviewed first. Plans and evidence are model-authored session data. Persisted SQLite state is stored in the Pi session directory with owner-only permissions, and a second process cannot open the same session database concurrently; a lock left by a process that has exited is reclaimed on the next open. A tool call or command that first opens the runtime while the session shuts down fails with `Durable runtime closed while opening`, instead of reopening it. In-memory Pi sessions use in-memory Durable storage and do not survive process exit. Run checks with `npm test`.
