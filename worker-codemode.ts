import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

/**
 * Whether workers get code mode, and whether it is the only tool the model is offered, as Pi's settings say for the
 * session itself: `defaultTools` names `codemode` (a plain entry, or `+codemode` / `-codemode` applied in order), and
 * `codemode.mode: "only"` hides every other tool from the model, which then reaches them through scripts. Read when a
 * worker is created and stored with it, so a later change of the settings leaves running workers as they were.
 */
export type WorkerCodemode = { enabled: boolean; only: boolean };

export function codemodeOf(settings: { defaultTools?: readonly string[]; codemode?: { mode?: string } }): WorkerCodemode {
  const entries = settings.defaultTools ?? [];
  let enabled = false;
  for (const entry of entries) { if (entry === "codemode" || entry === "+codemode") enabled = true; else if (entry === "-codemode") enabled = false; }
  return { enabled, only: enabled && settings.codemode?.mode === "only" };
}

// On globalThis, not module-local, for the reason given in mcp-tools.ts: a reloaded module must find the sandbox, not make a second.
const shared: { current?: { sandbox: CodemodeSandbox; extension: Extension<ToolRegistration> }; holders?: Set<string> } = ((globalThis as Record<symbol, any>)[Symbol.for("pi-worker-codemode")] ??= {});
/** The code mode extension every runtime installs, over one sandbox per process; a worker that is not to have it has it removed. */
export function workerCodemode() {
  shared.current ??= (() => {
    const sandbox = new CodemodeSandbox();
    return { sandbox, extension: createCodemodeExtension({ sandbox, models: false }) as Extension<ToolRegistration> };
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
  const extension = workerCodemode(), tool = extension.tools![0];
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
