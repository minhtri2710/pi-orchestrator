import { access } from "node:fs/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Api, type AssistantMessageEventStream, type Model, type MutableModels, type ProviderStreams } from "@earendil-works/pi-ai";
import { Harness, createRegistry, type Extension, type Harness as DurableHarness, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { databasePath, openSessionStore, type SessionStore } from "./session-store.ts";

// This file installs standalone with its package, so no shared module can hold it: pi-orchestrator, pi-swarm and
// pi-teamwork carry byte-identical copies, and each package's sync.test.ts fails when they drift. (`settling` keys are
// the host package's id type: swarm's submission ids, teamwork's workflow ids.)
export type DurableRuntime = { harness: DurableHarness; registry: Registry; models: MutableModels; settling: Set<string | number> };
type CachedRuntime = DurableRuntime & { sessionId: string; releaseLock: () => Promise<void>; persistent: boolean };
const KEY = Symbol.for("pi-durable-extension.runtimes");
// Opens and closes in flight, process-wide like the runtimes, so an instance started by /reload sees them too.
const pending: Map<string, Promise<CachedRuntime>> = ((globalThis as Record<symbol, any>)[Symbol.for("pi-durable-extension.opening")] ??= new Map());
const closing: Map<string, Promise<void>> = ((globalThis as Record<symbol, any>)[Symbol.for("pi-durable-extension.closing")] ??= new Map());

function runtimes(): Map<string, CachedRuntime> {
  const global = globalThis as typeof globalThis & { [KEY]?: Map<string, CachedRuntime> };
  return (global[KEY] ??= new Map());
}

function syncModels(target: MutableModels, source: ModelRegistry) {
  const groups = new Map<string, Model<Api>[]>();
  for (const model of source.getAll()) {
    const models = groups.get(model.provider) ?? [];
    models.push(model);
    groups.set(model.provider, models);
  }
  for (const provider of target.getProviders()) if (!groups.has(provider.id)) target.deleteProvider(provider.id);
  for (const [id, models] of groups) {
    const sourceProvider = source.getProvider(id);
    const api: ProviderStreams = {
      stream: (model, context, options) => source.stream(model, context, options) as AssistantMessageEventStream,
      streamSimple: (model, context, options) => source.streamSimple(model, context, options),
    };
    target.setProvider(createProvider<Api>({
      id,
      name: sourceProvider?.name ?? id,
      baseUrl: sourceProvider?.baseUrl,
      headers: sourceProvider?.headers,
      auth: {
        apiKey: {
          name: `Pi session auth (${id})`,
          async check() {
            return models.some((model) => source.hasConfiguredAuth(model)) ? { type: "api_key", source: "Pi session" } : undefined;
          },
          async resolve() {
            const model = models.find((candidate) => source.hasConfiguredAuth(candidate));
            if (!model) return undefined;
            const result = await source.getApiKeyAndHeaders(model);
            return result.ok
              ? { auth: { apiKey: result.apiKey, headers: result.headers, baseUrl: result.baseUrl }, env: result.env, source: "Pi session" }
              : undefined;
          },
        },
      },
      models,
      api,
    }));
  }
}

export async function hasDurableRuntime(ctx: ExtensionContext, namespace: string) {
  const { path, persistent } = databasePath(ctx, namespace);
  if (runtimes().has(path) || pending.has(path)) return true;
  if (!persistent) return false;
  try { await access(path); return true; }
  catch (error: any) { if (error.code === "ENOENT") return false; throw error; }
}

/** `options` apply when the runtime is created; a runtime already open keeps the settings it was opened with. */
export async function getDurableRuntime(ctx: ExtensionContext, namespace: string, extensions: readonly Extension<ToolRegistration>[] = [], options: { afterFailedRun?: "continue" } = {}): Promise<DurableRuntime> {
  const { sessionId, path } = databasePath(ctx, namespace);
  let cached: CachedRuntime | undefined;
  const closingRuntime = closing.get(path);
  if (closingRuntime) await closingRuntime;
  cached = runtimes().get(path);
  if (!cached) {
    let opening = pending.get(path);
    if (!opening) {
      opening = createDurableRuntime(ctx, namespace, sessionId, path, extensions, options);
      pending.set(path, opening);
    }
    try { cached = await opening; }
    finally { if (pending.get(path) === opening) pending.delete(path); }
  }
  // A close that began while this open ran is a shutdown: its closer takes this runtime, so it is not reopened.
  const closingAgain = closing.get(path);
  if (closingAgain) { await closingAgain; throw new Error("Durable runtime closed while opening"); }
  if (runtimes().get(path) !== cached) throw new Error("Durable runtime closed while opening");
  if (cached.sessionId !== sessionId) throw new Error("Durable session identity mismatch");
  // An install publishes a new registry, which wakes every call parked at a gate, so only a missing extension is
  // installed. One already there by name stays, also the copy an instance before /reload installed: the guards and the
  // board keep their per-instance state on globalThis, so an earlier copy reaches the live instance.
  for (const extension of extensions) if (!cached.registry.snapshot().extension(extension.name)) cached.registry.install(extension);
  syncModels(cached.models, ctx.modelRegistry);
  cached.harness.resume();
  return cached;
}

async function createDurableRuntime(ctx: ExtensionContext, namespace: string, sessionId: string, path: string, extensions: readonly Extension<ToolRegistration>[], options: { afterFailedRun?: "continue" }): Promise<CachedRuntime> {
  let store: SessionStore | undefined;
  try {
    store = await openSessionStore(ctx, namespace);
    const registry = createRegistry();
    for (const extension of extensions) registry.install(extension);
    const models = createModels();
    syncModels(models, ctx.modelRegistry);
    const harness = await Harness.open(store.storage, { models: () => models, registry, env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? ctx.cwd }), settings: { restartLimit: 3, ...options } }, BACKGROUND_CONTEXT);
    const runtime = { harness, registry, models, sessionId, releaseLock: store.releaseLock, persistent: store.persistent, settling: new Set<string | number>() };
    runtimes().set(path, runtime);
    harness.resume();
    return runtime;
  } catch (error) { await store?.storage.close(BACKGROUND_CONTEXT).catch(() => {}); await store?.releaseLock(); throw error; }
}

/** Whether `runtime` is still the open one for this session, so a caller racing a shutdown does not keep a closed one. */
export function isOpen(ctx: ExtensionContext, namespace: string, runtime: DurableRuntime) { const { path } = databasePath(ctx, namespace); return runtimes().get(path) === runtime && !closing.has(path); }

export async function closeDurableRuntime(ctx: ExtensionContext, namespace: string) {
  const { path } = databasePath(ctx, namespace);
  const alreadyClosing = closing.get(path);
  if (alreadyClosing) return alreadyClosing;
  const found = runtimes().get(path), opening = pending.get(path);
  if (!found && !opening) return;
  // Registered before any await, so an open that finishes meanwhile sees the close and waits for it.
  const closingRuntime = (async () => {
    const runtime = found ?? await opening!.catch(() => undefined);
    if (!runtime) return;
    if (runtimes().get(path) === runtime) runtimes().delete(path);
    try { await runtime.harness.close(BACKGROUND_CONTEXT); }
    finally { await runtime.releaseLock(); }
  })().finally(() => closing.delete(path));
  closing.set(path, closingRuntime);
  await closingRuntime;
}
