import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Step = { id: string; task: string; files?: string[]; verify?: string[]; replanIf?: string[]; status: "pending" | "running" | "done" | "blocked" };
export type Plan = { id: string; goal: string; steps: Step[]; approved: boolean; phase: "plan" | "execute" | "review" | "complete"; createdAt: string; dispatched?: string[]; workers?: string[] };
export function availableDispatchTools(names: string[]): string[] {
  return names.filter((name) => name === "teamwork_workflow" || name === "swarm");
}
export function restoreTools(saved: string[] | null | undefined, enabled: boolean, current: string[], fallback: string[]): string[] {
  return saved ?? (enabled ? fallback : current);
}
export function validatePlanSteps(steps: readonly { id: string }[]): void {
  const seen = new Set<string>();
  for (const step of steps) {
    if (seen.has(step.id)) throw new Error(`Duplicate plan step id: ${step.id}`);
    seen.add(step.id);
  }
}
export function approvePlan(value: Plan): Plan {
  if (value.phase === "complete") throw new Error("Plan is already complete");
  value.approved = true;
  const next = value.steps.find((step) => step.status === "running") ?? value.steps.find((step) => step.status === "pending");
  if (next) {
    next.status = "running";
    value.phase = "execute";
  } else {
    value.phase = "review";
  }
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
    value.phase = "plan"; value.approved = false;
    for (const step of value.steps) if (step.status !== "done") step.status = "pending";
  } else {
    if (value.phase !== "review" || value.steps.some((step) => step.status !== "done")) throw new Error("Cannot finish until all plan steps are reviewed");
    value.phase = "complete";
  }
  return value;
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
export type Config = Roles & { autoApprove: boolean; enabled?: boolean };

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
  const raw = parsed as { autoApprove?: unknown; enabled?: unknown; planner?: unknown; executor?: unknown };
  for (const field of ["autoApprove", "enabled"] as const) if (raw[field] !== undefined && typeof raw[field] !== "boolean") throw new Error(`${field} in ${file} must be true or false`);
  const planner = roleOf(raw.planner, "planner", file), executor = roleOf(raw.executor, "executor", file);
  return { autoApprove: raw.autoApprove as boolean | undefined ?? true, ...(raw.enabled !== undefined ? { enabled: raw.enabled as boolean } : {}), ...(planner ? { planner } : {}), ...(executor ? { executor } : {}) };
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
