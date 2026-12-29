# pi-orchestrator reference

For people who already use pi-orchestrator and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Commands](#commands)
- [Settings](#settings)
- [How a plan runs](#how-a-plan-runs)
- [Work for several workers](#work-for-several-workers)
- [Reviewing a plan](#reviewing-a-plan)
- [Working with an executor](#working-with-an-executor)
- [When the executor's model fails](#when-the-executors-model-fails)
- [Moving around with /tree](#moving-around-with-tree)
- [Closing and reopening Pi](#closing-and-reopening-pi)
- [Goal mode](#goal-mode)
- [What is blocked, and what is not](#what-is-blocked-and-what-is-not)
- [Limits and storage](#limits-and-storage)
- [Working on pi-orchestrator](#working-on-pi-orchestrator)

## Words used here

- **Plan mode**: while it is on, Pi records a plan for every change that it or one executor makes, even a small one. Questions need no plan, and neither does work Pi hands to [several workers](#work-for-several-workers).
- **Planner**: your own Pi session. It writes the plan and reviews the result, on the model you chose for the session.
- **Executor**: a separate agent that carries out the plan, in its own conversation and on its own model.
- **Direct plan**: a plan your session carries out itself, because no other model is set for the executor.
- **Replan**: throwing the plan away, because something it relied on is not true.

## Commands

| Command | Effect |
| --- | --- |
| `/orchestrator on`, `off` | Turns plan mode on or off; `off` also stops the executor |
| `/orchestrator status`, or no word | Shows the plan, its progress and the latest run records |
| `/orchestrator review` | Opens the plan |
| `/orchestrator approve` | Shows the plan and asks whether to run it |
| `/orchestrator models` | Opens the settings |
| `/orchestrator executor <provider/model> [thinking]` | Sets the executor; `off` removes it |
| `/orchestrator auto on`, `off` | Runs plans at once, or waits for your approval |
| `/orchestrator default on`, `off` | Starts new sessions in plan mode, or not |
| `/orchestrator log [count] [before]` | Shows the executor's latest entries: 40 unless set, 200 at most |
| `/orchestrator log entry <number>` | Shows one entry in full |
| `/grill-me [task]` | Asks Pi to agree on the requirements with you first |
| `/goal <task>`, `/goal status`, `/goal off` | Starts, shows or ends goal mode |

Pi can also record a plan while plan mode is off. That turns plan mode on.

## Settings

The settings apply to every session. They are in `~/.pi/agent/pi-orchestrator.json`:

```json
{
  "autoApprove": true,
  "enabled": false,
  "executor": { "model": "anthropic/claude-sonnet-5-5", "thinking": "medium" }
}
```

| Setting | Meaning | Default |
| --- | --- | --- |
| `autoApprove` | Run a plan as soon as it is written | `true` |
| `enabled` | Start new sessions in plan mode, and keep it on after a plan | `false` |
| `executor` | Model and thinking level of the executor | none |

`enabled` works only in interactive Pi and only for a session with no saved plan state. If the file has a mistake in it, plans wait for approval, no executor is used, and Pi tells you. The commands do not overwrite the file until you fix it.

The planner may choose another model, thinking level or set of tools for one plan. It can also ask for a **level**: easy, medium or hard. [pi-utils](https://github.com/minhtri2710/pi-utils) keeps the models of each level in presets: the least busy one of the active preset is used, or one of the next preset while all of those are out of quota or not signed in. Without pi-utils a level is ignored.

The executor's model is the first of these that is set: the one named in the plan, one from the level, your `executor` setting, the session's model.

## How a plan runs

1. **Plan.** Pi reads the code and records a goal with 1 to 30 steps.
2. **Approve.** You approve it, or it starts by itself when `autoApprove` is on.
3. **Work.** One step runs at a time. A step is marked done with evidence, such as the command that was run and its result.
4. **Review.** With an executor, the planner checks the result against your goal and then finishes the plan, sends the executor back, or replans.

Each step can hold:

- **the task**: the problem and what must be true at the end;
- **files**: where to start looking, not a limit;
- **verify**: the checks that prove it;
- **replan if**: findings that make the plan wrong.

A direct plan has no review, because the same model would review itself. It ends with the last step.

When a plan ends, plan mode turns off unless `enabled` is on.

A plan is direct when no executor is set, or when the executor has the same model and thinking level as your session. This is decided at the first approval and kept.

## Work for several workers

With [pi-teamwork](https://github.com/minhtri2710/pi-teamwork), [pi-workflow](https://github.com/minhtri2710/pi-workflow) or [pi-swarm](https://github.com/minhtri2710/pi-swarm) installed, Pi hands work to them when you ask for several workers, for parallel work, or for one of them by name. It may also choose them for work that splits into several independent tasks, and it gives further work to swarm workers the session already has. One change with ordered steps stays a plan.

It does not write a plan first. Work you asked for does not wait for your approval, even with `/orchestrator auto off`. With `auto off`, Pi is asked to get your yes before it starts workers you did not ask for; nothing enforces that.

While an executor works, or its work is in review, Pi cannot start workers, because they would work in the same folder. This includes workers that only read, resuming a teamwork project and proposing a swarm plan. They start once the plan is closed. Pi can still read the swarm board, post to it and stop workers.

The other way round is only a request: while workers run, Pi is asked not to give the files they work on to a plan or to another worker.

## Reviewing a plan

![The review screen with a plan of four steps](images/review.png)

| Key | Effect |
| --- | --- |
| `↑` `↓` | Select a step |
| `pageUp`, `pageDown` | Scroll |
| `d` | Switch between the step and the changes in your folder (`git diff` and new files) |
| `n` | Write a note on the step; `enter` saves, an empty note removes it, `escape` drops the edit |
| `s` | Send all notes to the planner |
| `a`, then `y` | Approve the plan and run it |
| `escape` | Close |

These are Pi's default keys; moving, paging and closing follow your own key settings.

Notes stay when you close the screen. They go away once sent, with a new plan, or when Pi restarts. If the plan changed while the screen was open, it is not approved and no notes are sent.

The screen needs interactive Pi. Elsewhere, use `/orchestrator status`. Approving also needs a way to ask you, so `pi -p` cannot approve a plan.

## Working with an executor

The executor has the plan and your project rules (`AGENTS.md` or `CLAUDE.md`), but not your conversation. It works in the same folder as you.

You can keep talking to Pi meanwhile. The planner cannot edit files while the executor works; it passes your wishes on.

- **It has a question.** The executor asks the planner and waits. The planner answers, or asks you.
- **It finds the plan is wrong.** It asks for a replan. The plan is thrown away, and the planner writes a new one, hands the work to workers, or stops.
- **It stops early.** The planner gets the plan back, sees why, and can send the executor on.

A line under the progress list shows its last tool call and how long ago it did something.

For the review, the planner sees the executor's evidence for every finished step (the latest whole, each earlier one up to 2000 characters, saying before a cut one how long it was) and also a list of what it really ran: up to 14 of its latest commands and file changes, read from its conversation. A command it started with pi-background shows its exit status once the executor waited for it or read its log with a direct tool call, and `started` otherwise.

Unless the plan limits its tools, the executor can read, change and search files, run commands, and use the MCP servers in `~/.pi/agent/mcp.json`. It has code mode when Pi's `defaultTools` setting turns it on. With [pi-guards](https://github.com/minhtri2710/pi-guards) installed, its risky commands wait for your answer.

## When the executor's model fails

Pi first retries on the same model. If a temporary error remains, such as a rate limit, a used-up quota or a server error, the executor moves to another model of the levels that list its model, the active preset's before a borrowed one. It keeps its conversation and the finished steps, and you see a notice.

A bad request or a sign-in error does not switch models. If no model is left, or the model is in no level, the plan goes back to the planner with the reason.

A direct plan runs in your session, so its model is not switched here. pi-utils can do that.

## Moving around with /tree

A plan belongs to the session, and what it hands back belongs to the branch it was launched on: approving a plan on a branch launches it there.

- On another branch, Pi is not told about the plan. While it runs or awaits review, Pi cannot record a new plan there, decide on it or use edit and write. `/orchestrator off` ends it.
- A review, a question or a replan request made meanwhile waits and is saved with the session. You are told once, the status line counts it, and `/orchestrator status` shows it.
- Back on the launch branch it is delivered once, which may start a turn by itself. It counts as delivered when the session holds it, so one still queued in a turn when Pi quits comes again on reopening. One that Esc dropped from the queue comes after the next turn that ends normally; one that Pi put off and never ran shows as not in the session yet and comes on reopening. If two branches both contain the launch, the one you are on first gets it.
- A step's progress note made while you are elsewhere is not sent; the plan and the review still show it.

## Closing and reopening Pi

The plan and its progress are saved with the session. Pi records which executor owns a plan at the same time it starts that executor, before announcing it.

- With `autoApprove` on, a running executor carries on when you open the session again.
- With `autoApprove` off, the executor stops and the plan needs your approval again. Finished steps stay finished.

A `/reload` keeps the executor running. A step it records while pi-orchestrator is reloading waits and is applied once pi-orchestrator is loaded again. If pi-orchestrator is not loaded again within a minute, because the reload turned it off or took that long, the executor is stopped and the session lock released. When pi-orchestrator loads again you are told if the executor was stopped, and the plan goes on as after reopening the session. With `pi --no-session` it is gone.

## Goal mode

`/goal <task>` sends the task and keeps Pi working on it. When Pi stops without showing that everything is done, it is asked to check its work and continue, up to 20 times.

It ends when:

- Pi states that the goal is met, with evidence;
- you stop the run or type `/goal off`;
- a run ends in a model error that Pi's own retries did not get past, and you are told the error;
- the 20 checks are used up;
- you change session, move to another point with `/tree`, reload or close Pi.

If only you can solve a problem, Pi says so and waits for your answer. While an executor runs a plan, no checks are sent.

Goal mode works with or without plan mode.

## What is blocked, and what is not

| When | Edit and write tools in your session | Starting workers |
| --- | --- | --- |
| Plan mode, no plan running | Blocked | Allowed |
| An executor works, or its work is in review | Blocked | Blocked |
| A direct plan runs | Allowed | Allowed |
| Plan mode off | Allowed | Allowed |

If Pi cannot load the plan state, for example because another process holds the session lock, edits, writes and worker starts are blocked. Close the other session and use `/reload`.

Shell commands are never blocked here, so a model could still change a file through one. Plan mode asks it not to. It is a way of working, not a safety fence.

With `autoApprove` on, nobody has to agree before a plan runs.

## Limits and storage

- 1 to 30 steps in a plan; 100 files, 20 checks and 20 replan conditions per step.
- The change view reads up to 2 MB of `git diff` output.
- Plans are stored in a database next to the session file, readable only by your user. One Pi process at a time can use it.
- With `pi --no-session` nothing is saved.

## Working on pi-orchestrator

```sh
git clone https://github.com/minhtri2710/pi-orchestrator
cd pi-orchestrator
npm install --legacy-peer-deps
npm run typecheck
npm test
pi install .
```

Pi loads a local folder as it is and does not install its npm packages, so `npm install` comes first.

Shared code comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared). To try a local copy of it, run `npm install --legacy-peer-deps --no-save --install-links ../pi-durable-shared`.
