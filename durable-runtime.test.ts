import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { closeDurableRuntime, getDurableRuntime, hasDurableRuntime } from "./durable-runtime.ts";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { writeConfig, type Config } from "./orchestrator-utils.ts";

// Tests never read the real agent directory; each harness starts from its own config, approval gate on unless a test turns auto on.
const AGENT_DIR = mkdtempSync(join(tmpdir(), "orchestrator-agent-"));
process.once("exit", () => rmSync(AGENT_DIR, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
initTheme("dark");
const setConfig = (config: Config = { autoApprove: false }) => writeConfig(join(AGENT_DIR, "pi-orchestrator.json"), config);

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
  setConfig();
  const { default: orchestrator } = await import("./index.ts");
  const commands: Record<string, any> = {}, tools: Record<string, any> = {}, handlers: Record<string, Function> = {};
  const models: Record<string, any> = { "s/own": { provider: "s", id: "own" }, "a/plan": { provider: "a", id: "plan" }, "b/run": { provider: "b", id: "run" } };
  let model = models["s/own"], thinking = "medium";
  const switched: string[] = [], notes: string[] = [];
  let active = ["read", "bash", "edit"];
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; }, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; },
    getAllTools: () => ["read", "grep", "find", "ls", "bash", "edit", "write", "orchestrator_plan", "orchestrator_review"].map((name) => ({ name })),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; }, sendMessage: () => {}, registerMessageRenderer: () => {}, registerEntryRenderer: () => {}, appendEntry: () => {},
    setModel: async (next: any) => { model = next; switched.push(`${next.provider}/${next.id}`); return next.id !== "gone"; },
    getThinkingLevel: () => thinking, setThinkingLevel: (level: string) => { thinking = level; }, getSettings: () => ({}),
  };
  orchestrator(pi as any);
  let footer: any;
  const base = context(`memory-${crypto.randomUUID()}`);
  const ctx = { ...base, sessionManager: { ...base.sessionManager, getCwd: () => "/w", getSessionName: () => undefined, getEntries: () => [], getEntryCount: () => 0, getLeafId: () => null }, getContextUsage: () => undefined,
    hasUI: true, tools: [], get model() { return model; },
    modelRegistry: { getAll: () => [], getProvider: () => undefined, isUsingOAuth: () => false, find: (provider: string, id: string) => models[`${provider}/${id}`] },
    ui: { notify: (text: string) => notes.push(text), confirm: async () => true, setStatus: () => {}, setWidget: () => {}, setFooter: (factory: any) => { footer = factory; } } } as any;
  const data = { getGitBranch: () => null, getExtensionStatuses: () => new Map(), getAvailableProviderCount: () => 1, onBranchChange: () => () => {} };
  const modelSlot = () => stripVTControlCharacters(footer?.({ requestRender() {} }, {}, data).render(120)[1]).trim().split(/ {2,}/).at(-1);
  try {
    await commands.orchestrator.handler("planner a/plan high", ctx);
    await commands.orchestrator.handler("executor b/run", ctx);
    assert.deepEqual(switched, [], "roles apply only in orchestrator mode");
    await tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, ctx);
    assert.deepEqual([switched.at(-1), thinking], ["a/plan", "high"]);
    assert.equal(modelSlot(), "planning · plan");
    await commands.orchestrator.handler("approve", ctx);
    assert.equal(switched.at(-1), "b/run");
    assert.equal(modelSlot(), "executing · run");
    await tools.orchestrator_review.execute("t", { action: "complete_step", stepId: "one", evidence: "ok" }, undefined, undefined, ctx);
    await tools.orchestrator_review.execute("t", { action: "finish", evidence: "done" }, undefined, undefined, ctx);
    assert.deepEqual([switched.at(-1), thinking], ["s/own", "medium"]);
    assert.equal(footer, undefined, "Pi's own footer comes back when the mode ends");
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
async function orchestratorHarness(config?: Config) {
  setConfig(config);
  const { default: orchestrator } = await import("./index.ts");
  const commands: Record<string, any> = {}, tools: Record<string, any> = {}, handlers: Record<string, Function> = {};
  const models: Record<string, any> = { "s/own": { provider: "s", id: "own" }, "a/plan": { provider: "a", id: "plan" }, "b/run": { provider: "b", id: "run" } };
  const renderers: Record<string, Function> = {};
  let releaseModelGate: (() => void) | undefined;
  const state = { model: models["s/own"], notes: [] as string[], entries: [] as { type: string; data: any }[], sent: [] as { content: string; deliverAs?: string; details?: any }[], failing: new Set<string>(), widget: undefined as string[] | undefined, throwOnSwitch: false, gate: undefined as Promise<void> | undefined, waiting: 0, thinking: "medium", confirm: async () => true, executeTool: async (..._args: any[]): Promise<any> => ({ result: { content: [], details: {} }, isError: false }) };
  let active = ["read", "bash", "edit", "ffgrep", "docs_lookup"];
  const pi = {
    on: (name: string, fn: Function) => { handlers[name] = fn; }, registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; },
    getAllTools: () => ["read", "bash", "edit", "ffgrep", "docs_lookup", "codemode", "orchestrator_plan", "orchestrator_review", "orchestrator_direct", "teamwork_workflow"].map((name) => ({ name, ...(name === "docs_lookup" ? { annotations: { readOnlyHint: true } } : {}), ...(name === "codemode" ? { reachesTools: () => "all" } : {}) })),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; }, sendMessage: (message: any, options: any) => { state.sent.push({ content: message.content, deliverAs: options?.deliverAs, details: message.details }); }, registerMessageRenderer: (name: string, fn: Function) => { renderers[name] = fn; }, registerEntryRenderer: (name: string, fn: Function) => { renderers[name] = fn; }, appendEntry: (type: string, data: unknown) => { state.entries.push({ type, data }); },
    setModel: async (next: any) => { if (state.gate) { state.waiting++; await state.gate; } if (state.throwOnSwitch) throw new Error("switch broke"); if (state.failing.has(`${next.provider}/${next.id}`)) return false; state.model = next; return true; },
    getThinkingLevel: () => state.thinking, setThinkingLevel: (level: string) => { state.thinking = level; },
  };
  orchestrator(pi as any);
  const make = (sessionId = `memory-${crypto.randomUUID()}`, dir = "") => ({ cwd: process.cwd(), hasUI: true, mode: config?.enabled ? "tui" : undefined, get model() { return state.model; },
    sessionManager: { getSessionId: () => sessionId, getSessionDir: () => dir },
    get tools() { return [{ name: "teamwork_workflow" }, { name: "swarm" }]; }, executeTool: (...args: any[]) => state.executeTool(...args),
    modelRegistry: { getAll: () => [], getProvider: () => undefined, find: (provider: string, id: string) => models[`${provider}/${id}`] },
    ui: { notify: (text: string) => state.notes.push(text), confirm: () => state.confirm(), setStatus: () => {}, setWidget: (_key: string, widget: any) => { state.widget = typeof widget === "function" ? widget(undefined, { fg: (_color: string, text: string) => text, bold: (text: string) => text }).render(200) : widget; }, setFooter: () => {} } }) as any;
  const ctx = make();
  const gateModelSwitch = () => { state.gate = new Promise<void>((resolve) => { releaseModelGate = resolve; }); };
  const run = (command: string, c = ctx) => commands.orchestrator.handler(command, c);
  const plan = (c = ctx) => tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, c);
  const review = (action: string, stepId?: string, c = ctx) => tools.orchestrator_review.execute("t", { action, stepId, evidence: "e" }, undefined, undefined, c);
  const blocked = async (c = ctx) => Boolean((await handlers.tool_call({ toolName: "bash" }, c))?.block);
  /** A model's direct call of a dispatch tool, as Pi fires its events: `executeTool` stands in for the tool's own run. */
  let calls = 0;
  const direct = async (toolName: string, input: Record<string, unknown>, c = ctx) => {
    const toolCallId = `call-${++calls}`;
    handlers.tool_execution_start({ toolName, toolCallId }, c);
    const outcome = await state.executeTool(toolName, input, { onUpdate: (partial: any) => handlers.tool_execution_update({ toolName, toolCallId, partialResult: partial }, c) });
    await handlers.tool_result({ toolName, toolCallId, input, details: outcome.result.details, isError: outcome.isError }, c);
    handlers.tool_execution_end({ toolName, toolCallId }, c);
  };
  const start = async (c = ctx) => { handlers.session_start({}, c); };
  const shutdown = async (reason: string, c = ctx) => { await handlers.session_shutdown({ reason }, c); };
  const close = async () => { await shutdown("quit", ctx); };
  await start();
  return { state, ctx, make, run, plan, review, blocked, direct, start, shutdown, close, tools, handlers, renderers, active: () => active, setActive: (names: string[]) => { active = names; }, gateModelSwitch, releaseModelGate: () => releaseModelGate?.() };
}

/** The phase section the orchestrator adds to the system prompt options. */
async function guidance(h: { handlers: Record<string, Function>; ctx: unknown }) {
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  assert.equal(await h.handlers.before_agent_start(event, h.ctx), undefined, "no forced system prompt");
  return event.systemPromptOptions.sections.orchestrator;
}

test("tools the user turns on or off while the mode is on are kept: by plan mode's read-only filter, by execution, and when the mode ends", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("on");
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "ffgrep", "orchestrator_direct", "orchestrator_plan", "read"]);
    // As /config does: one tool off, one on. The added one writes, so plan mode must not run it.
    h.setActive(h.active().filter((name) => name !== "ffgrep").concat("teamwork_workflow"));
    await h.plan();
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "orchestrator_direct", "orchestrator_plan", "read"]);
    await h.run("approve");
    assert.deepEqual([...h.active()].sort(), ["bash", "docs_lookup", "edit", "orchestrator_plan", "orchestrator_review", "read", "teamwork_workflow"]);
    // Turned off during execution, and back to what the user chose when the mode ends.
    h.setActive(h.active().filter((name) => name !== "bash"));
    await h.run("off");
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "edit", "read", "teamwork_workflow"]);
    // A later session of the mode starts from the tools as they are now.
    await h.run("on");
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "orchestrator_direct", "orchestrator_plan", "read"]);
  } finally {
    await h.close();
  }
});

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

test("default plan mode fails closed when its durable store cannot open", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  // A read-only session directory: the recovery check sees no database (a fresh session), then opening one fails.
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-ro-"));
  chmodSync(dir, 0o500);
  const broken = h.make(undefined, dir);
  try {
    await h.start(broken);
    assert.equal(await h.blocked(broken), true);
  } finally { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); await h.close(); }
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
  } finally { await h.close(); }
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
  } finally { await h.close(); }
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
  } finally { await h.run("off"); await h.close(); }
});

test("a role switch that fails keeps no restore target, so a model the user picks stays", async () => {
  const h = await orchestratorHarness();
  try {
    await h.run("planner x/missing");
    await h.run("on");
    h.state.model = { provider: "b", id: "run" };
    await h.run("off");
    assert.equal(h.state.model.id, "run");
  } finally { await h.close(); }
});

test("the last step hands the plan to the planner, and only its review can finish it", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  try {
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await assert.rejects(h.review("finish"), /only from its review/);
    await assert.rejects(h.review("resume"), /already executing/);
    await h.review("complete_step", "one");
    assert.equal(h.state.model.id, "run");
    await h.review("complete_step", "two");
    assert.equal(h.state.model.id, "plan", "the review runs on the planner");
    assert.match(h.state.sent.at(-1)!.content, /^\[plan review\] Every step is done/);
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "ffgrep", "orchestrator_plan", "orchestrator_review", "read"]);
    assert.equal(await h.blocked(), true, "the review is read-only");
    assert.equal(await h.handlers.tool_call({ toolName: "orchestrator_review" }, h.ctx), undefined);
    await assert.rejects(h.review("complete_step", "two"), /executor/);
    await h.review("finish");
    assert.equal(h.state.model.id, "own");
  } finally { await h.run("off"); await h.close(); }
});

test("finish leaves plan mode on, empty, when the mode is on in new sessions, and off otherwise", async () => {
  for (const enabled of [true, false]) {
    const h = await orchestratorHarness({ autoApprove: true, enabled });
    try {
      await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, h.ctx);
      await h.review("complete_step", "one");
      await h.review("finish");
      assert.equal(await h.blocked(), enabled, enabled ? "plan mode waits for the next plan" : "the mode ended");
      assert.equal(h.active().includes("orchestrator_review"), false);
      assert.equal(h.state.widget, undefined, "no finished checklist is shown");
    } finally { await h.run("off"); await h.close(); }
  }
});

test("a user message pauses the executor without stopping its workers, and resume continues the plan", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { ids: ["wk1"] } }, isError: false });
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
    // The extension's own follow-ups and the executor's replies are not the user.
    await h.handlers.input({ source: "extension", text: "x" }, h.ctx);
    assert.equal(h.state.model.id, "run");
    assert.deepEqual(await h.handlers.input({ source: "interactive", text: "how far along?" }, h.ctx), { action: "continue" });
    assert.equal(h.state.model.id, "plan");
    assert.equal(await h.blocked(), true);
    assert.match(await guidance(h), /paused by a new user message/);
    assert.deepEqual(stopped, [], "the worker keeps running");
    await assert.rejects(h.review("complete_step", "one"), /executor/);
    // A restart keeps it paused even with auto-approval.
    await h.start();
    assert.equal(await h.blocked(), true);
    assert.equal(h.state.model.id, "plan");
    await h.review("resume");
    assert.equal(h.state.model.id, "run");
    assert.equal(await h.blocked(), false);
    assert.deepEqual(stopped, []);
    assert.match(await guidance(h), /EXECUTE phase/);
    await h.review("complete_step", "one");
    assert.deepEqual(h.state.widget, ["Plan · 1/2 done · g", "  \u25cf two: then"]);
  } finally { delete host[key]; await h.run("off"); await h.close(); }
  assert.equal(h.state.widget, undefined, "the checklist is cleared when the mode ends");
});

test("without auto-approval a restart revokes a paused plan: the planner cannot resume it and its workers stop", async () => {
  const h = await orchestratorHarness({ autoApprove: false, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { ids: ["wk1"] } }, isError: false });
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await h.run("approve");
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
    await h.handlers.input({ source: "interactive", text: "how far along?" }, h.ctx);
    assert.deepEqual(stopped, [], "the pause keeps the worker");
    await h.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(await h.blocked(), true);
    await assert.rejects(h.review("resume"), /no active plan|no paused plan|There is no/i);
    assert.deepEqual(stopped, [["wk1"]], "the restart stops what the plan dispatched");
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});

test("a worker whose dispatch finishes after a user message paused the plan is still recorded, and stops with the plan", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    // The user writes while the swarm call is still running: the plan pauses before its result is recorded.
    h.state.executeTool = async () => {
      await h.handlers.input({ source: "interactive", text: "how far along?" }, h.ctx);
      return { result: { content: [], details: { ids: ["wk1"] } }, isError: false };
    };
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
    assert.deepEqual(stopped, [], "a pause does not cancel a worker that was dispatched before it");
    await h.review("resume");
    await h.review("complete_step", "one");
    await h.review("complete_step", "two");
    await h.review("finish");
    assert.deepEqual(stopped, [["wk1"]], "it was recorded, so finishing the plan stops it");
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});

test("a review is due after the configured number of executor turns, and resume starts the count again", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" }, reviewEveryTurns: 2 });
  try {
    await h.plan();
    const done = { outcome: "completed" };
    await h.handlers.turn_end({ outcome: "aborted" }, h.ctx);
    await h.handlers.turn_end({ outcome: "error" }, h.ctx);
    await h.handlers.turn_end(done, h.ctx);
    assert.equal(h.state.model.id, "run", "aborted and failed turns were not counted");
    await h.handlers.turn_end(done, h.ctx);
    assert.equal(h.state.model.id, "plan");
    assert.match(h.state.sent.at(-1)!.content, /^\[plan review due\]/);
    assert.match(h.state.sent.at(-1)!.content, /Write tools \(bash, edit, write\) are off until you call orchestrator_review\(resume\)/);
    assert.match(await guidance(h), /REVIEW phase/);
    assert.match(await guidance(h), /Write tools \(bash, edit, write\) are off in this phase/);
    await h.review("resume");
    await h.handlers.turn_end(done, h.ctx);
    assert.equal(h.state.model.id, "run");
  } finally { await h.run("off"); await h.close(); }
});

test("a review request is not sent for a plan that was switched off while the pause ran", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" }, reviewEveryTurns: 1 });
  try {
    await h.plan();
    const turn = h.handlers.turn_end({ outcome: "completed" }, h.ctx);
    await h.run("off");
    await turn;
    assert.deepEqual(h.state.sent.filter((message) => message.content.startsWith("[plan review due]")), []);
  } finally { await h.close(); }
});

test("the plan's widget, messages and tool results are one line each and open to the whole plan", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  const keyHint = (_id: string, description: string) => description;
  const lines = (component: any): string[] => component.render(200).map((line: string) => line.trim()).filter(Boolean);
  const toolLines = (name: string, result: any, args: unknown, expanded: boolean, extra: object = {}) => lines(h.tools[name].renderResult(result, { expanded, isPartial: false }, theme, { isError: false, args, keyHint, ...extra }));
  const messageLines = (message: any, expanded: boolean) => { const component = h.renderers["pi-orchestrator"]({ customType: "pi-orchestrator", ...message }, { expanded, outputPad: 1, keyHint }, theme); return component && lines(component); };
  try {
    const recorded = await h.plan();
    assert.deepEqual(h.state.widget, ["Plan · 0/1 done · g", "  \u25cf one: do"]);
    assert.deepEqual(toolLines("orchestrator_plan", recorded, {}, false), ["Plan recorded · 1 step · auto-approved · 0/1 done (to expand)"]);
    assert.ok(toolLines("orchestrator_plan", recorded, {}, true).some((line: string) => line.includes("[running] do")), "expanded: the plan the model reads");
    const started = h.state.sent[0];
    assert.equal(started.details.title, "Executing plan · 0/1 done · \u25cf one");
    assert.deepEqual(messageLines(started, false), ["\u25cf Executing plan · 0/1 done · \u25cf one (to expand)"]);
    assert.ok(messageLines(started, true)!.some((line: string) => line.includes("Execute the approved plan only")));
    assert.equal(messageLines({ content: "no title" }, false), undefined, "a message without a title keeps Pi's rendering");
    assert.deepEqual(toolLines("orchestrator_review", { content: [{ type: "text", text: "There is no active plan" }] }, {}, false, { isError: true }), ["orchestrator_review There is no active plan"]);
    for (const name of ["orchestrator_plan", "orchestrator_review"]) assert.deepEqual(h.tools[name].renderCall({}, theme, {}).render(200), [], "the call row repeats nothing the result line says");
    const done = await h.review("complete_step", "one");
    assert.deepEqual(toolLines("orchestrator_review", done, { action: "complete_step", stepId: "one" }, false), ["\u2713 one done · 1/1 done · review (to expand)"]);
    assert.equal(recorded.details.steps[0].status, "running", "a result keeps the plan as it was when the tool returned");
    assert.equal(h.state.sent.at(-1)!.details.title, "Plan review · 1/1 done · review");
    assert.deepEqual(h.state.widget, ["Plan · 1/1 done · g · paused"]);
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator status shows the checklist, and approval still shows the whole plan", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  const confirmed: string[] = [];
  try {
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do", files: ["a.ts"], verify: ["npm test"], replanIf: ["it breaks"] }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await h.run("status");
    const shown = h.state.notes.at(-1)!;
    assert.match(shown, /^PLAN · approval required\nPlan · 0\/2 done · g\n  \u25cb one: do\n  \u25cb two: then$/);
    assert.doesNotMatch(shown, /npm test|a\.ts|it breaks/, "status leaves out what the approval dialog shows");
    const ctx = { ...h.ctx, ui: { ...h.ctx.ui, confirm: (_title: string, body: string) => { confirmed.push(body); return Promise.resolve(false); } } };
    await h.run("approve", ctx);
    assert.match(confirmed[0], /Verify: npm test/);
    assert.match(confirmed[0], /\(files: a\.ts\)/);
    assert.match(confirmed[0], /Replan if: it breaks/);
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator status in the TUI adds a markdown entry for the plan; the other modes get text", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  try {
    await h.plan();
    await h.run("status", { ...h.ctx, mode: "rpc" });
    assert.match(h.state.notes.at(-1)!, /^EXECUTE/);
    assert.equal(h.state.entries.length, 0);
    await h.run("status", { ...h.ctx, mode: "tui" });
    const entry = h.state.entries.at(-1)!;
    assert.equal(entry.type, "pi-orchestrator-status");
    assert.match(entry.data.markdown, /^\*\*EXECUTE · approved\*\* · 0\/1 done\n\n> g\n\n- \u25cf \*\*one\*\* do$/);
    const component = h.renderers["pi-orchestrator-status"]({ data: entry.data }, { expanded: false }, theme);
    const shown = component.render(80).map((line: string) => line.trim()).filter(Boolean);
    assert.ok(shown.some((line: string) => line.includes("one")) && shown.some((line: string) => line.includes("do")), shown.join("|"));
    assert.equal(h.renderers["pi-orchestrator-status"]({ data: {} }, { expanded: false }, theme), undefined);
  } finally { await h.run("off"); await h.close(); }
});

test("a result carries the running step, not the whole plan; the messages that hand the plan over and resume still carry it", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  const text = (result: any) => result.content[0].text as string;
  const steps = [{ id: "one", task: "alpha-task" }, { id: "two", task: "beta-task", files: ["b.ts"], verify: ["npm test"] }, { id: "three", task: "gamma-task" }];
  try {
    const recorded = text(await h.tools.orchestrator_plan.execute("t", { goal: "g", steps }, undefined, undefined, h.ctx));
    assert.match(recorded, /Auto-approved/);
    assert.doesNotMatch(recorded, /alpha-task|beta-task|gamma-task/, "the plan the model just wrote is not sent back");
    for (const task of ["alpha-task", "beta-task", "gamma-task"]) assert.match(h.state.sent[0].content, new RegExp(task), "the message that starts execution has the whole plan");
    const second = text(await h.review("complete_step", "one"));
    assert.match(second, /Running step:\n2\. \[running\] beta-task \(files: b\.ts\) Verify: npm test/);
    assert.doesNotMatch(second, /alpha-task|gamma-task/, "neither the finished step nor the ones to come");
    // A user message pauses the plan; resume hands it back to the executor, possibly long after the execution message.
    await h.handlers.input({ source: "interactive", text: "wait" }, h.ctx);
    const resumed = text(await h.review("resume"));
    // The finished step is one line; the steps still to run keep their task and checks.
    assert.match(resumed, /^1\. \[done\] one$/m);
    assert.doesNotMatch(resumed, /alpha-task/);
    for (const task of ["beta-task", "gamma-task"]) assert.match(resumed, new RegExp(task), "resume hands back the steps to run");
    assert.match(resumed, /2\. \[running\] beta-task \(files: b\.ts\) Verify: npm test/);
    assert.doesNotMatch(resumed, /Evidence:/, "the evidence is not sent back");
    const third = text(await h.review("complete_step", "two"));
    assert.match(third, /3\. \[running\] gamma-task/);
    assert.doesNotMatch(third, /alpha-task|beta-task/);
    const last = text(await h.review("complete_step", "three"));
    assert.doesNotMatch(last, /alpha-task|beta-task|gamma-task/);
    assert.match(last, /with the planner for review/);
    const review = h.state.sent.at(-1)!.content;
    assert.match(review, /^\[plan review\]/);
    for (const task of ["alpha-task", "beta-task", "gamma-task"]) assert.match(review, new RegExp(task), "the review message has the whole plan");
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
    const dispatch = () => h.direct("teamwork_workflow", {});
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
    assert.deepEqual([...h.active()].sort(), ["docs_lookup", "ffgrep", "orchestrator_direct", "orchestrator_plan", "read"]);
    for (const toolName of ["ffgrep", "docs_lookup", "codemode"]) assert.equal(await h.handlers.tool_call({ toolName }, h.ctx), undefined, toolName);
    assert.equal(await h.blocked(), true);
    await h.run("approve");
    assert.deepEqual([...h.active()].sort(), ["bash", "docs_lookup", "edit", "ffgrep", "orchestrator_plan", "orchestrator_review", "read"]);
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
    h.state.executeTool = async () => ({ result: { content: [], details: { ids: ["wk1"] } }, isError: false });
    await h.plan();
    await h.run("approve");
    await h.direct("swarm", { action: "read" });
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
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
  } finally { await h.run("off"); await h.close(); }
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
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c2", toolName: "swarm", input: { action: "add" }, content: [], details: { ids: ["direct-wk1"] }, isError: false }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c3", toolName: "swarm", input: { action: "add" }, content: [], details: { ids: ["direct-wk2"] }, isError: false }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c4", toolName: "swarm", input: { action: "stop" }, content: [], details: { worker: "direct-wk2" }, isError: false }, h.ctx);
    // teamwork_send starts a workflow like teamwork_workflow does, so its id is recorded too.
    h.handlers.tool_execution_update({ type: "tool_execution_update", toolCallId: "c6", toolName: "teamwork_send", args: {}, partialResult: { details: { id: "send-w1" } } }, h.ctx);
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c6", toolName: "teamwork_send", input: {}, content: [], details: {}, isError: true }, h.ctx);
    // A direct swarm add that started while approved and finished after /orchestrator off is cancelled immediately.
    h.handlers.tool_execution_start({ type: "tool_execution_start", toolCallId: "c5", toolName: "swarm", args: { action: "add" } }, h.ctx);
    await h.run("off");
    await h.handlers.tool_result({ type: "tool_result", toolCallId: "c5", toolName: "swarm", input: { action: "add" }, content: [], details: { ids: ["racing-wk"] }, isError: false }, h.ctx);
    assert.deepEqual(cancelledTw, [["direct-w1", "send-w1"]]);
    assert.deepEqual(cancelledSw, [["direct-wk1"], ["racing-wk"]]);
  } finally { delete host[twKey]; delete host[swKey]; await h.close(); }
});

test("auto-approval runs a recorded plan at once on the executor; a replan goes back to the planner and the next plan runs again", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  try {
    await h.run("on");
    assert.equal(h.state.model.id, "plan");
    assert.equal(await h.blocked(), true);
    const result = await h.plan();
    assert.match(result.content[0].text, /Auto-approved/);
    assert.equal(await h.blocked(), false);
    assert.equal(h.state.model.id, "run");
    assert.deepEqual([h.state.sent.length, h.state.sent[0].deliverAs], [1, "steer"]);
    assert.match(h.state.sent[0].content, /Current step: one/);
    await h.review("replan");
    assert.equal(h.state.model.id, "plan");
    assert.equal(await h.blocked(), true);
    await h.plan();
    assert.equal(await h.blocked(), false);
    assert.equal(h.state.model.id, "run");
    await h.run("auto off");
    await h.review("replan");
    await h.plan();
    assert.equal(await h.blocked(), true, "with auto off a plan waits for /orchestrator approve");
  } finally { await h.run("off"); await h.close(); }
});

test("enabled in the config turns the mode on in a session with no saved state, and only there", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  const settled = async (c = h.ctx) => { for (let i = 0; i < 100 && !(await h.blocked(c)); i++) await new Promise((resolve) => setTimeout(resolve, 5)); return h.blocked(c); };
  try {
    assert.equal(await settled(), true, "a new session starts in plan mode");
    await h.run("off");
    await h.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await h.blocked(), false, "a session with saved state keeps it");
    const headless = { ...h.make(), hasUI: false, mode: "print" };
    await h.start(headless);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await h.blocked(headless), false, "pi -p and RPC runs keep their write tools");
    await h.run("default off");
    const next = h.make();
    await h.start(next);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await h.blocked(next), false);
    await closeDurableRuntime(next, "pi-orchestrator");
    await closeDurableRuntime(headless, "pi-orchestrator");
  } finally { await h.run("off"); await h.close(); }
});

test("roles live in the agent config file; an invalid file turns auto-approval off and is never overwritten", async () => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const file = join(AGENT_DIR, "pi-orchestrator.json");
  const h = await orchestratorHarness({ autoApprove: true });
  try {
    await h.run("executor b/run high");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { autoApprove: true, executor: { model: "b/run", thinking: "high" } });
    await writeFile(file, "{");
    await h.run("models");
    assert.match(h.state.notes.at(-1)!, /invalid[\s\S]*Auto-approve: off/);
    await h.run("planner a/plan");
    assert.match(h.state.notes.at(-1)!, /fix .* first/);
    assert.equal(await readFile(file, "utf8"), "{");
    await h.plan();
    assert.equal(await h.blocked(), true);
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator models sets both roles on one screen and saves each change to the config file", async () => {
  const { readFile } = await import("node:fs/promises");
  (await import("@earendil-works/pi-coding-agent")).initTheme();
  const h = await orchestratorHarness({ autoApprove: true });
  const keys = { down: "\x1b[B", enter: "\r", escape: "\x1b" };
  const type = (view: any, text: string) => { for (const char of text) view.handleInput(char); };
  try {
    h.ctx.mode = "tui";
    h.ctx.modelRegistry.getAvailable = () => [{ provider: "a", id: "plan" }, { provider: "b", id: "run" }];
    h.ctx.ui.custom = async (factory: Function) => {
      let closed = false;
      const view = factory({ requestRender: () => {} }, { fg: (_color: string, text: string) => text }, {}, () => { closed = true; });
      view.handleInput(keys.enter); type(view, "plan"); view.handleInput(keys.enter);
      view.handleInput(keys.down); view.handleInput(keys.enter); view.handleInput(keys.enter);
      view.handleInput(keys.down); view.handleInput(keys.enter); type(view, "run"); view.handleInput(keys.enter);
      view.handleInput(keys.down); view.handleInput(keys.down); view.handleInput(keys.enter);
      const screen = view.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
      assert.match(screen, /Planner\s+a\/plan/);
      assert.match(screen, /Executor\s+b\/run/);
      view.handleInput(keys.escape);
      assert.equal(closed, true);
    };
    await h.run("models");
    assert.deepEqual(JSON.parse(await readFile(join(AGENT_DIR, "pi-orchestrator.json"), "utf8")), { autoApprove: false, planner: { model: "a/plan", thinking: "off" }, executor: { model: "b/run" } });
  } finally { await h.close(); }
});

test("with auto-approval a reload resumes an approved plan at its running step, on the executor, with its workers", async () => {
  const h = await orchestratorHarness({ autoApprove: true, executor: { model: "b/run" } });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { ids: ["wk1"] } }, isError: false });
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
    await h.review("complete_step", "one");
    await h.start();
    assert.equal(await h.blocked(), false);
    assert.equal(h.state.model.id, "run");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(stopped, [], "a resumed plan keeps the workers it dispatched");
    await h.review("complete_step", "two");
    await h.review("finish");
    assert.deepEqual(stopped, [["wk1"]]);
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});

test("with auto-approval a plan stopped by /orchestrator off stays read-only after on and a reload", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  try {
    await h.plan();
    await h.run("off");
    await h.run("on");
    await h.start();
    assert.equal(await h.blocked(), true);
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator models keeps a saved model without credentials in its list, and a change that changes nothing writes nothing", async () => {
  const { existsSync, rmSync: remove } = await import("node:fs");
  (await import("@earendil-works/pi-coding-agent")).initTheme();
  const file = join(AGENT_DIR, "pi-orchestrator.json");
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "gone/model" } });
  try {
    h.ctx.mode = "tui";
    h.ctx.modelRegistry.getAvailable = () => [{ provider: "a", id: "plan" }];
    h.ctx.ui.custom = async (factory: Function) => {
      const view = factory({ requestRender: () => {} }, { fg: (_color: string, text: string) => text }, {}, () => {});
      view.handleInput("\r");
      assert.match(view.render(120).join("\n").replace(/\x1b\[[0-9;]*m/g, ""), /→ gone\/model/);
      view.handleInput("\x1b"); view.handleInput("\x1b");
    };
    await h.run("models");
    remove(file);
    h.ctx.ui.custom = async (factory: Function) => {
      const view = factory({ requestRender: () => {} }, { fg: (_color: string, text: string) => text }, {}, () => {});
      view.handleInput("\x1b[B"); view.handleInput("\r");
      view.handleInput("\x1b");
    };
    await h.run("models");
    assert.equal(existsSync(file), false, "a thinking level for a role without a model writes no file");
  } finally { await h.close(); }
});

test("a batch swarm add records every worker, and /orchestrator approve refuses a plan in review", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { id: "a", ids: ["a", "b"] } }, isError: false });
    await h.plan();
    await h.direct("swarm", { action: "add", name: "w", n: 2, brief: "b" });
    // The only step done: the plan is in review and approval has nothing to run.
    await h.review("complete_step", "one");
    h.state.notes.length = 0;
    await h.run("approve");
    assert.match(h.state.notes.at(-1)!, /Every step is done/);
    assert.equal(await h.blocked(), true, "the review stays read-only");
    await h.review("replan");
    assert.deepEqual(stopped, [["a", "b"]]);
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});


test("orchestrator_direct gives the full tools to one request only, and only in plan mode without an approved plan", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  const direct = () => h.tools.orchestrator_direct.execute("t", { reason: "review" }, undefined, undefined, h.ctx);
  try {
    h.setActive([...h.active(), "teamwork_workflow"]);
    await h.run("on");
    assert.equal(await h.blocked(), true);
    assert.ok(h.active().includes("orchestrator_direct"));
    await direct();
    assert.equal(await h.blocked(), false);
    assert.ok(h.active().includes("bash") && h.active().includes("edit"));
    // Workers are tracked and stopped only by an approved plan, so a direct request may not start them, even nested.
    assert.equal(h.active().includes("teamwork_workflow"), false);
    assert.equal((await h.handlers.tool_call({ toolName: "teamwork_workflow" }, h.ctx))?.block, true);
    await h.handlers.agent_settled({}, h.ctx);
    assert.equal(await h.blocked(), true);
    assert.equal(h.active().includes("bash"), false);
    await h.plan();
    await assert.rejects(direct(), /only for plan mode/);
    // A finished plan keeps its approval flag but no longer holds the mode.
    await h.run("off");
    assert.equal(h.active().includes("orchestrator_direct"), false);
  } finally { await h.run("off"); await h.close(); }
  const done = await orchestratorHarness({ autoApprove: true, enabled: true });
  try {
    await done.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, done.ctx);
    await done.review("complete_step", "one");
    await done.review("finish");
    assert.ok(done.active().includes("orchestrator_direct"));
    await done.tools.orchestrator_direct.execute("t", { reason: "review" }, undefined, undefined, done.ctx);
    assert.equal(await done.blocked(), false);
  } finally { await done.run("off"); await done.close(); }
  const ask = await orchestratorHarness({ autoApprove: false });
  try {
    await ask.run("on");
    ask.state.confirm = async () => false;
    await assert.rejects(ask.tools.orchestrator_direct.execute("t", { reason: "review" }, undefined, undefined, ask.ctx), /not approved/);
    assert.equal(await ask.blocked(), true);
    ask.state.confirm = async () => true;
    await ask.tools.orchestrator_direct.execute("t", { reason: "review" }, undefined, undefined, ask.ctx);
    assert.equal(await ask.blocked(), false);
  } finally { await ask.run("off"); await ask.close(); }
});

test("a review-phase plan that lost approval in a restart is handed back by /orchestrator approve, and the planner can finish it", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  try {
    await h.plan();
    await h.run("approve");
    await h.review("complete_step", "one");
    await h.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(h.review("finish"), /finished only from its review/);
    h.state.notes.length = 0;
    await h.run("approve");
    assert.match(h.state.notes.at(-1)!, /back with the planner/);
    assert.equal(await h.blocked(), true, "the review stays read-only");
    await h.review("finish");
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator planner on a paused plan keeps the workers it dispatched", async () => {
  const h = await orchestratorHarness({ autoApprove: false, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  const key = Symbol.for("pi-swarm.host"), host = globalThis as Record<symbol, unknown>;
  const stopped: string[][] = [];
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    h.state.executeTool = async () => ({ result: { content: [], details: { ids: ["wk1"] } }, isError: false });
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }, { id: "two", task: "then" }] }, undefined, undefined, h.ctx);
    await h.run("approve");
    await h.direct("swarm", { action: "add", name: "w", brief: "b" });
    await h.handlers.input({ source: "interactive", text: "how far along?" }, h.ctx);
    await h.run("planner a/plan");
    assert.deepEqual(stopped, [], "a role change does not cancel a paused plan's workers");
    await h.review("replan");
    assert.deepEqual(stopped, [["wk1"]]);
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});

test("orchestrator_direct reads the config again, so approval switched on since start-up is asked for", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  try {
    await h.run("on");
    setConfig({ autoApprove: false });
    h.state.confirm = async () => false;
    await assert.rejects(h.tools.orchestrator_direct.execute("t", { reason: "r" }, undefined, undefined, h.ctx), /not approved/);
    assert.equal(await h.blocked(), true);
  } finally { await h.run("off"); await h.close(); }
});

test("a tool call while the default plan mode is still opening is held until it is on", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  try {
    const fresh = h.make();
    h.handlers.session_start({}, fresh);
    assert.equal(Boolean((await h.handlers.tool_call({ toolName: "bash" }, fresh))?.block), true);
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator status outside the TUI prints the plan without its escape sequences", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  try {
    await h.tools.orchestrator_plan.execute("t", { goal: "g", steps: [{ id: "one", task: "do\u001b]0;x\u0007it" }] }, undefined, undefined, h.ctx);
    h.state.notes.length = 0;
    await h.run("status");
    assert.match(h.state.notes.at(-1)!, /one/);
    assert.doesNotMatch(h.state.notes.at(-1)!, /[\u0000-\u0009\u000b-\u001f\u007f]/);
  } finally { await h.run("off"); await h.close(); }
});

test("RPC mode has a UI but keeps its write tools: only the TUI starts in plan mode by default", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rpc = { ...h.make(), mode: "rpc" };
    await h.start(rpc);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await h.blocked(rpc), false);
    await closeDurableRuntime(rpc, "pi-orchestrator");
  } finally { await h.run("off"); await h.close(); }
});

test("a plan replaced or switched off while its auto-approval settled does not start executing", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" } });
  const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
  try {
    let release!: () => void;
    h.state.gate = new Promise<void>((resolve) => { release = resolve; });
    const recording = h.plan();
    recording.catch(() => {});
    await pause();
    const off = h.run("off");
    await pause();
    release();
    await off;
    await assert.rejects(recording, /replaced or plan mode ended/);
    assert.equal(await h.blocked(), false, "the mode is off, with its write tools");
  } finally { h.state.gate = undefined; await h.run("off"); await h.close(); }
});

test("a role without a thinking level runs on the session's, not the previous role's", async () => {
  const h = await orchestratorHarness({ autoApprove: false, planner: { model: "a/plan", thinking: "high" }, executor: { model: "b/run" } });
  try {
    await h.plan();
    assert.equal(h.state.thinking, "high");
    await h.run("approve");
    assert.equal(h.state.model.id, "run");
    assert.equal(h.state.thinking, "medium");
  } finally { await h.run("off"); await h.close(); }
});

test("a revoked approval is saved: a later copy with auto-approval on does not run the revoked plan", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
  let later: Awaited<ReturnType<typeof orchestratorHarness>> | undefined;
  try {
    await h.plan();
    await h.run("approve");
    await h.start();
    await settled();
    later = await orchestratorHarness({ autoApprove: true });
    await later.start(h.ctx);
    await settled();
    assert.equal(await later.blocked(h.ctx), true, "the plan waits for approval instead of resuming");
  } finally { await later?.close(); await h.run("off"); await h.close(); }
});

test("a new session with no saved state starts without the old session's plan widget", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  try {
    await h.plan();
    assert.ok(h.state.widget, "the old session shows its plan");
    const next = h.make();
    await h.start(next);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.state.widget, undefined);
    await closeDurableRuntime(next, "pi-orchestrator");
  } finally { await h.run("off"); await h.close(); }
});

test("/orchestrator status names a paused or completed plan as such, not as awaiting approval", async () => {
  const h = await orchestratorHarness({ autoApprove: true });
  try {
    await h.plan();
    await h.handlers.input({ source: "interactive", text: "wait" }, h.ctx);
    await h.run("status");
    assert.match(h.state.notes.at(-1)!, /^EXECUTE · paused/);
    await h.review("resume");
    await h.review("complete_step", "one");
    await h.run("status");
    assert.match(h.state.notes.at(-1)!, /^REVIEW · paused/);
    await h.review("finish");
    await h.run("status");
    assert.doesNotMatch(h.state.notes.at(-1)!, /approval required/);
  } finally { await h.run("off"); await h.close(); }
});

test("a review request is not sent when the plan was resumed while the pause ran", async () => {
  const h = await orchestratorHarness({ autoApprove: true, planner: { model: "a/plan" }, executor: { model: "b/run" }, reviewEveryTurns: 1 });
  try {
    await h.plan();
    h.gateModelSwitch();
    h.state.waiting = 0;
    const turn = h.handlers.turn_end({ outcome: "completed" }, h.ctx);
    // The pause is parked in its model switch: only then does the resume race it.
    while (!h.state.waiting) await new Promise((resolve) => setImmediate(resolve));
    h.state.gate = undefined;
    await h.review("resume");
    h.releaseModelGate();
    await turn;
    assert.deepEqual(h.state.sent.filter((message) => message.content.startsWith("[plan review due]")), []);
  } finally { h.state.gate = undefined; h.releaseModelGate(); await h.run("off"); await h.close(); }
});

test("a command waits for the default plan mode to finish opening", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  try {
    const fresh = h.make();
    h.handlers.session_start({}, fresh);
    await h.run("status", fresh);
    assert.match(h.state.notes.at(-1)!, /Plan mode enabled; no plan yet/);
  } finally { await h.run("off"); await h.close(); }
});

test("a reload retires the old instance's pending session work", async () => {
  const h = await orchestratorHarness({ autoApprove: true, enabled: true });
  try {
    const fresh = h.make();
    h.handlers.session_start({}, fresh);
    await h.shutdown("reload", fresh);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.state.notes.some((note) => /on by default/.test(note)), false, "the retired start-up did not turn plan mode on");
  } finally { await h.run("off"); await h.close(); }
});

test("reviewEveryTurns of 0 never asks for a review, and teamwork async results are recorded when they start", async () => {
  const h = await orchestratorHarness({ autoApprove: true, reviewEveryTurns: 0 });
  const stopped: string[][] = [];
  const key = Symbol.for("pi-teamwork.host"), host = globalThis as Record<symbol, unknown>;
  try {
    host[key] = { version: 1, cancel: async (_ctx: unknown, ids: readonly string[]) => { stopped.push([...ids]); } };
    await h.plan();
    for (let i = 0; i < 8; i++) await h.handlers.turn_end({ outcome: "completed" }, h.ctx);
    assert.deepEqual(h.state.sent.filter((message) => message.content.startsWith("[plan review due]")), []);
    h.state.executeTool = async () => ({ result: { content: [], details: { workflowId: "wf-a", async: true } }, isError: false });
    await h.direct("teamwork_workflow", { mode: "single" });
    h.state.executeTool = async () => ({ result: { content: [], details: { workflowId: "wf-b", async: false } }, isError: false });
    await h.direct("teamwork_workflow", { mode: "single" });
    await h.run("off");
    assert.deepEqual(stopped, [["wf-a"]], "only the async workflow stayed recorded");
  } finally { delete host[key]; await h.run("off"); await h.close(); }
});


test("tool changes made while the mode is off survive a restart", async () => {
  const h = await orchestratorHarness({ autoApprove: false });
  try {
    await h.plan();
    await h.run("off");
    h.setActive([...h.active(), "added_while_off"]);
    await h.start();
    await h.run("status");
    assert.ok(h.active().includes("added_while_off"), "the saved tool list did not overwrite the session's");
  } finally { await h.run("off"); await h.close(); }
});
