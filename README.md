# pi-orchestrator

A plan/approval/execute/review state machine for one Pi session. Plan state is stored in a version-1 session-scoped Durable document; persisted sessions use SQLite, while `--no-session` uses memory. Plan mode enables only read-oriented tools; an explicit `/orchestrator approve` confirmation is required before execution tools are enabled.

## Install

```sh
cd ~/Work/pi-extension/pi-orchestrator && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-orchestrator
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. Ask the model to use `orchestrator_plan` with a goal, ordered steps, files, verification commands, and replan conditions. Review it with `/orchestrator status`, then run `/orchestrator approve`. During execution, the model marks the active step done with `orchestrator_review` and verification evidence, records a replan finding, or finishes once all steps are done. `/orchestrator on|off|status|models|approve|planner|executor` controls the mode.

When installed with teamwork or swarm, the approved-only `orchestrator_dispatch` tool invokes either package through Pi's normal tool permission hooks. A review result also names available dispatch tools. Teamwork workflows a plan dispatched are cancelled, and swarm workers it added are stopped, when it loses approval (replan, `/orchestrator off`, finish, a new plan, or a restart), through the cancel contracts pi-teamwork and pi-swarm publish on `globalThis` (`Symbol.for("pi-teamwork.host")`, `Symbol.for("pi-swarm.host")`); when one is missing or fails, the user is told which workflow or worker ids may still run. `/orchestrator planner provider/id [thinking]` and `/orchestrator executor provider/id [thinking]` pick a model, and optionally a thinking level, for each phase (`off` clears one): the session runs on the planner while planning and on the executor once a plan is approved; a replan goes back to the planner. The session's own model and thinking level come back when the mode ends (`/orchestrator off` or a finished plan). A phase whose role is unset runs on the session's own model, so an approved plan with only a planner set executes on the model the session had before planning. A model that is missing or has no credentials leaves the session on its model, with a warning. `/orchestrator models` shows both roles.

## Safety boundary

Plan mode disables Pi's built-in bash/edit/write tools and filters tool calls; keep third-party write-capable tools disabled too. The approval gate is an execution-mode permission boundary, not a sandbox: approved execution commands still require normal review. Plans and evidence are model-authored session data. Persisted SQLite state is stored in the Pi session directory with owner-only permissions, and a second process cannot open the same session database concurrently. In-memory Pi sessions use in-memory Durable storage and do not survive process exit. Run checks with `node --experimental-strip-types --test orchestrator-utils.test.ts durable-runtime.test.ts`.
