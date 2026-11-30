import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime } from "./durable-runtime.ts";

const TestState = defineDoc<{ value: number }>({ kind: "orchestrator.runtime-test", version: 1, scope: "session", initial: () => ({ value: 0 }), checkpointWhen: () => false });

function context(sessionId: string) {
  return {
    cwd: process.cwd(),
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "" },
    modelRegistry: { getAll: () => [], getProvider: () => undefined },
  } as any;
}

test("no-session runtime uses memory storage and shares concurrent opens", async () => {
  const ctx = context(`memory-${crypto.randomUUID()}`);
  assert.equal(await hasDurableRuntime(ctx, "pi-orchestrator"), false);
  const [first, second] = await Promise.all([getDurableRuntime(ctx, "pi-orchestrator"), getDurableRuntime(ctx, "pi-orchestrator")]);
  assert.equal(first.harness, second.harness);
  assert.equal(await hasDurableRuntime(ctx, "pi-orchestrator"), true);
  await first.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 7; }, BACKGROUND_CONTEXT);
  assert.equal((await second.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 7);
  await closeDurableRuntime(ctx, "pi-orchestrator");
  assert.equal(await hasDurableRuntime(ctx, "pi-orchestrator"), false);
});

test("the session runs on the planner while planning, the executor once approved, and its own model when the mode ends", async () => {
  const { default: orchestrator } = await import("./index.ts");
  const commands: Record<string, any> = {}, tools: Record<string, any> = {}, handlers: Record<string, Function> = {};
  const models: Record<string, any> = { "s/own": { provider: "s", id: "own" }, "a/plan": { provider: "a", id: "plan" }, "b/run": { provider: "b", id: "run" } };
  let model = models["s/own"], thinking = "medium";
  const switched: string[] = [], notes: string[] = [];
  let active = ["read", "bash", "edit"];
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; }, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; },
    getAllTools: () => ["read", "grep", "find", "ls", "bash", "edit", "write", "orchestrator_plan", "orchestrator_review", "orchestrator_dispatch"].map((name) => ({ name })),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; }, sendMessage: () => {},
    setModel: async (next: any) => { model = next; switched.push(`${next.provider}/${next.id}`); return next.id !== "gone"; },
    getThinkingLevel: () => thinking, setThinkingLevel: (level: string) => { thinking = level; },
  };
  orchestrator(pi as any);
  const ctx = { ...context(`memory-${crypto.randomUUID()}`), hasUI: true, tools: [], get model() { return model; },
    modelRegistry: { getAll: () => [], getProvider: () => undefined, find: (provider: string, id: string) => models[`${provider}/${id}`] },
    ui: { notify: (text: string) => notes.push(text), confirm: async () => true, setStatus: () => {} } } as any;
  try {
    await commands.orchestrator.handler("planner a/plan high", ctx);
    await commands.orchestrator.handler("executor b/run", ctx);
    assert.deepEqual(switched, [], "roles apply only in orchestrator mode");
    await tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, ctx);
    assert.deepEqual([switched.at(-1), thinking], ["a/plan", "high"]);
    await commands.orchestrator.handler("approve", ctx);
    assert.equal(switched.at(-1), "b/run");
    await tools.orchestrator_review.execute("t", { action: "complete_step", stepId: "one", evidence: "ok" }, undefined, undefined, ctx);
    await tools.orchestrator_review.execute("t", { action: "finish", evidence: "done" }, undefined, undefined, ctx);
    assert.deepEqual([switched.at(-1), thinking], ["s/own", "medium"]);
    await commands.orchestrator.handler("planner nope", ctx);
    assert.match(notes.at(-1)!, /provider\/id/);
    await commands.orchestrator.handler("models", ctx);
    assert.match(notes.at(-1)!, /Planner: a\/plan \(high\)\nExecutor: b\/run/);
    // A planner that is missing leaves the session on its model and says so.
    await commands.orchestrator.handler("planner x/missing", ctx);
    await commands.orchestrator.handler("on", ctx);
    assert.equal(model.id, "own");
    assert.match(notes.at(-2)!, /x\/missing is not available/);
    await commands.orchestrator.handler("off", ctx);
  } finally {
    await closeDurableRuntime(ctx, "pi-orchestrator");
  }
});

test("an open or close in flight is shared with another copy of the module, as after a /reload", async () => {
  const copy = "./durable-runtime.ts?copy";
  const other: typeof import("./durable-runtime.ts") = await import(copy);
  const ctx = context(`memory-${crypto.randomUUID()}`);
  const opening = getDurableRuntime(ctx, "pi-orchestrator");
  assert.equal(await other.hasDurableRuntime(ctx, "pi-orchestrator"), true);
  await opening;
  await other.closeDurableRuntime(ctx, "pi-orchestrator");
  assert.equal(await hasDurableRuntime(ctx, "pi-orchestrator"), false);
  // A close from the other copy while this one is still opening wins: the opener is refused, never handed a closed one.
  const reopening = getDurableRuntime(ctx, "pi-orchestrator");
  await other.closeDurableRuntime(ctx, "pi-orchestrator");
  await assert.rejects(reopening, /closed while opening/);
  assert.equal(await hasDurableRuntime(ctx, "pi-orchestrator"), false);
  assert.equal(await other.hasDurableRuntime(ctx, "pi-orchestrator"), false);
});

/** One orchestrator instance on a fake Pi: `setModel` fails for models named in `failing`, and throws with `throwOnSwitch`. */
async function orchestratorHarness() {
  const { default: orchestrator } = await import("./index.ts");
  const commands: Record<string, any> = {}, tools: Record<string, any> = {}, handlers: Record<string, Function> = {};
  const models: Record<string, any> = { "s/own": { provider: "s", id: "own" }, "a/plan": { provider: "a", id: "plan" }, "b/run": { provider: "b", id: "run" } };
  const state = { model: models["s/own"], notes: [] as string[], failing: new Set<string>(), throwOnSwitch: false, confirm: async () => true, executeTool: async (..._args: any[]): Promise<any> => ({ result: { content: [], details: {} }, isError: false }) };
  let active = ["read", "bash", "edit", "ffgrep", "docs_lookup"];
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; }, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; },
    getAllTools: () => ["read", "bash", "edit", "ffgrep", "docs_lookup", "orchestrator_plan", "orchestrator_review", "orchestrator_dispatch", "teamwork_workflow"].map((name) => ({ name, ...(name === "docs_lookup" ? { annotations: { readOnlyHint: true } } : {}) })),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; }, sendMessage: () => {},
    setModel: async (next: any) => { if (state.throwOnSwitch) throw new Error("switch broke"); if (state.failing.has(`${next.provider}/${next.id}`)) return false; state.model = next; return true; },
    getThinkingLevel: () => "medium", setThinkingLevel: () => {},
  };
  orchestrator(pi as any);
  const make = (sessionId = `memory-${crypto.randomUUID()}`, dir = "") => ({ cwd: process.cwd(), hasUI: true, get model() { return state.model; },
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => dir },
    get tools() { return [{ name: "teamwork_workflow" }, { name: "swarm" }]; }, executeTool: (...args: any[]) => state.executeTool(...args),
    modelRegistry: { getAll: () => [], getProvider: () => undefined, find: (provider: string, id: string) => models[`${provider}/${id}`] },
    ui: { notify: (text: string) => state.notes.push(text), confirm: () => state.confirm(), setStatus: () => {} } }) as any;
  const ctx = make();
  const run = (command: string, c = ctx) => commands.orchestrator.handler(command, c);
  const plan = (c = ctx) => tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, c);
  const review = (action: string, stepId?: string, c = ctx) => tools.orchestrator_review.execute("t", { action, stepId, evidence: "e" }, undefined, undefined, c);
  const blocked = async (c = ctx) => Boolean((await handlers.tool_call({ toolName: "bash" }, c))?.block);
  const start = async (c = ctx) => { handlers.session_start({}, c); };
  const close = async () => { await handlers.session_shutdown({ reason: "quit" }, ctx); };
  await start();
  return { state, ctx, make, run, plan, review, blocked, start, close, tools, handlers, active: () => active };
}

test("write tools stay blocked while the state is loading or failed to load", async () => {
  const h = await orchestratorHarness();
  try {
    // A session directory under a regular file: the state database cannot even be looked up.
    const broken = h.make(undefined, `${new URL(import.meta.url).pathname}/sessions`);
    await h.start(broken);
    assert.equal(await h.blocked(broken), true);
    await h.start();
    assert.equal(await h.blocked(), false);
  } finally { await h.close(); }
});

test("a load begun by an earlier session start does not overwrite the later session", async () => {
  const h = await orchestratorHarness();
  const old = h.make();
  try {
    await h.plan(old);
    assert.equal(await h.blocked(old), true);
    await h.start(old);
    const fresh = h.make();
    await h.start(fresh);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await h.blocked(fresh), false);
  } finally { await h.handlers.session_shutdown({ reason: "quit" }, old); await h.close(); }
});

test("a command that waits for a recovery-only load still opens the durable state", async () => {
  const h = await orchestratorHarness();
  try {
    await h.start();
    await h.run("planner a/plan");
    assert.match(h.state.notes.at(-1)!, /planner: a\/plan/);
  } finally { await h.run("planner off"); await h.close(); }
});

test("approval refuses a plan replaced while the confirmation was open", async () => {
  const h = await orchestratorHarness();
  try {
    await h.plan();
    h.state.confirm = async () => { await h.plan(); return true; };
    await h.run("approve");
    assert.match(h.state.notes.at(-1)!, /plan changed/);
    assert.equal(await h.blocked(), true);
  } finally { await h.run("off"); await h.close(); }
});

test("a phase without a role runs on the session's model, and a failed restore is retried", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("planner a/plan");
    await h.plan();
    assert.equal(h.state.model.id, "plan");
    await h.run("approve");
    assert.equal(h.state.model.id, "own", "no executor: execution goes back to the session's model");
    await h.review("replan");
    assert.equal(h.state.model.id, "plan");
    await h.run("planner off");
    assert.equal(h.state.model.id, "own", "clearing the planner while planning goes back too");
    await h.run("planner a/plan");
    h.state.failing.add("s/own");
    await h.run("off");
    assert.equal(h.state.model.id, "plan");
    h.state.failing.clear();
    await h.run("on");
    await h.run("off");
    assert.equal(h.state.model.id, "own", "the session's model survives a failed restore");
  } finally { await h.run("planner off"); await h.close(); }
});

test("a reload revokes approval and the executor model with it", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("executor b/run");
    await h.plan();
    await h.run("approve");
    assert.equal(h.state.model.id, "run");
    await h.start();
    await h.blocked();
    assert.equal(h.state.model.id, "own", "planning again runs on the session's model, not the executor");
  } finally { await h.run("off"); await h.run("executor off"); await h.close(); }
});

test("a role switch that fails keeps no restore target, so a model the user picks stays", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("planner x/missing");
    await h.run("on");
    h.state.model = { provider: "b", id: "run" };
    await h.run("off");
    assert.equal(h.state.model.id, "run");
  } finally { await h.run("planner off"); await h.close(); }
});

test("finish needs execution approved in this runtime", async () => {
  const h = await orchestratorHarness();
  try {
    await h.plan();
    await h.run("approve");
    await h.review("complete_step", "one");
    await h.start();
    await assert.rejects(h.review("finish"), /no approved active plan/);
  } finally { await h.run("off"); await h.close(); }
});

test("teamwork workflows a plan dispatched are cancelled when it loses approval, or named when they cannot be", async () => {
  const h = await orchestratorHarness();
  const key = Symbol.for("pi-teamwork.host"), host = globalThis as Record<symbol, unknown>;
  const cancelled: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { cancelled.push([...ids]); } };
    // The wait for the workflow stops, the workflow does not: only an update has carried its id.
    h.state.executeTool = async (_name, _args, options) => { options.onUpdate({ content: [], details: { id: "w1" } }); return { result: { content: [], details: {} }, isError: true }; };
    const dispatch = () => h.tools.orchestrator_dispatch.execute("t", { tool: "teamwork_workflow", arguments: {} }, undefined, undefined, h.ctx);
    await h.plan();
    await h.run("approve");
    await dispatch();
    await h.review("replan");
    assert.deepEqual(cancelled, [["w1"]]);
    await h.run("approve");
    await dispatch();
    delete host[key];
    await h.run("off");
    assert.match(h.state.notes.at(-2)!, /could not cancel teamwork workflows w1/);
  } finally { delete host[key]; await h.close(); }
});

test("plan mode keeps the session's read-only tools, whatever their names; approval brings back every tool it had", async () => {
  const h = await orchestratorHarness();
  try {
    await h.plan();
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "ffgrep", "orchestrator_plan", "read"]);
    for (const toolName of ["ffgrep", "docs_lookup"]) assert.equal(await h.handlers.tool_call({ toolName }, h.ctx), undefined, toolName);
    assert.equal(await h.blocked(), true);
    await h.run("approve");
    assert.deepEqual([...h.active()].sort(), ["bash", "docs_lookup", "edit", "ffgrep", "orchestrator_dispatch", "orchestrator_plan", "orchestrator_review", "read"]);
    await h.run("off");
    assert.deepEqual(h.active(), ["read", "bash", "edit", "ffgrep", "docs_lookup"]);
  } finally { await h.run("off"); await h.close(); }
});

test("swarm workers a plan dispatched are stopped when it loses approval", async () => {
  const h = await orchestratorHarness();
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { id: "wk1" } }, isError: false });
    await h.plan();
    await h.run("approve");
    await h.tools.orchestrator_dispatch.execute("t", { tool: "swarm", arguments: { action: "status" } }, undefined, undefined, h.ctx);
    await h.tools.orchestrator_dispatch.execute("t", { tool: "swarm", arguments: { action: "add", name: "w", brief: "b" } }, undefined, undefined, h.ctx);
    await h.run("off");
    assert.deepEqual(stopped, [["wk1"]]);
  } finally { delete host[key]; await h.close(); }
});

test("a lock left by a Pi that exited is reclaimed", async () => {
  const { mkdtemp, readdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "pi-orchestrator-lock-"));
  const ctx = { ...context("disk"), sessionManager: { getSessionId: () => "disk", getSessionDir: () => dir } };
  try {
    await getDurableRuntime(ctx, "pi-orchestrator");
    await closeDurableRuntime(ctx, "pi-orchestrator");
    const sqlite = (await readdir(dir)).find((name) => name.endsWith(".sqlite"))!;
    await writeFile(join(dir, `${sqlite}.lock`), String(spawnSync(process.execPath, ["-e", ""]).pid!));
    await getDurableRuntime(ctx, "pi-orchestrator");
    await closeDurableRuntime(ctx, "pi-orchestrator");
    assert.deepEqual((await readdir(dir)).filter((name) => name.includes(".lock")), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the state is saved even when the model switch throws", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("planner a/plan");
    h.state.throwOnSwitch = true;
    await assert.rejects(h.plan(), /switch broke/);
    h.state.throwOnSwitch = false;
    await h.start();
    assert.equal(await h.blocked(), true, "the plan was saved, so plan mode survives the reload");
  } finally { h.state.failing.clear(); await h.run("off"); await h.run("planner off"); await h.close(); }
});

test("direct teamwork_workflow and swarm calls during an approved plan are cancelled when approval ends", async () => {
  const h = await orchestratorHarness();
  const twKey = Symbol.for("pi-teamwork.host"), swKey = Symbol.for("pi-swarm.host");
  const host = globalThis as Record<symbol, unknown>;
  const cancelledTw: string[][] = [], cancelledSw: string[][] = [];
  try {
    host[twKey] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { cancelledTw.push([...ids]); } };
    host[swKey] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { cancelledSw.push([...ids]); } };
    await h.plan();
    await h.run("approve");
    h.handlers.tool_execution_update({ type: "tool_execution_update", toolCallId: "c1", toolName: "teamwork_workflow", args: {}, partialResult: { details: { id: "direct-w1" } } }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c1", toolName: "teamwork_workflow", input: {}, content: [], details: {}, isError: true }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c2", toolName: "swarm", input: { action: "add" }, content: [], details: { id: "direct-wk1" }, isError: false }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c3", toolName: "swarm", input: { action: "add" }, content: [], details: { id: "direct-wk2" }, isError: false }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c4", toolName: "swarm", input: { action: "stop" }, content: [], details: { worker: "direct-wk2" }, isError: false }, h.ctx);
    // A direct swarm add that started while approved and finished after /orchestrator off is cancelled immediately.
    h.handlers.tool_execution_start({ type: "tool_execution_start", toolCallId: "c5", toolName: "swarm", args: { action: "add" } }, h.ctx);
    await h.run("off");
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c5", toolName: "swarm", input: { action: "add" }, content: [], details: { id: "racing-wk" }, isError: false }, h.ctx);
    assert.deepEqual(cancelledTw, [["direct-w1"]]);
    assert.deepEqual(cancelledSw, [["direct-wk1"], ["racing-wk"]]);
  } finally { delete host[twKey]; delete host[swKey]; await h.close(); }
});
