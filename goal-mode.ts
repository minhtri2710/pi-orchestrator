import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { plain } from "@minhtri2710/pi-durable-shared/status";
import { brief, goalAuditPrompt, goalBlocked, goalMarked, goalRules, GOAL_MAX_ROUNDS, grillMePrompt, lastAssistantText } from "./orchestrator-utils.ts";

export function createGoalMode(pi: ExtensionAPI, executorIsWorking: () => boolean) {
  /**
   * Goal mode: the goal set with /goal, the audit prompts sent for it, and whether the last run's reply marked it met or
   * blocked on the user.
   * In memory only: it belongs to this session's live conversation, so a session switch, a /tree move, a reload or
   * quitting ends it.
   */
  let goal: { task: string; rounds: number; marked: boolean; blocked: boolean; error?: string } | undefined;
  const GOAL_STATUS = "pi-orchestrator-goal";
  const goalStatus = (ctx: ExtensionContext) => ctx.ui.setStatus(GOAL_STATUS, goal ? `goal · ${goal.rounds ? `audit ${goal.rounds}/${GOAL_MAX_ROUNDS} · ` : ""}${brief(goal.task, 40)}` : undefined);
  const endGoal = (ctx: ExtensionContext, note?: string, level: "info" | "warning" = "info") => { if (!goal) return; goal = undefined; goalStatus(ctx); if (note) ctx.ui.notify(note, level); };

  const beforeAgentStart = (sections: Record<string, string>) => {
    // Its own section, present only while a goal is active: setting or ending a goal changes the prompt once.
    // A new run, the user's answer to a block included, starts unmarked: only its own reply can mark the goal met or blocked.
    if (goal) { goal.marked = false; goal.blocked = false; sections.goal = goalRules(goal.task); }
  };
  const reset = (ctx: ExtensionContext) => { goal = undefined; ctx.ui.setStatus(GOAL_STATUS, undefined); };

  const leaveBranch = (ctx: ExtensionContext) => endGoal(ctx, "Goal mode ended: you moved to another branch.");

  function registerEvents() {
    pi.on("agent_end", (event) => {
      if (!goal) return;
      const text = lastAssistantText(event.messages), last = event.messages.findLast((message) => message.role === "assistant");
      goal.marked = goalMarked(text); goal.blocked = goalBlocked(text);
      goal.error = last?.stopReason === "error" ? last.errorMessage || "unknown error" : undefined;
    });
    /**
     * A run that settles with the goal not marked met gets an audit-and-continue prompt, up to GOAL_MAX_ROUNDS; one marked
     * blocked waits for the user, whose next message starts the next run. An aborted
     * run ends goal mode: the user stopped it. So does one that settles on a model error, as an audit would only meet it
     * again; Pi has made its own retries by then. While a separate executor runs a plan, the planner's turns end by design and
     * its review message starts the next one, so no prompt is sent then.
     */
    pi.on("agent_settled", (event, ctx) => {
      if (!goal) return;
      if (event.aborted) { endGoal(ctx, "Goal mode ended: the run was aborted.", "warning"); return; }
      if (goal.marked) { endGoal(ctx, `Goal complete: ${brief(goal.task, 80)}`); return; }
      if (goal.blocked) return;
      if (executorIsWorking()) return;
      if (goal.error) { endGoal(ctx, `Goal mode ended: the run failed: ${brief(plain(goal.error), 200)}. Set it again with /goal to go on.`, "warning"); return; }
      if (goal.rounds >= GOAL_MAX_ROUNDS) { endGoal(ctx, `Goal mode stopped after ${GOAL_MAX_ROUNDS} audits without GOAL_COMPLETE; set it again with /goal to go on.`, "warning"); return; }
      goal.rounds++;
      goalStatus(ctx);
      pi.sendMessage({ customType: "pi-orchestrator", details: { title: `Goal audit ${goal.rounds}/${GOAL_MAX_ROUNDS}` }, content: goalAuditPrompt(goal.task, goal.rounds), display: true }, { deliverAs: "followUp", triggerTurn: true });
    });
  }

  function registerCommands() {
    pi.registerCommand("grill-me", {
      description: "Align on a task's requirements first: the agent explores the code, then interviews you one question at a time",
      handler: async (args, ctx) => { pi.sendUserMessage(grillMePrompt(args), ctx.isIdle() ? undefined : { deliverAs: "followUp" }); },
    });
    pi.registerCommand("goal", {
      description: "Goal mode: /goal <task> works until the goal is proven met (GOAL_COMPLETE), /goal status, /goal off",
      getArgumentCompletions: (prefix) => {
        const values = ["status", "off"];
        const hits = values.filter((value) => value.startsWith(prefix));
        return hits.length ? hits.map((value) => ({ value, label: value })) : null;
      },
      handler: async (args, ctx) => {
        const task = args.trim();
        if (!task || task === "status") {
          ctx.ui.notify(goal ? plain(`Goal: ${goal.task}\nAudits sent: ${goal.rounds}/${GOAL_MAX_ROUNDS}`) : "No goal is active. Set one with /goal <task>.", "info");
          return;
        }
        if (task === "off") {
          if (!goal) { ctx.ui.notify("No goal is active.", "info"); return; }
          endGoal(ctx, "Goal mode off.");
          return;
        }
        goal = { task, rounds: 0, marked: false, blocked: false };
        goalStatus(ctx);
        pi.sendUserMessage(task, { deliverAs: "followUp" });
      },
    });
  }

  return { beforeAgentStart, reset, leaveBranch, registerEvents, registerCommands };
}
