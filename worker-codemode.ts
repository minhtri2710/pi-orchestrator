import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

/**
 * Whether workers get code mode, and whether it is the only tool the model is offered, as Pi's settings say for the
 * session itself: `defaultTools` names `codemode` (a plain entry, or `+codemode` / `-codemode` applied in order), and
 * `codemode.mode: "only"` hides every other tool from the model, which then reaches them through scripts. Read when a
 * worker is created and stored with it, so a later change of the settings leaves running workers as they were.
 */
export type WorkerCodemode = { enabled: boolean; only: boolean; inlineBudget?: number };

export function codemodeOf(settings: { defaultTools?: readonly string[]; codemode?: { mode?: string; inlineBudget?: number } }): WorkerCodemode {
  const entries = settings.defaultTools ?? [];
  let enabled = false;
  for (const entry of entries) { if (entry === "codemode" || entry === "+codemode") enabled = true; else if (entry === "-codemode") enabled = false; }
  const budget = settings.codemode?.inlineBudget;
  return {
    enabled,
    only: enabled && settings.codemode?.mode === "only",
    ...(typeof budget === "number" && Number.isFinite(budget) && budget > 0 ? { inlineBudget: Math.floor(budget) } : {}),
  };
}

const DEFAULT_HEAP_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_WORKERS = 2;
const SLOTS_KEY = Symbol.for("pi-worker-codemode.slots");

function maxWorkers() {
  const raw = Number(process.env.PI_CODEMODE_MAX_WORKERS);
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_WORKERS;
}

function acquireWorkerSlot() {
  const global = globalThis as Record<symbol, { active: number } | undefined>;
  const slots = (global[SLOTS_KEY] ??= { active: 0 });
  const limit = maxWorkers();
  if (slots.active >= limit) throw new Error(`Codemode worker limit (${limit}) reached; retry shortly`);
  slots.active++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slots.active = Math.max(0, slots.active - 1);
  };
}

// On globalThis, not module-local, for the reason given in mcp-tools.ts: a reloaded module must find the sandbox, not make a second.
const shared: { current?: { sandbox: CodemodeSandbox; extension: Extension<ToolRegistration> }; holders?: Set<string> } = ((globalThis as Record<symbol, any>)[Symbol.for("pi-worker-codemode")] ??= {});
/** The code mode extension every runtime installs, over one sandbox per process; a worker that is not to have it has it removed. */
export function workerCodemode(inlineBudget?: number) {
  shared.current ??= (() => {
    const sandbox = new CodemodeSandbox({ memoryLimitBytes: DEFAULT_HEAP_BYTES, acquireWorker: acquireWorkerSlot });
    return {
      sandbox,
      extension: createCodemodeExtension({
        sandbox,
        models: false,
        ...(typeof inlineBudget === "number" && Number.isFinite(inlineBudget) && inlineBudget > 0 ? { inlineBudget: Math.floor(inlineBudget) } : {}),
      }) as Extension<ToolRegistration>,
    };
  })();
  return shared.current.extension;
}

/**
 * What a new worker's agent takes from `config`. Without code mode the extension is removed, its tool and its prompt
 * section both. With it, `tools` is the code mode tool for a host that names the enabled tools (a role's list), and in
 * `only` mode the model is offered nothing else. Scripts call the worker's enabled tools through the same hooks as a
 * direct call, so a role's tool list and the guards' approvals still bound what a script can do.
 */
export function codemodeAgent(config: WorkerCodemode | undefined) {
  const extension = workerCodemode(config?.inlineBudget), tool = extension.tools![0];
  if (!config?.enabled) return { tools: [] as ToolRegistration[], agent: { extensions: { remove: [extension] } } };
  return { tools: [tool], agent: config.only ? { modelTools: [tool] } : {} };
}

export async function closeWorkerCodemode() {
  const closing = shared.current;
  shared.current = undefined;
  await closing?.sandbox.close();
}
/** As `holdWorkerMcp`: `holder` uses the sandbox. */
export function holdWorkerCodemode(holder: string) { (shared.holders ??= new Set()).add(holder); }
/** As `releaseWorkerMcp`: the last holder closes the sandbox. */
export async function releaseWorkerCodemode(holder: string) {
  shared.holders?.delete(holder);
  if (!shared.holders?.size) await closeWorkerCodemode();
}
