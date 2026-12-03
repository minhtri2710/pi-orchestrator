import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advancePlan, applyRow, approvePlan, availableDispatchTools, brief, checklist, clause, statusMarkdown, countTurn, parseRole, planLine, readConfig, recordedLine, reviewLine, rowValue, restoreTools, resumePlan, roleFor, suspendPlan, validatePlanSteps, writeConfig, type Config } from "./orchestrator-utils.ts";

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

test("suspending keeps the steps, resume needs a paused approved plan with a running step, and replan clears the pause", () => {
  const plan = fixture();
  assert.throws(() => resumePlan(plan), /no paused plan/);
  suspendPlan(plan, "review");
  assert.deepEqual([plan.phase, plan.suspendedExecution, plan.steps.map((step) => step.status)], ["review", true, ["running", "pending"]]);
  assert.deepEqual([resumePlan(plan).phase, plan.suspendedExecution], ["execute", false]);
  suspendPlan(plan, "execute");
  advancePlan(plan, "replan");
  assert.equal(plan.suspendedExecution, false);
  const done = fixture();
  done.steps.forEach((step) => { step.status = "done"; });
  suspendPlan(done, "review");
  assert.throws(() => resumePlan(done), /No step is running/);
});

test("a review is due every N executor turns, and 0 never asks", () => {
  const plan = fixture();
  assert.deepEqual([countTurn(plan, 3), countTurn(plan, 3), countTurn(plan, 3)], [false, false, true]);
  suspendPlan(plan, "review");
  assert.equal(plan.execTurnsSinceReview, 0);
  assert.equal(countTurn(plan, 0), false);
});

test("the checklist shows what is left within nine lines, and planLine says where the plan stands", () => {
  const plan = fixture();
  plan.steps[0].status = "done";
  plan.steps[1].status = "running";
  assert.deepEqual(checklist(plan), ["Plan · 1/2 done · change", "  \u25cf two: second"]);
  assert.equal(planLine(plan), "1/2 done · \u25cf two");
  plan.suspendedExecution = true;
  assert.deepEqual(checklist(plan), ["Plan · 1/2 done · change · paused", "  \u25cf two: second"]);
  assert.equal(planLine(plan), "1/2 done · \u25cf two · paused");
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
  assert.deepEqual(checklist(reviewing), ["Plan · 2/2 done · change"]);
  assert.equal(recordedLine(fixture()), "Plan recorded · 2 steps · auto-approved · 0/2 done");
  assert.equal(reviewLine("complete_step", "one", plan), "\u2713 one done · 1/2 done · \u25cf two · paused");
  assert.equal(reviewLine("replan", undefined, plan), "Replan · back to the planner");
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
  const plan = fixture();
  plan.steps[0].status = "done";
  plan.steps[1].status = "running";
  assert.equal(statusMarkdown(plan, "EXECUTE · approved"), ["**EXECUTE · approved** · 1/2 done", "", "> change", "", "- \u2713 ~~**one**~~ first", "- \u25cf **two** second"].join("\n"));
  assert.deepEqual(checklist(plan, 7, (kind, line) => `<${kind}>${line}`), ["<header>Plan · 1/2 done · change", "<running>  \u25cf two: second"]);
});

test("invalid step transitions and premature finish fail closed", () => {
  assert.throws(() => advancePlan(fixture(), "complete_step", "wrong"), /not running/);
  assert.throws(() => advancePlan(fixture(), "finish"), /reviewed/);
});

test("tool restoration preserves the captured selection through plan mode and new sessions", () => {
  assert.deepEqual(restoreTools(["read", "edit"], true, ["read", "orchestrator_plan"], ["read", "edit"]), ["read", "edit"]);
  assert.deepEqual(restoreTools(undefined, true, ["read", "orchestrator_plan"], ["read", "edit"]), ["read", "edit"]);
  assert.deepEqual(restoreTools(undefined, false, ["read", "edit"], []), ["read", "edit"]);
});

test("dispatch availability only reflects loaded workflow tools", () => {
  assert.deepEqual(availableDispatchTools(["teamwork_workflow", "read", "swarm"]), ["teamwork_workflow", "swarm"]);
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
  const config: Config = { autoApprove: false, enabled: true, planner: { model: "a/plan", thinking: "high" }, executor: { model: "b/run" } };
  writeConfig(file, config);
  assert.deepEqual(readConfig(file), config);
  writeConfig(file, { autoApprove: true, reviewEveryTurns: 0 });
  assert.equal(readConfig(file).reviewEveryTurns, 0);
  writeConfig(file, config);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  for (const [bad, message] of [["[]", /JSON object/], [`{"autoApprove":"yes"}`, /autoApprove/], [`{"enabled":1}`, /enabled/], [`{"reviewEveryTurns":-1}`, /reviewEveryTurns/], [`{"reviewEveryTurns":1.5}`, /reviewEveryTurns/], [`{"planner":{"model":"nope"}}`, /planner/], [`{"executor":{"model":"a/b","thinking":"huge"}}`, /executor/], ["{", /JSON/]] as const) {
    writeFileSync(file, bad);
    assert.throws(() => readConfig(file), message, bad);
  }
});

test("/orchestrator models rows set both roles, their thinking levels, and auto-approval", () => {
  let config: Config = { autoApprove: true };
  assert.equal(rowValue(config, "planner.thinking"), "-");
  assert.equal(applyRow(config, "planner.thinking", "high"), config, "no thinking level without a model");
  config = applyRow(config, "planner", "a/plan");
  config = applyRow(config, "planner.thinking", "high");
  for (const [row, value] of [["planner", "a/plan"], ["planner.thinking", "high"], ["executor", "off"], ["auto", "on"]] as const) assert.equal(applyRow(config, row, value), config, `${row} unchanged`);
  config = applyRow(config, "planner", "a/other");
  config = applyRow(config, "executor", "b/run");
  config = applyRow(config, "auto", "off");
  assert.deepEqual(config, { autoApprove: false, planner: { model: "a/other", thinking: "high" }, executor: { model: "b/run" } });
  assert.deepEqual([rowValue(config, "planner"), rowValue(config, "planner.thinking"), rowValue(config, "executor.thinking"), rowValue(config, "auto")], ["a/other", "high", "default", "off"]);
  config = applyRow(applyRow(config, "planner.thinking", "default"), "executor", "off");
  assert.deepEqual(config, { autoApprove: false, planner: { model: "a/other" } });
  assert.equal(rowValue(config, "default"), "off");
  assert.equal(rowValue(applyRow(config, "default", "on"), "default"), "on");
});

test("a role is provider/id with an optional thinking level, or off; the plan phase picks the planner, approval the executor", () => {
  assert.deepEqual(parseRole("cliproxyapi/gpt-6.2-sol xhigh"), { model: "cliproxyapi/gpt-6.2-sol", thinking: "xhigh" });
  assert.deepEqual(parseRole(" anthropic/claude "), { model: "anthropic/claude" });
  assert.equal(parseRole("off"), null);
  for (const bad of ["", "claude", "a/b huge", "a/b high extra"]) assert.throws(() => parseRole(bad), /provider\/id/);
  const roles = { planner: { model: "a/plan" }, executor: { model: "b/run" } };
  assert.equal(roleFor(true, false, roles), roles.planner);
  assert.equal(roleFor(true, true, roles), roles.executor);
  assert.equal(roleFor(false, true, roles), undefined);
  assert.equal(roleFor(true, true, { planner: roles.planner }), undefined);
});
