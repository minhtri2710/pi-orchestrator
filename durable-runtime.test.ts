import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { closeRuntime, getRuntime, hasRuntime } from "./durable-runtime.ts";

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
  assert.equal(await hasRuntime(ctx), false);
  const [first, second] = await Promise.all([getRuntime(ctx), getRuntime(ctx)]);
  assert.equal(first.harness, second.harness);
  assert.equal(await hasRuntime(ctx), true);
  await first.harness.commit(async (tx) => { (await tx.doc(TestState)).value = 7; }, BACKGROUND_CONTEXT);
  assert.equal((await second.harness.snapshot(TestState, BACKGROUND_CONTEXT))?.value, 7);
  await closeRuntime(ctx);
  assert.equal(await hasRuntime(ctx), false);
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
    await closeRuntime(ctx);
  }
});
