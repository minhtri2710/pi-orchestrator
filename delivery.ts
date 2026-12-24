import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";

/** A message that hands a plan to the planner, waiting for the branch that launched the plan. */
export type Pending = { kind: "review" | "question" | "replan"; planId: string; anchor: string | null; title: string; content: string };
/** How often a message on its branch is tried again while the session is busy outside a run: a cancelled /tree sends no event. */
const POLL_MS = 1000;

export function createDelivery(pi: ExtensionAPI, host: { current: (entry: Pending) => boolean; save: () => Promise<void>; changed: (ctx: ExtensionContext) => void; fail: (ctx: ExtensionContext, error: unknown) => void }) {
  let waiting: Pending[] = [], inRun = false, closed = false, timer: ReturnType<typeof setTimeout> | undefined;
  /** The entries whose wait the user was told of. */
  const told = new Set<Pending>();
  const stop = () => { clearTimeout(timer); timer = undefined; };

  /** Sends each message whose branch is the session's, when it is idle or inside a run; with no await between test and send. */
  async function deliver(ctx: ExtensionContext) {
    if (!waiting.length) return;
    stop();
    let removed = false, busy = false;
    for (const entry of [...waiting]) {
      if (host.current(entry)) {
        if (!onBranch(ctx.sessionManager, entry.anchor)) {
          if (!told.has(entry)) { told.add(entry); ctx.ui.notify(`Orchestrator: "${entry.title}" waits for the branch its plan was launched on. Go back with /tree; /orchestrator status shows it.`, "info"); }
          continue;
        }
        if (!inRun && !ctx.isIdle()) { busy = true; continue; }
        pi.sendMessage({ customType: "pi-orchestrator", details: { title: entry.title }, content: entry.content, display: true }, { deliverAs: "steer", triggerTurn: true });
      }
      waiting = waiting.filter((other) => other !== entry);
      removed = true;
    }
    if (busy && !closed) { timer = setTimeout(() => void deliver(ctx).catch((error) => { if (!closed) host.fail(ctx, error); }), POLL_MS); timer.unref?.(); }
    host.changed(ctx);
    if (removed) await host.save();
  }

  return {
    deliver,
    /** A plan has one message waiting at most: the newest says where it stands. */
    add: (entry: Pending) => { waiting = [...waiting.filter((other) => other.planId !== entry.planId), entry]; },
    drop: (entry: Pending) => { waiting = waiting.filter((other) => other !== entry); },
    load: (entries: readonly Pending[]) => { stop(); waiting = [...entries]; },
    list: () => waiting,
    running: (value: boolean) => { inRun = value; },
    open: () => { stop(); waiting = []; inRun = false; closed = false; },
    close: () => { stop(); closed = true; }
  };
}
