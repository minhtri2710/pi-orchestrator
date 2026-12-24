# pi-orchestrator

pi-orchestrator makes Pi write a plan before it changes your files, then work through it step by step, with proof for each step.

![A plan open for review: its steps at the top, and below them the selected step with its files, its check and a note from the user](docs/images/review.png)

## What you can do with it

- **See the plan first.** Each step says what must be true at the end, where to look, and which check proves it.
- **Add notes and approve.** Write a note on any step and send it back, or approve the plan and let it run.
- **Follow the progress.** A list above the editor shows what is done and what is left.
- **Use a second model for the work.** Your session plans and reviews, and an *executor*, a separate agent on a model you choose, does the steps.
- **Agree on the task first.** `/grill-me` has Pi read the code and then ask you one question at a time.
- **Keep going until it is done.** `/goal` makes Pi continue until it can show proof for everything you asked.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-orchestrator
```

Restart Pi.

## Your first plan

By default a plan runs as soon as it is written. To read plans before they run, turn that off once; the choice is saved for all sessions:

```text
/orchestrator auto off
```

Turn on plan mode and ask for a change:

```text
/orchestrator on
Let people download their orders as a CSV file
```

When Pi has written the plan, open it with `/orchestrator review`. Press `n` to add a note and `s` to send your notes, or press `a` and then `y` to approve. While it runs, the list above the editor shows where it is:

![The progress list: one of four steps done, the second one running](docs/images/checklist.png)

When the last step is done, plan mode turns itself off.

## Commands

| Type | What it does |
| --- | --- |
| `/orchestrator on`, `off` | Turn plan mode on or off |
| `/orchestrator review` | Read the plan and the changes so far, add notes, approve |
| `/orchestrator approve` | Show the plan and ask whether to run it |
| `/orchestrator status` | Show the plan and its progress |
| `/orchestrator models` | Choose the executor's model and the other settings |
| `/orchestrator log` | Show what the executor did |
| `/grill-me <task>` | Agree on the requirements first |
| `/goal <task>`, `/goal off` | Work until the task is proven done, or stop |

## Good to know

- **Without an executor, one model does everything.** Your session then carries out its own plan, with no separate review. Choose an executor in `/orchestrator models`.
- **Plan mode is not a lock.** Pi cannot use its edit and write tools before a plan runs, but shell commands still work. Install [pi-guards](https://github.com/minhtri2710/pi-guards) to be asked before risky ones.
- **An executor does not see your conversation.** It gets the plan. Tell Pi what matters, and Pi can pass it on while the executor works.
- **Work for a team skips the plan.** With [pi-teamwork](https://github.com/minhtri2710/pi-teamwork), [pi-workflow](https://github.com/minhtri2710/pi-workflow) or [pi-swarm](https://github.com/minhtri2710/pi-swarm) installed, Pi hands them a job when you ask for several workers, or when the work splits into independent tasks, without writing a plan.
- **It works in your folder.** There is no separate copy, so commit or save your own changes first.
- **An executor costs extra tokens.** It reads the project in its own conversation.

Settings, the review steps and what happens after a restart are in the [reference](docs/reference.md).
