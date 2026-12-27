import { Type, type TSchema } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { MODEL_THINKING_LEVELS, TASK_LEVELS } from "@minhtri2710/pi-durable-shared/levels";
import { WORKER_TOOLS_DESCRIPTION } from "@minhtri2710/pi-durable-shared/worker-tools";
import { preview } from "./orchestrator-utils.ts";

const stringEnum = <T extends readonly string[]>(values: T, options?: { description?: string }) => Type.Unsafe<T[number]>(StringEnum(values, options));
export const EVIDENCE_MAX = 8000;
/** The one text field of both orchestrator_step schemas. */
export const evidenceField = (uses: string) => Type.String({ minLength: 1, maxLength: EVIDENCE_MAX, description: `The only text field, not blank, at most ${EVIDENCE_MAX} characters: ${uses}` });
/** Refused in code, not by a schema pattern: the model then reads what to do, and no provider has to accept the keyword. */
export function requireEvidence(evidence: string) {
  if (!evidence.trim()) throw new Error("evidence is blank: write it out in that field, then call again");
}
export const StepSchema = Type.Object({ action: stringEnum(["complete_step", "replan"] as const), stepId: Type.Optional(Type.String()), evidence: evidenceField("the proof for complete_step, the reason for replan") });
export const PlanSchema = Type.Object({
  goal: Type.String({ minLength: 1, maxLength: 4000, description: "The user's original problem; the review checks the result against it" }),
  steps: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1, maxLength: 48 }),
      task: Type.String({
        minLength: 1,
        maxLength: 8000,
        description: "The problem this step solves and its observable outcome; a suggested fix is a proposal the executor weighs"
      }),
      files: Type.Optional(
        Type.Array(Type.String(), {
          maxItems: 100,
          description: "Starting area: the paths expected to change or worth reading first; not a lock"
        })),
      verify: Type.Optional(
        Type.Array(Type.String(), { maxItems: 20, description: "Commands or checks that prove the observable outcome" })),
      replanIf: Type.Optional(
        Type.Array(Type.String(), { maxItems: 20, description: "Findings that break the plan's premise and call for a replan" }))
    }),
    { minItems: 1, maxItems: 30 }),
  level: Type.Optional(stringEnum(TASK_LEVELS, { description: "The plan's difficulty: the executor runs on the least busy available model of this configured level; unset or none available: the configured executor" })),
  executor: Type.Optional(Type.Object({
    tools: Type.Optional(Type.Array(Type.String({ description: WORKER_TOOLS_DESCRIPTION }), { description: "The tools the executor has, besides orchestrator_step and code mode; omitted: every tool it has by default" })),
    model: Type.Optional(Type.String({ description: "provider/id for the executor of this plan, over level and the configured executor" })),
    thinking: Type.Optional(stringEnum(MODEL_THINKING_LEVELS, { description: "The executor's thinking level for this plan" })),
  }, { description: "The executor's tools and model for this plan" })),
});
export const ReviewSchema = Type.Object({ action: stringEnum(["replan", "finish", "resume"] as const), evidence: Type.String({ minLength: 1, maxLength: 4000 }) });
export const MessageSchema = Type.Object({ text: Type.String({ minLength: 1, maxLength: 4000 }) });

const SHOWN = 5;
const firstFew = (items: string[], separator: string) => items.slice(0, SHOWN).join(separator) + (items.length > SHOWN ? `${separator}and ${items.length - SHOWN} more` : "");
/** Each object of `value` with keys its schema does not name: which, where, and the ones it may have. */
function unknownKeys(schema: any, value: unknown, at: string): string[] {
  // Validation reads one value where a list is expected as a list of it, so it is checked as one.
  if (schema.items) return (Array.isArray(value) ? value : [value]).flatMap((item, i) => unknownKeys(schema.items, item, `${at}[${i}]`));
  if (!schema.properties || typeof value !== "object" || value === null) return [];
  const allowed = Object.keys(schema.properties), entries = Object.entries(value);
  // Own names of the schema only: `constructor` or `toString` is as unknown as any other.
  const unknown = entries.filter(([key]) => !Object.hasOwn(schema.properties, key)).map(([key]) => `"${preview(key, 40)}"`);
  return [
    ...(unknown.length ? [`unknown ${firstFew(unknown, ", ")}${at ? ` in ${at}` : ""} (allowed: ${allowed.join(", ")})`] : []),
    ...entries.flatMap(([key, child]) => Object.hasOwn(schema.properties, key) ? unknownKeys(schema.properties[key], child, at ? `${at}.${key}` : key) : [])
  ];
}
/**
 * A tool's prepareArguments that refuses a key the schema does not name, rather than losing what it holds. It runs
 * before validation, so a text sent under a wrong name is answered with the right one.
 */
export const onlyNamedKeys = (schema: TSchema, repair: (args: unknown) => unknown = (args) => args) => (args: unknown): any => {
  const repaired = repair(args), problems = unknownKeys(schema, repaired, "");
  if (problems.length) throw new Error(`Nothing was done, as these fields do not exist: ${firstFew(problems, "; ")}. Call again with the allowed fields only.`);
  return repaired;
};
