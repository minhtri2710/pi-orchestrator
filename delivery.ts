import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";

/** A message that hands a plan to the planner, waiting for the branch that launched the plan. */
export type Pending = { id: string; kind: "review" | "question" | "replan"; planId: string; anchor: string | null; title: string; content: string };
/** How often a message on its branch is tried again while the session is busy outside a run: a cancelled /tree sends no event. */
const POLL_MS = 1000;
/**
 * The messages handed to Pi, per session, that it may not have recorded yet: true for one that went into a run, whose
 * queue an abort may drop; false for one Pi put off to a run of its own, which no abort drops. Should Pi never start that
 * run (another extension's put-off work threw first), it comes on reopening. Process-wide, as both outlive a /reload.
 */
const handed = processState("pi-orchestrator.handed", () => new Map<string, Map<string, boolean>>());

export function createDelivery(pi: ExtensionAPI, host: { current: (entry: Pending) => boolean; save: () => Promise<void>; changed: (ctx: ExtensionContext) => void; fail: (ctx: ExtensionContext, error: unknown) => void }) {
  let waiting: Pending[] = [], inRun = false, closed = false, timer: ReturnType<typeof setTimeout> | undefined;
  /** The entries whose wait the user was told of. */
  const told = new Set<Pending>();
  const stop = () => { clearTimeout(timer); timer = undefined; };
  let queued = new Map<string, boolean>();
  const retry = (ctx: ExtensionContext, ms: number) => {
    timer = setTimeout(() => void deliver(ctx).catch((error) => { if (!closed) host.fail(ctx, error); }), ms);
    timer.unref?.();
  };
  /** A message is delivered once the session holds it: a send is no proof. */
  const held = (ctx: ExtensionContext) => new Set(ctx.sessionManager.getEntries().map((entry) => entry.type === "custom_message" ? (entry.details as { delivery?: string } | undefined)?.delivery : undefined));

  /** Sends each message whose branch is the session's, when it is idle or inside a run; with no await between test and send. */
  async function deliver(ctx: ExtensionContext) {
    if (!waiting.length) return;
    stop();
    let busy = false;
    const before = waiting.length, sent = held(ctx);
    for (const entry of [...waiting]) {
      if (sent.has(entry.id) || queued.has(entry.id)) continue;
      if (host.current(entry)) {
        if (!onBranch(ctx.sessionManager, entry.anchor)) {
          if (!told.has(entry)) { told.add(entry); ctx.ui.notify(`Orchestrator: "${entry.title}" waits for the branch its plan was launched on. Go back with /tree; /orchestrator status shows it.`, "info"); }
          continue;
        }
        if (!inRun && !ctx.isIdle()) { busy = true; continue; }
        pi.sendMessage({ customType: "pi-orchestrator", details: { title: entry.title, delivery: entry.id }, content: entry.content, display: true }, { deliverAs: "steer", triggerTurn: true });
        // Still idle after the send: Pi is settling a run and has put the message off.
        queued.set(entry.id, !ctx.isIdle());
      } else waiting = waiting.filter((other) => other !== entry);
    }
    const now = held(ctx);
    waiting = waiting.filter((entry) => !now.has(entry.id));
    if (busy && !closed) retry(ctx, POLL_MS);
    host.changed(ctx);
    if (waiting.length < before) await host.save();
  }

  return {
    deliver,
    /** A plan has one message waiting at most: the newest says where it stands. */
    add: (entry: Pending) => { waiting = [...waiting.filter((other) => other.planId !== entry.planId), entry]; },
    drop: (entry: Pending) => { waiting = waiting.filter((other) => other !== entry); },
    load: (entries: readonly Pending[]) => { stop(); waiting = [...entries]; },
    list: () => waiting,
    /** Those not yet handed to Pi. */
    unsent: () => waiting.filter((entry) => !queued.has(entry.id)),
    /** Those Pi put off and has not recorded. */
    putOff: (ctx: ExtensionContext) => { const recorded = held(ctx); return waiting.filter((entry) => queued.get(entry.id) === false && !recorded.has(entry.id)); },
    /** What the status line counts: all but those in a running turn's queue. */
    absent: () => waiting.filter((entry) => queued.get(entry.id) !== true),
    started: () => { inRun = true; },
    /**
     * An abort may keep the queue or drop it, so only a run that ends without one proves a message still missing dropped.
     * What waits is looked at just after the settling: a send during it would be put off behind other extensions' runs.
     */
    settled: (ctx: ExtensionContext, aborted: boolean) => {
      inRun = false;
      if (!aborted) for (const [id, ran] of queued) if (ran) queued.delete(id);
      if (!closed && waiting.length) { stop(); retry(ctx, 0); }
    },
    closed: () => closed,
    /** Only a /reload keeps the queue of the session it follows. */
    open: (sessionId: string, reload: boolean) => {
      stop(); waiting = []; inRun = false; closed = false;
      if (!reload) handed.delete(sessionId);
      queued = handed.get(sessionId) ?? new Map();
      handed.set(sessionId, queued);
    },
    close: () => { stop(); closed = true; }
  };
}
