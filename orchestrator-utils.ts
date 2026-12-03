import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Step = { id: string; task: string; files?: string[]; verify?: string[]; replanIf?: string[]; status: "pending" | "running" | "done" | "blocked" };
/**
 * `suspendedExecution`: the plan is approved but the executor is paused, by a user message or a review; only `resume` (or a
 * replan) ends it. `execTurnsSinceReview` counts the executor's turns since the last review.
 */
export type Plan = { id: string; goal: string; steps: Step[]; approved: boolean; phase: "plan" | "execute" | "review" | "complete"; createdAt: string; dispatched?: string[]; workers?: string[]; execTurnsSinceReview?: number; suspendedExecution?: boolean };
export function availableDispatchTools(names: string[]): string[] {
  return names.filter((name) => name === "teamwork_workflow" || name === "swarm");
}
export function validatePlanSteps(steps: readonly { id: string }[]): void {
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) throw new Error(`Duplicate plan step id: ${step.id}`);
    seen.add(step.id);
  }
}
/** Whether a step is left to run: approval of a plan with none would leave it in review with execution enabled and nothing to complete. */
export const hasOpenStep = (value: Plan) => value.steps.some((step) => step.status === "pending" || step.status === "running");
export function approvePlan(value: Plan): Plan {
  if (value.phase === "complete") throw new Error("Plan is already complete");
  if (!hasOpenStep(value)) throw new Error("Every step is done; finish the plan from its review, or replan");
  value.approved = true; value.suspendedExecution = false; value.execTurnsSinceReview = 0;
  const next = value.steps.find((step) => step.status === "running") ?? value.steps.find((step) => step.status === "pending");
  next!.status = "running";
  value.phase = "execute";
  return value;
}
export function advancePlan(value: Plan, action: "complete_step" | "replan" | "finish", stepId?: string): Plan {
  if (action === "complete_step") {
    const step = value.steps.find((item) => item.id === stepId);
    if (!step || step.status !== "running") throw new Error(`Step ${stepId ?? "(missing)"} is not running`);
    step.status = "done";
    const next = value.steps.find((item) => item.status === "pending");
    if (next) { next.status = "running"; value.phase = "execute"; }
    else value.phase = "review";
  } else if (action === "replan") {
    value.phase = "plan"; value.approved = false; value.suspendedExecution = false;
    for (const step of value.steps) if (step.status !== "done") step.status = "pending";
  } else {
    if (value.phase !== "review" || value.steps.some((step) => step.status !== "done")) throw new Error("Cannot finish until all plan steps are reviewed");
    value.phase = "complete"; value.suspendedExecution = false;
  }
  return value;
}

/** Pauses an approved plan for the planner: a user message leaves its phase, a scheduled review sets `review`. */
export function suspendPlan(value: Plan, phase: "execute" | "review"): Plan {
  value.suspendedExecution = true; value.execTurnsSinceReview = 0; value.phase = phase;
  return value;
}
/** Hands a suspended plan back to the executor at its running step. */
export function resumePlan(value: Plan): Plan {
  if (!value.approved || !value.suspendedExecution) throw new Error("There is no paused plan to resume");
  if (!value.steps.some((step) => step.status === "running")) throw new Error("No step is running; finish the plan or replan");
  value.suspendedExecution = false; value.execTurnsSinceReview = 0; value.phase = "execute";
  return value;
}
/** Counts one executor turn; true when `every` turns have run since the last review (0 never asks for one). */
export function countTurn(value: Plan, every: number): boolean {
  value.execTurnsSinceReview = (value.execTurnsSinceReview ?? 0) + 1;
  return every > 0 && value.execTurnsSinceReview >= every;
}

/** The mode's system prompt section for the current phase. */
export type PhaseKind = "plan" | "execute" | "review" | "paused";
/** The phase a plan is in: executing, with the planner in a review, paused by a user message, or planning. */
export function phaseOf(value: Plan | undefined, executionApproved: boolean): PhaseKind {
  if (executionApproved) return "execute";
  if (value?.suspendedExecution) return value.phase === "review" ? "review" : "paused";
  return "plan";
}
/** The mode's system prompt section. It is the same in every phase, so a phase change does not move the cached prefix; the phase arrives as a message (phaseNote). */
export const MODE_GUIDANCE = ["Orchestrator mode runs a plan in phases: PLAN, EXECUTE and REVIEW.", "- A message that starts with [orchestrator phase] names the current phase and what it asks of you; follow the latest one.", "- Every tool stays available in every phase, so nothing stops a call: keep to what the phase allows."].join("\n");
/** The message that tells the model its phase. */
export function phaseNote(kind: PhaseKind): string {
  const head = "[orchestrator phase] ";
  if (kind === "execute") return head + ["You are in Orchestrator EXECUTE phase.", "- Execute only the step marked running, and verify it with real commands or checks.", "- Call orchestrator_review(complete_step) only after verification passes; never invent evidence.", "- If a replanIf condition triggers or an assumption breaks, call orchestrator_review(replan) at once."].join("\n");
  if (kind === "review") return head + ["You are in Orchestrator REVIEW phase (planner).", "- Check the executor's evidence against the goal and each step's verify criteria.", "- Do not edit files or run commands that change anything in this phase; orchestrator_review(resume) ends it.", "- Call orchestrator_review(finish) only when everything is proven. If steps remain and the work is on track, call orchestrator_review(resume).", "- Otherwise record corrective steps with orchestrator_plan, or call orchestrator_review(replan)."].join("\n");
  if (kind === "paused") return head + ["You are in Orchestrator PLAN phase with an approved plan paused by a new user message (do not edit files or run commands that change anything).", "- Answer the user, or take note of what they add. Workers already dispatched keep running.", "- Call orchestrator_review(resume) to continue the plan unchanged, or orchestrator_plan to replace it."].join("\n");
  return head + ["You are in Orchestrator PLAN phase.", "- A pure question or code explanation: answer directly, without orchestrator_plan.", "- A single small task (a review, running a command, a small fix): do it directly, without a plan.", "- A multi-step or risky change: inspect first with read-only tools, then call orchestrator_plan with files, verify, and replanIf; change nothing before the plan is recorded."].join("\n");
}
const MARK = { done: "\u2713", running: "\u25cf", pending: "\u25cb", blocked: "\u2717" } as const;
const doneOf = (value: Plan) => value.steps.filter((step) => step.status === "done").length;
/** Where a plan stands in one phrase: `2/8 done · ● step-id`, with `paused` while the planner holds a running step and `review` once every step is done. */
export function planLine(value: Plan): string {
  const running = value.steps.find((step) => step.status === "running");
  return [`${doneOf(value)}/${value.steps.length} done`, ...(running ? [`${MARK.running} ${running.id}`] : value.phase === "review" ? ["review"] : []), ...(running && value.suspendedExecution ? ["paused"] : [])].join(" · ");
}
/** A goal or task in one short line: its first line, up to the first sentence end, cut with an ellipsis past `max` characters. */
export function brief(text: string, max = 60): string {
  const flat = (text.split("\n").find((line) => line.trim()) ?? "").replace(/\s+/g, " ").trim();
  const end = flat.search(/[.!?](\s|$)/);
  const first = end < 0 ? flat : flat.slice(0, end + 1);
  return first.length > max ? `${first.slice(0, max - 1).trimEnd()}\u2026` : first;
}
/** The part of a task before its first clause break (a sentence end, or , ; : and a space), cut with an ellipsis past `max` characters: what a step is about, in a few words. */
export function clause(text: string, max = 60): string {
  const first = brief(text, Infinity);
  const end = first.search(/[,;:](\s|$)/);
  return brief(end < 0 ? first : first.slice(0, end), max);
}
export type PaintKind = "header" | "more" | Step["status"];
/** The live checklist above the editor, at most `max` lines: a header with the progress, then the steps not yet done, each as its id and first clause on one line; none once there is no plan to show. `paint` colors each line by its kind. */
export function checklist(value: Plan | undefined, max = 9, paint: (kind: PaintKind, line: string) => string = (_kind, line) => line): string[] | undefined {
  if (!value || value.phase === "complete") return undefined;
  const left = value.steps.filter((step) => step.status !== "done").map((step) => paint(step.status, `  ${MARK[step.status]} ${step.id}: ${clause(step.task)}`));
  const room = max - 1;
  return [paint("header", `Plan · ${doneOf(value)}/${value.steps.length} done · ${brief(value.goal, 80)}${value.suspendedExecution ? " · paused" : ""}`), ...(left.length > room ? [...left.slice(0, room - 1), paint("more", `  \u22ee ${left.length - room + 1} more`)] : left)];
}
/** `/orchestrator status` as markdown: the phase and progress, the goal, and one list item per step. */
export function statusMarkdown(value: Plan, label: string): string {
  const step = (item: Step) => `- ${MARK[item.status]} ${item.status === "done" ? `~~**${item.id}**~~` : `**${item.id}**`} ${brief(item.task, 90)}`;
  return [`**${label}** · ${doneOf(value)}/${value.steps.length} done${value.suspendedExecution ? " · paused" : ""}`, "", `> ${brief(value.goal, 120)}`, "", ...value.steps.map(step)].join("\n");
}
/** What a recorded plan is, in one line. */
export function recordedLine(value: Plan): string {
  return `Plan recorded · ${value.steps.length} step${value.steps.length === 1 ? "" : "s"} · ${value.approved ? "auto-approved" : "awaiting approval"} · ${doneOf(value)}/${value.steps.length} done`;
}
/** What an orchestrator_review call did, in one line. */
export function reviewLine(action: string | undefined, stepId: string | undefined, value: Plan): string {
  if (action === "complete_step") return `\u2713 ${stepId} done · ${planLine(value)}`;
  if (action === "resume") return `Resumed · ${planLine(value)}`;
  if (action === "replan") return "Replan · back to the planner";
  if (action === "finish") return `Plan finished · ${planLine(value)}`;
  return planLine(value);
}

export type Role = { model: string; thinking?: string };
export type Roles = { planner?: Role; executor?: Role };
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/** `provider/id [thinking]` for a role, `off` to clear it; anything else throws with the usage. */
export function parseRole(args: string): Role | null {
  const [model, thinking, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (model === "off" && thinking === undefined) return null;
  if (!model || !/^[^/\s]+\/\S+$/.test(model) || rest.length || (thinking !== undefined && !LEVELS.includes(thinking))) throw new Error(`Use provider/id [${LEVELS.join("|")}], or off`);
  return thinking ? { model, thinking } : { model };
}
export const CONFIG_FILE = "pi-orchestrator.json";
/** `autoApprove` starts execution as soon as a plan is recorded; `enabled` turns the mode on in a session with no saved state; the roles pick each phase's model. */
export type Config = Roles & { autoApprove: boolean; enabled?: boolean; reviewEveryTurns?: number };
/** Executor turns between scheduled plan reviews unless the config sets `reviewEveryTurns`; 0 turns them off. */
export const REVIEW_EVERY_TURNS = 6;

function roleOf(value: unknown, field: string, file: string): Role | undefined {
  if (value === undefined) return undefined;
  const raw = value as { model?: unknown; thinking?: unknown } | null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.model !== "string" || !/^[^/\s]+\/\S+$/.test(raw.model) || (raw.thinking !== undefined && (typeof raw.thinking !== "string" || !LEVELS.includes(raw.thinking)))) throw new Error(`${field} in ${file} must be { "model": "provider/id", "thinking"?: ${LEVELS.join("|")} }`);
  return raw.thinking === undefined ? { model: raw.model } : { model: raw.model, thinking: raw.thinking as string };
}

/** `<agent dir>/pi-orchestrator.json`; a missing file auto-approves with no roles. */
export function readConfig(file: string): Config {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { autoApprove: true };
    throw error;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must be a JSON object`);
  const raw = parsed as { autoApprove?: unknown; enabled?: unknown; planner?: unknown; executor?: unknown; reviewEveryTurns?: unknown };
  if (raw.reviewEveryTurns !== undefined && (!Number.isInteger(raw.reviewEveryTurns) || (raw.reviewEveryTurns as number) < 0)) throw new Error(`reviewEveryTurns in ${file} must be a whole number of turns, 0 or more`);
  for (const field of ["autoApprove", "enabled"] as const) if (raw[field] !== undefined && typeof raw[field] !== "boolean") throw new Error(`${field} in ${file} must be true or false`);
  const planner = roleOf(raw.planner, "planner", file), executor = roleOf(raw.executor, "executor", file);
  return { autoApprove: raw.autoApprove as boolean | undefined ?? true, ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}), ...(raw.reviewEveryTurns !== undefined ? { reviewEveryTurns: raw.reviewEveryTurns as number } : {}), ...(planner ? { planner } : {}), ...(executor ? { executor } : {}) };
}

/** Written beside the file and renamed over it, so a crash or a second Pi never leaves half a file. */
export function writeConfig(file: string, config: Config) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** /orchestrator models rows: each role's model and thinking level, auto-approval, and whether new sessions start on. */
export const MODEL_ROWS = ["planner", "planner.thinking", "executor", "executor.thinking", "auto", "default"] as const;
export type ModelRow = (typeof MODEL_ROWS)[number];
export const THINKING_VALUES = ["default", ...LEVELS];
export function rowValue(config: Config, row: ModelRow): string {
  if (row === "auto") return config.autoApprove ? "on" : "off";
  if (row === "default") return config.enabled ? "on" : "off";
  const [role, field] = row.split(".") as ["planner" | "executor", string | undefined];
  const current = config[role];
  if (!field) return current?.model ?? "off";
  return current ? current.thinking ?? "default" : "-";
}
/** The config after one row is set, the same object when nothing changes; a thinking level needs its role's model, and keeps when the model changes. */
export function applyRow(config: Config, row: ModelRow, value: string): Config {
  if (rowValue(config, row) === value) return config;
  if (row === "auto") return { ...config, autoApprove: value === "on" };
  if (row === "default") return { ...config, enabled: value === "on" };
  const [role, field] = row.split(".") as ["planner" | "executor", string | undefined];
  const current = config[role], next: Config = { ...config };
  if (!field) {
    if (value === "off") delete next[role];
    else next[role] = parseRole(current?.thinking ? `${value} ${current.thinking}` : value)!;
    return next;
  }
  if (!current) return config;
  next[role] = value === "default" ? { model: current.model } : parseRole(`${current.model} ${value}`)!;
  return next;
}

/** The role a plan phase runs in: planning before approval, executing after it; none when the mode is off. */
export function roleFor(enabled: boolean, approved: boolean, roles: Roles): Role | undefined {
  return enabled ? (approved ? roles.executor : roles.planner) : undefined;
}
