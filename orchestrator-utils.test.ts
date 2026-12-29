import assert from "node:assert/strict";
import test from "node:test";
import { lstatSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { GOAL_BLOCKED, GOAL_COMPLETE, GOAL_MAX_ROUNDS, goalAuditPrompt, goalBlocked, goalMarked, goalRules, grillMePrompt, lastAssistantText, advancePlan, blockedTool, MODE_GUIDANCE, phaseNote, phaseOf, runsDirect, applyRow, approvePlan, brief, checklist, clause, statusMarkdown, parseRole, planLine, planSituation, readConfig, recordedLine, reviewLine, rowValue, resumePlan, validatePlanSteps, writeConfig, type Config } from "./orchestrator-utils.ts";

function fixture(): import("./orchestrator-utils.ts").Plan {
  return { id: "p1", goal: "change", approved: true, phase: "execute" as const, createdAt: "now", steps: [
    { id: "one", task: "first", status: "running" as const },
    { id: "two", task: "second", status: "pending" as const },
  ] };
}

test("completed step advances one pending step and records review phase", () => {
  const plan = fixture();
  advancePlan(plan, "complete_step", "one");
  assert.equal(plan.steps[1].status, "running");
  advancePlan(plan, "complete_step", "two");
  assert.equal(plan.phase, "review");
  assert.equal(advancePlan(plan, "finish").phase, "complete");
});

test("re-approval resumes the existing running step without advancing another pending step", () => {
  const plan = fixture();
  approvePlan(plan);
  approvePlan(plan);
  assert.deepEqual(plan.steps.map((step) => step.status), ["running", "pending"]);
  plan.phase = "complete";
  assert.throws(() => approvePlan(plan), /already complete/);
});

test("resume needs a plan in review with a running step, and replan clears approval", () => {
  const plan = fixture();
  assert.throws(() => resumePlan(plan), /no plan in review/);
  plan.phase = "review";
  assert.deepEqual([resumePlan(plan).phase, plan.steps.map((step) => step.status)], ["execute", ["running", "pending"]]);
  advancePlan(plan, "replan");
  assert.deepEqual([plan.phase, plan.approved], ["plan", false]);
  const done = fixture();
  done.steps.forEach((step) => { step.status = "done"; });
  done.phase = "review";
  assert.throws(() => resumePlan(done), /No step is running/);
});

test("the checklist shows what is left within nine lines, and planLine says where the plan stands", () => {
  const plan = fixture();
  plan.steps[0].status = "done";
  plan.steps[1].status = "running";
  assert.deepEqual(checklist(plan), ["Plan · 1/2 done · change", "  \u25cf two: second"]);
  assert.equal(planLine(plan), "1/2 done · \u25cf two");
  plan.phase = "review";
  assert.deepEqual(checklist(plan), ["Plan · 1/2 done · change · in review", "  \u25cf two: second"]);
  assert.equal(planLine(plan), "1/2 done · \u25cf two · stopped");
  const long = { ...fixture(), goal: "g\nmore", steps: Array.from({ length: 12 }, (_, i) => ({ id: "s" + i, task: "a\n  b", status: i === 0 ? "running" as const : "pending" as const })) };
  const shown = checklist(long)!;
  assert.equal(shown.length, 9);
  assert.deepEqual([shown[0], shown[1], shown[7], shown[8]], ["Plan · 0/12 done · g", "  \u25cf s0: a", "  \u25cb s6: a", "  \u22ee 5 more"]);
  const wide = { ...fixture(), steps: [{ id: "w", task: "Rename the flag, then update every caller. More.", status: "running" as const }] };
  assert.equal(checklist(wide)![1], "  \u25cf w: Rename the flag");
  const reviewing = fixture();
  for (const step of reviewing.steps) step.status = "done";
  reviewing.phase = "review";
  assert.equal(planLine(reviewing), "2/2 done · review");
  assert.deepEqual(checklist(reviewing), ["Plan · 2/2 done · change · in review"]);
  assert.equal(recordedLine(fixture()), "Plan recorded · 2 steps · auto-approved · 0/2 done");
  assert.equal(reviewLine("resume", plan), "Resumed · 1/2 done · \u25cf two · stopped");
  assert.equal(reviewLine("replan", plan), "Replan · plan discarded");
  plan.phase = "complete";
  assert.equal(checklist(plan), undefined);
  assert.equal(checklist(undefined), undefined);
});

test("clause keeps a step to its first few words: up to a comma, semicolon or colon, a sentence end, or 60 characters", () => {
  assert.equal(clause("Add the flag, then wire it up"), "Add the flag");
  assert.equal(clause("pi-guards/index.ts: registerFlag and more"), "pi-guards/index.ts");
  assert.equal(clause("Run it; check the output"), "Run it");
  assert.equal(clause("First part. Second part."), "First part.");
  assert.equal(clause("v1.2, not split at the dot"), "v1.2");
  assert.equal(clause("x".repeat(100)), "x".repeat(59) + "\u2026");
  assert.equal(clause("a:b"), "a:b");
});

test("brief keeps one short sentence, and the status is markdown with one item per step", () => {
  assert.equal(brief("First part. Second part, which is long."), "First part.");
  assert.equal(brief("\n  spaced   out\nsecond line"), "spaced out");
  assert.equal(brief("x".repeat(100), 10), "x".repeat(9) + "\u2026");
  assert.equal(brief("v1.2 is out"), "v1.2 is out");
  assert.equal(brief("xx\u{1f600}yy", 4), "xx\u2026", "an emoji on the limit is dropped whole");
  const plan = fixture();
  plan.steps[0].status = "done";
  plan.steps[1].status = "running";
  assert.equal(statusMarkdown(plan, "EXECUTE · approved"), ["**EXECUTE · approved** · 1/2 done", "", "> change", "", "- \u2713 ~~**one**~~ first", "- \u25cf **two** second"].join("\n"));
  assert.deepEqual(checklist(plan, 7, (kind, line) => `<${kind}>${line}`), ["<header>Plan · 1/2 done · change", "<running>  \u25cf two: second"]);
});

test("invalid step transitions and premature finish fail closed", () => {
  assert.throws(() => advancePlan(fixture(), "complete_step", "1"), /^Error: Step 1 is not running; the running step is "one"$/, "an executor that passed a step's number learns the id to pass");
  assert.throws(() => advancePlan(fixture(), "finish"), /reviewed/);
});

test("replan clears approval and resets unfinished steps", () => {
  const plan: import("./orchestrator-utils.ts").Plan = fixture(); plan.steps[0].status = "done";
  const updated = advancePlan(plan, "replan");
  assert.equal(updated.phase, "plan"); assert.equal(updated.approved, false);
  assert.deepEqual(updated.steps.map((step) => step.status), ["done", "pending"]);
});

test("approvePlan refuses a plan whose steps are all done", () => {
  const plan: import("./orchestrator-utils.ts").Plan = fixture();
  advancePlan(plan, "complete_step", "one");
  advancePlan(plan, "complete_step", "two");
  assert.equal(plan.phase, "review");
  assert.throws(() => approvePlan(plan), /Every step is done/);
  assert.equal(advancePlan(plan, "finish").phase, "complete");
});

test("validatePlanSteps rejects duplicate step IDs", () => {
  assert.doesNotThrow(() => validatePlanSteps([{ id: "one" }, { id: "two" }]));
  assert.throws(() => validatePlanSteps([{ id: "one" }, { id: "one" }]), /Duplicate plan step id: one/);
});

test("the config file auto-approves by default, round-trips, and rejects malformed content", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "pi-orchestrator.json");
  assert.deepEqual(readConfig(file), { autoApprove: true });
  const config: Config = { autoApprove: false, enabled: true, executor: { model: "b/run", thinking: "high" } };
  writeConfig(file, config);
  assert.deepEqual(readConfig(file), config);
  writeConfig(file, config);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const [bad, message] of [["[]", /JSON object/], [`{"autoApprove":"yes"}`, /autoApprove/], [`{"enabled":1}`, /enabled/], [`{"executor":{"model":"nope"}}`, /executor/], [`{"executor":{"model":"a/b","thinking":"huge"}}`, /executor/], ["{", /JSON/]] as const) {
    writeFileSync(file, bad);
    assert.throws(() => readConfig(file), message, bad);
  }
});

test("/orchestrator models rows set the executor, its thinking level, and auto-approval", () => {
  let config: Config = { autoApprove: true };
  assert.equal(rowValue(config, "executor.thinking"), "-");
  assert.equal(applyRow(config, "executor.thinking", "high"), config, "no thinking level without a model");
  config = applyRow(config, "executor", "a/run");
  config = applyRow(config, "executor.thinking", "high");
  for (const [row, value] of [["executor", "a/run"], ["executor.thinking", "high"], ["auto", "on"]] as const) assert.equal(applyRow(config, row, value), config, `${row} unchanged`);
  config = applyRow(config, "executor", "b/run");
  config = applyRow(config, "auto", "off");
  assert.deepEqual(config, { autoApprove: false, executor: { model: "b/run", thinking: "high" } });
  assert.deepEqual([rowValue(config, "executor"), rowValue(config, "executor.thinking"), rowValue(config, "auto")], ["b/run", "high", "off"]);
  config = applyRow(config, "executor.thinking", "default");
  assert.deepEqual([rowValue(config, "executor"), rowValue(config, "executor.thinking")], ["b/run", "default"]);
  config = applyRow(config, "executor", "off");
  assert.deepEqual(config, { autoApprove: false });
  assert.equal(rowValue(config, "default"), "off");
  assert.equal(rowValue(applyRow(config, "default", "on"), "default"), "on");
});

test("a role is provider/id with an optional thinking level, or off", () => {
  assert.deepEqual(parseRole("cliproxyapi/gpt-6.2-sol xhigh"), { model: "cliproxyapi/gpt-6.2-sol", thinking: "xhigh" });
  assert.deepEqual(parseRole(" anthropic/claude "), { model: "anthropic/claude" });
  assert.equal(parseRole("off"), null);
  for (const bad of ["", "claude", "a/b huge", "a/b high extra"]) assert.throws(() => parseRole(bad), /provider\/id/);
});

test("writeConfig resolves symlinks instead of replacing the symlink with a regular file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-orchestrator-link-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const target = join(dir, "real.json");
  const link = join(dir, "pi-orchestrator.json");
  writeFileSync(target, "{}\n");
  symlinkSync(target, link);
  writeConfig(link, { autoApprove: false, enabled: true });
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(readConfig(target), { autoApprove: false, enabled: true });
});

test("blockedTool keeps PLAN read-only, blocks the planner while an executor runs or reviews, and lets a direct plan edit", () => {
  for (const kind of ["execute", "review"] as const) for (const name of ["edit", "write"]) assert.match(blockedTool(kind, name)!, /orchestrator_message/);
  for (const name of ["edit", "write"]) assert.match(blockedTool("plan", name)!, /PLAN phase[\s\S]*orchestrator_plan/);
  for (const name of ["edit", "write"]) assert.equal(blockedTool("direct", name), undefined);
  for (const kind of ["plan", "execute", "direct", "review"] as const) for (const name of ["read", "bash"]) assert.equal(blockedTool(kind, name), undefined);
});

test("blockedTool lets no workers start while an executor runs or its plan is in review", () => {
  const starts = [["teamwork_workflow", {}], ["teamwork_send", {}], ["teamwork_project", {}], ["teamwork_project_resume", {}], ["run_workflow", {}], ["swarm", { action: "add" }], ["swarm", { action: "plan" }]] as const;
  for (const [name, input] of starts) {
    for (const kind of ["execute", "review"] as const) assert.match(blockedTool(kind, name, input)!, /cannot start workers/, `${name} in ${kind}`);
    for (const kind of ["plan", "direct"] as const) assert.equal(blockedTool(kind, name, input), undefined, `${name} in ${kind}`);
  }
  for (const action of ["stop", "post", "read", "wait"]) assert.equal(blockedTool("execute", "swarm", { action }), undefined, `swarm ${action}`);
  for (const name of ["swarm_read", "teamwork_status", "workflow_read"]) assert.equal(blockedTool("execute", name), undefined);
});

test("the mode lets the planner choose workers for independent work, keeps ordered steps as a plan and plans off their files", () => {
  assert.match(MODE_GUIDANCE, /user asks for several agents, workers or parallel work[\s\S]*splits into several independent tasks and you choose so/);
  assert.match(MODE_GUIDANCE, /One change with ordered steps stays a plan/);
  assert.match(MODE_GUIDANCE, /already has swarm workers, give them further work of their kind, by a board post or an added worker; a small change may still be a plan/);
  assert.match(MODE_GUIDANCE, /While workers you started still run, give the files they work on to no one else: no plan and no other worker/);
  assert.match(phaseNote("plan"), /Decide who does a change as the orchestrator section says/);
});

test("phaseNote frames plan steps as problems, asks for a matching level, and orders the review by stakes", () => {
  assert.match(phaseNote("plan"), /problem, not a recipe[\s\S]*observable outcome[\s\S]*starting area[\s\S]*proposal the executor weighs/);
  assert.match(phaseNote("plan"), /Choose level \(easy, medium or hard\) to match the plan's difficulty: with levels configured the executor runs on that level's least busy available model, and with no level, or none configured, on the configured executor\./);
  assert.match(phaseNote("direct"), /Do not hand a step to teamwork_workflow, run_workflow or swarm: this session already holds its context/, "a direct plan is not delegated again");
  const review = phaseNote("review");
  assert.match(review, /\(1\) the result solves the user's original problem[\s\S]*\(2\) neither the plan's framing nor the executor's route drifted[\s\S]*\(3\) real bugs/);
  assert.match(review, /edge case as a risk note[\s\S]*instead of starting another fix loop/);
  assert.match(review, /A verify check that What the executor ran shows exiting 0 is proven: rerun one only when its result is missing there or contradicts the executor's evidence/);
  assert.match(review, /orchestrator_review\(resume\) with a note: the executor keeps its context/);
});

test("a plan runs directly when there is no executor role or it is the session's own model and thinking level", () => {
  const session = { model: "a/own", thinking: "high" } as const, same = (level: ModelThinkingLevel) => level;
  assert.equal(runsDirect(undefined, session, same), true);
  assert.equal(runsDirect({ model: "a/own" }, session, same), true, "a role without a thinking level takes the session's");
  assert.equal(runsDirect({ model: "a/own", thinking: "high" }, session, same), true);
  assert.equal(runsDirect({ model: "a/own", thinking: "low" }, session, same), false);
  assert.equal(runsDirect({ model: "b/run", thinking: "high" }, session, same), false);
  assert.equal(runsDirect({ model: "a/own" }, { thinking: "high" }, same), false, "a session without a model hands off");
  const offToLow = (level: ModelThinkingLevel) => level === "off" ? "low" : level;
  assert.equal(runsDirect({ model: "a/own", thinking: "off" }, { model: "a/own", thinking: "low" }, offToLow), true, "a level the model cannot use compares as the level it runs at");
  assert.equal(runsDirect({ model: "b/run", thinking: "off" }, { model: "a/own", thinking: "low" }, offToLow), false, "a clamp does not make another model direct");
  const plan = { ...fixture(), direct: true };
  assert.deepEqual([phaseOf(plan, true), phaseOf({ ...plan, direct: false }, true), phaseOf(plan, false)], ["direct", "execute", "plan"]);
});

test("goal mode: only a last line of GOAL_COMPLETE marks the goal met, read from the last assistant message", () => {
  assert.equal(goalMarked("All deliverables have evidence.\n\nGOAL_COMPLETE\n"), true);
  assert.equal(goalMarked("I will write GOAL_COMPLETE once the tests pass."), false);
  assert.equal(goalMarked("GOAL_COMPLETE\nexcept the docs"), false);
  assert.equal(goalMarked(""), false);
  assert.equal(goalBlocked("Which database should I target?\nGOAL_BLOCKED\n"), true);
  assert.equal(goalBlocked("If I need you I will write GOAL_BLOCKED."), false);
  assert.equal(goalMarked("GOAL_BLOCKED"), false);
  const messages = [
    { role: "assistant", content: [{ type: "text", text: "done\nGOAL_COMPLETE" }] },
    { role: "toolResult", content: [{ type: "text", text: "GOAL_COMPLETE" }] },
    { role: "assistant", content: [{ type: "toolCall", name: "bash" }, { type: "text", text: "still " }, { type: "text", text: "working" }] },
  ];
  assert.equal(lastAssistantText(messages), "still working", "the newest assistant message, its text parts only");
  assert.equal(lastAssistantText([{ role: "user", content: "x" }]), "");
});

test("goal rules and audit prompts carry the goal, the evidence demand and the marker; /grill-me explores before it asks", () => {
  const rules = goalRules("ship the parser");
  assert.match(rules, /ship the parser/);
  assert.match(rules, /evidence/);
  assert.match(rules, new RegExp(`end your reply with ${GOAL_COMPLETE} alone on its last line`));
  const audit = goalAuditPrompt("ship the parser", 3);
  assert.match(audit, new RegExp(`^\\[goal audit 3/${GOAL_MAX_ROUNDS}\\]`));
  assert.match(audit, /each deliverable/);
  assert.match(audit, new RegExp(GOAL_COMPLETE));
  for (const text of [rules, audit]) assert.match(text, new RegExp(`end your reply with ${GOAL_BLOCKED} alone on its last line`));
  const grill = grillMePrompt("  add rate limits  ");
  assert.match(grill, /The task: add rate limits\n/);
  assert.match(grill, /Explore the codebase first/);
  assert.match(grill, /one question at a time/);
  assert.match(grill, /recommended option/);
  assert.match(grill, /Do not edit files/);
  assert.match(grillMePrompt(), /ask me for it first/, "with no task it asks for one");
});

test("planSituation names the plan, its phase and running step, and the next move", () => {
  assert.match(planSituation(undefined, false), /^There is no active plan.*may go to a new plan or to workers/);
  const plan = fixture();
  assert.match(planSituation(plan, true), /^Plan p1 \(0\/2 done · ● one\) is executing: the executor works on step one\. .*orchestrator_message/);
  plan.executor = { conversationId: 1, submissionId: 1, model: "m", asking: true };
  assert.match(planSituation(plan, true), /waits for your answer.*orchestrator_message/);
  assert.match(planSituation({ ...fixture(), direct: true }, true), /directly in this session.*step one.*orchestrator_step/);
  plan.phase = "review";
  assert.match(planSituation(plan, false), /is in review: the executor stopped at step one\. .*orchestrator_review\(resume\)/);
  plan.steps.forEach((step) => { step.status = "done"; });
  assert.match(planSituation(plan, false), /in review and every step is done\. Call orchestrator_review\(finish\)/);
  assert.match(planSituation({ ...plan, approved: false }, false), /awaits approval: \/orchestrator approve/);
  plan.phase = "complete";
  assert.match(planSituation(plan, false), /^Plan p1 \(2\/2 done\) is finished\. .*stale/);
});
