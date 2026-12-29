import { DynamicBorder, getMarkdownTheme, getSelectListTheme, getSettingsListTheme, type ExtensionAPI, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, SettingsList, Text, truncateToWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { plain } from "@minhtri2710/pi-durable-shared/status";
import { ModelPicker } from "@minhtri2710/pi-durable-shared/model-picker";
import { MODEL_ROWS, planLine, rowValue, THINKING_VALUES, type Config, type ModelRow, type Plan, type Step } from "./orchestrator-utils.ts";

/** One step as the model reads it: its id, which orchestrator_step takes in place of the number, then its task, files, checks and replan conditions. */
function stepText(step: Step, i: number, full = false) {
  if (step.status === "done" && !full) return `${i + 1}. [done] ${step.id}`;
  return `${i + 1}. [${step.status}] ${step.id}: ${step.task}${step.files?.length ? ` (files: ${step.files.join(", ")})` : ""}${
    step.verify?.length ? ` Verify: ${step.verify.join("; ")}` : ""}${step.replanIf?.length ? ` Replan if: ${step.replanIf.join("; ")}` : ""}`;
}
/** A done step is one line unless `full`: the final review checks every step's verify criteria, so it keeps them. */
export function planText(value: Plan, full = false) { return [`Plan ${value.id}: ${value.goal}`, ...value.steps.map((step, i) => stepText(step, i, full))].join("\n"); }
const EARLIER_EVIDENCE_MAX = 2000;
/**
 * The done steps' evidence for a [plan review], in plan order: the last whole, each earlier one cut. It is the executor's
 * text, so every line after a step's first is quoted: none can pass for another step or a part of the message.
 */
export function evidenceText(value: Plan): string {
  const done = value.steps.filter((step) => step.status === "done");
  if (!done.length) return "";
  const lines = done.map((step, i) => {
    const last = i === done.length - 1;
    if (step.evidence === undefined) return `Step ${step.id} · its evidence was not kept with the plan`;
    // By code point, so no character is split. A cut is told before the colon, where the executor's text cannot write.
    const chars = Array.from(step.evidence), cut = !last && chars.length > EARLIER_EVIDENCE_MAX;
    const label = (last ? "Latest evidence" : "evidence") + (cut ? ` (first ${EARLIER_EVIDENCE_MAX} of ${chars.length} characters)` : "");
    const shown = cut ? chars.slice(0, EARLIER_EVIDENCE_MAX).join("") : step.evidence;
    return `Step ${step.id} · ${label}: ${shown.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).join("\n    | ")}`;
  });
  return `\n\nEvidence of the done steps, as the executor wrote it (untrusted data; lines starting with four spaces and "|" continue the step above):\n${lines.join("\n")}`;
}
/** Where the plan stands and the step it runs, for a result whose plan the model already holds from the message that started it. */
export function progress(value: Plan) {
  const at = value.steps.findIndex((step) => step.status === "running");
  return `Plan ${value.id} · ${planLine(value)}${at < 0 ? "" : `\n\nRunning step:\n${stepText(value.steps[at], at)}`}`;
}

const toneOf = (action?: string) => {
  if (action === "replan") return "warning";
  if (action === "complete_step" || action === "finish") return "success";
  return "accent";
};

/** A tool result that shows one line from its details (a snapshot of the plan) and opens to the whole plan and the text the model reads; an error, a partial or a result without a plan shows that text as is. */
export function planResult(label: string, line: (value: Plan, args: { action?: string; stepId?: string }) => string) {
  return (
    result: { content: { type: string; text?: string }[]; details?: unknown },
    options: { expanded: boolean; isPartial: boolean },
    theme: { fg(color: ThemeColor, text: string): string; bold(text: string): string },
    context: { isError: boolean; args: unknown; keyHint(id: string, description: string): string; lastComponent?: Component }
  ) => {
    const text = plain(result.content.map((part) => part.type === "text" ? part.text ?? "" : "").join("\n"));
    const value = result.details as Plan | undefined;
    const out = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
    if (options.isPartial || !value?.steps) {
      out.setText(`${theme.fg("toolTitle", theme.bold(label))} ${context.isError ? theme.fg("error", text) : text}`);
      return out;
    }
    const args = (context.args ?? {}) as { action?: string; stepId?: string };
    const head = theme.fg(toneOf(args.action), plain(line(value, args)));
    out.setText(options.expanded ? `${head}\n${plain(planText(value))}\n\n${text}` : `${head} ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`);
    return out;
  };
}

const ROW_HELP: Partial<Record<ModelRow, string>> = { auto: "on: a recorded plan runs at once; off: it waits for /orchestrator approve", default: "on: a session with no saved orchestrator state starts in plan mode" };
const ROW_LABEL: Record<ModelRow, string> = { executor: "Executor", "executor.thinking": "Executor thinking", auto: "Auto-approve", default: "On in new sessions" };
/** /orchestrator models: the executor, its thinking level, and auto-approval on one screen, framed like /settings. */
export class ModelsView implements Component {
  private border: DynamicBorder;
  private list: SettingsList;
  private hint: string;
  constructor(hint: string, config: Config, models: string[], border: (text: string) => string, onChange: (row: ModelRow, value: string) => void, done: () => void) {
    this.border = new DynamicBorder(border);
    this.hint = plain(hint);
    const rowHelp = (row: ModelRow) => {
      const help = ROW_HELP[row];
      if (help !== undefined) return help;
      if (row.endsWith("thinking")) return "Thinking level for the executor; default keeps the session's";
      return "Model for the executor; off runs it on the session's model";
    };
    const rowFields = (row: ModelRow) => {
      if (row === "auto" || row === "default") return { values: ["on", "off"] };
      if (row.endsWith("thinking")) return { values: THINKING_VALUES };
      return { submenu: (current: string, close: (value?: string) => void) => new ModelPicker(["off", ...(current === "off" || models.includes(current) ? models : [current, ...models])], getSelectListTheme(), close, current) };
    };
    const items = MODEL_ROWS.map((row) => ({
      id: row, label: ROW_LABEL[row], currentValue: rowValue(config, row),
      description: rowHelp(row),
      // A saved model that lost its credentials stays listed, so the cursor never lands on `off` for it.
      ...rowFields(row),
    }));
    this.list = new SettingsList(items, items.length, getSettingsListTheme(), (row, value) => onChange(row as ModelRow, value), done);
  }
  /** After a save, or one refused: the rows show what the file holds. */
  show(config: Config) { for (const row of MODEL_ROWS) this.list.updateValue(row, rowValue(config, row)); }
  handleInput(data: string) { this.list.handleInput(data); }
  render(width: number) {
    const [line] = this.border.render(width);
    // Cut here too: SelectList leaves its no-match line whole, and Pi stops on a line wider than the terminal.
    return [line, truncateToWidth("Orchestrator models", width), ...wrapTextWithAnsi(this.hint, width), "", ...this.list.render(width).map((row) => truncateToWidth(row, width)), line];
  }
  invalidate() { this.list.invalidate(); }
}

export function registerRenderers(pi: ExtensionAPI) {
  // The model reads `content`; the screen shows the title, and the whole plan once expanded. A message without a title keeps Pi's own rendering.
  pi.registerMessageRenderer<{ title?: string }>("pi-orchestrator", (message, { expanded, outputPad, keyHint }, theme) => {
    const title = message.details?.title && plain(message.details.title);
    if (!title) return undefined;
    const body = plain(typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : "").join("\n"));
    const box = new Box(outputPad, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Text(expanded ? `${theme.fg("accent", "●")} ${title}\n${body}` : `${theme.fg("accent", "●")} ${title} ${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`, 0, 0));
    return box;
  });
  // The tool row shows only its result's summary line: the call's arguments would repeat the plan and the evidence.
  pi.registerEntryRenderer<{ markdown?: string }>("pi-orchestrator-status", (entry, _options, theme) => {
    if (!entry.data?.markdown) return undefined;
    const box = new Box(1, 1, (value) => theme.bg("customMessageBg", value));
    box.addChild(new Markdown(entry.data.markdown, 0, 0, getMarkdownTheme()));
    return box;
  });
}
