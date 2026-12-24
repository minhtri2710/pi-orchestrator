import type { ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import type { DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { executorActivity, type ExecutorActivity } from "./executor.ts";
import { checklist, type PaintKind, type Plan } from "./orchestrator-utils.ts";

type Session = { enabled: boolean; executionApproved: boolean; plan: Plan | undefined; runtime: DurableRuntime | undefined; generation: number; waiting: number };

export function createActivityWidget(session: () => Session) {
  const phaseStatus = () => {
    const { waiting } = session(), phase = currentPhase();
    return waiting ? `${phase ?? "orchestrator"} · ${waiting} waiting` : phase;
  };
  const currentPhase = () => {
    const { enabled, executionApproved, plan } = session();
    if (!enabled) return undefined;
    if (executionApproved) {
      const execSpec = plan?.executor?.model;
      return execSpec ? `orchestrator · executing · ${execSpec}` : "orchestrator · executing";
    }
    if (plan?.approved && plan.phase === "review") return "orchestrator · reviewing";
    return "orchestrator · planning";
  };

  /**
   * The live row under the checklist header: a spinner, the executor's last tool call and how long ago its last entry landed.
   * One interval runs only while the executor is working; `syncActivity` starts, keeps or stops it from the plan's state, and
   * every change of that state ends in it (through showFooter, or directly where only the executor's question changes).
   * The widget reads this state when it renders, so a tick asks the widget's TUI for a repaint and re-registers nothing.
   */
  const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  const REFRESH_TICKS = 3;
  const activity: { frame: number; info: ExecutorActivity; asking: boolean; live: boolean } = { frame: 0, info: {}, asking: false, live: false };
  let pulse: { timer: ReturnType<typeof setInterval>; id: number } | undefined;
  let pulses = 0;
  let repaint: (() => void) | undefined;
  const activityLine = () => {
    if (!activity.live) return undefined;
    if (activity.asking) return "· executor waiting for an answer";
    const { lastTool, lastAt } = activity.info;
    return [`${SPINNER[activity.frame % SPINNER.length]} executor working`, ...(lastTool ? [lastTool] : []), ...(lastAt !== undefined ? [`${Math.max(0, Math.round((Date.now() - lastAt) / 1000))}s ago`] : [])].join(" · ");
  };
  function stopActivity() {
    if (pulse) { clearInterval(pulse.timer); pulse = undefined; }
    pulses++;
    activity.live = false; activity.asking = false; activity.info = {}; activity.frame = 0;
  }
  function syncActivity(ctx: ExtensionContext) {
    const { enabled, executionApproved, plan, generation } = session();
    const executor = enabled && executionApproved && ctx.mode === "tui" ? plan?.executor : undefined;
    if (!executor) { const was = activity.live; stopActivity(); if (was) repaint?.(); return; }
    activity.live = true; activity.asking = Boolean(executor.asking);
    if (activity.asking) { if (pulse) { clearInterval(pulse.timer); pulse = undefined; pulses++; } repaint?.(); return; }
    if (pulse) return;
    const id = ++pulses, gen = generation;
    const refresh = async () => {
      const { runtime: host, plan } = session(), ref = plan?.executor;
      if (!host || !ref) return;
      try {
        const info = await executorActivity(host, ref);
        // A read that finished after the row stopped, or for another executor, is dropped.
        if (pulse?.id === id) { activity.info = info; repaint?.(); }
      } catch { /* the last line stays */ }
    };
    let ticks = 0;
    const timer = setInterval(() => {
      if (gen !== session().generation) { stopActivity(); repaint?.(); return; }
      activity.frame++;
      if (++ticks % REFRESH_TICKS === 0) void refresh();
      repaint?.();
    }, 1000);
    timer.unref();
    pulse = { timer, id };
    void refresh();
    repaint?.();
  }

  function showFooter(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus("pi-orchestrator", phaseStatus());
    syncActivity(ctx);
    // One screen row per line: a wrapped line would push the checklist off a narrow screen.
    // A snapshot, painted with the theme the widget is built with.
    const { enabled, plan } = session();
    const shown = enabled && checklist(plan) ? structuredClone(plan) : undefined;
    if (!shown || ctx.mode !== "tui") repaint = undefined;
    if (ctx.mode !== "tui") {
      // RPC mode ignores component factories; send plain sanitized lines instead.
      const lines = shown ? checklist(shown, 9, (_kind, line) => replaceControlCharacters(line)) : undefined;
      ctx.ui.setWidget("pi-orchestrator-steps", lines, { placement: "aboveEditor" });
      return;
    }
    const COLOR: Record<PaintKind, ThemeColor> = { header: "accent", more: "dim", done: "success", running: "accent", pending: "muted" };
    ctx.ui.setWidget("pi-orchestrator-steps", shown ? (tui, theme) => {
      repaint = () => tui?.requestRender();
      const paint = (kind: PaintKind, line: string) => { const text = theme.fg(COLOR[kind], replaceControlCharacters(line)); return kind === "header" ? theme.bold(text) : text; };
      return {
        render: (width: number) => {
          const row = activityLine();
          const lines = checklist(shown, row ? 8 : 9, paint)!;
          if (row) lines.splice(1, 0, theme.fg("dim", replaceControlCharacters(row)));
          return lines.map((line) => truncateToWidth(line, width, "…"));
        },
        invalidate() {},
      };
    } : undefined, { placement: "aboveEditor" });
  }
  return { syncActivity, showFooter, resetActivity: () => { stopActivity(); repaint = undefined; } };
}
