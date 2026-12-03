import assert from "node:assert/strict";
import test from "node:test";
import type { DispatchHost } from "./index.ts";
import type { DispatchHost as TeamworkHost } from "../pi-teamwork/index.ts";
import type { DispatchHost as SwarmHost } from "../pi-swarm/index.ts";

// pi-orchestrator cancels what its plans dispatch through hosts teamwork and swarm publish on globalThis, and reaches
// them through tool names they register; nothing imports across the packages, so these checks are the link. The type
// lines fail typecheck when a publisher's declared shape stops satisfying the contract; the runtime half catches a
// rename of the tools or host keys. Both need the monorepo checkout.
type C1 = TeamworkHost extends DispatchHost ? true : never;
type C2 = SwarmHost extends DispatchHost ? true : never;
const conformance: [C1, C2] = [true, true];

test("teamwork and swarm publish the dispatch host and tool names orchestrator expects", async (t) => {
  let teamwork: any, swarm: any;
  try { teamwork = (await import("../pi-teamwork/index.ts")).default; swarm = (await import("../pi-swarm/index.ts")).default; }
  catch { t.skip("sibling packages are not present in this checkout"); return; }
  const names: string[] = [];
  const fake = { on: () => {}, registerCommand: () => {}, registerTool: (tool: any) => names.push(tool.name), getSettings: () => ({}), sendMessage: () => {} };
  teamwork(fake);
  swarm(fake);
  assert.ok(names.includes("teamwork_workflow"), "teamwork_workflow tool registered");
  assert.ok(names.includes("teamwork_send"), "teamwork_send tool registered");
  assert.ok(names.includes("swarm"), "swarm tool registered");
  assert.deepEqual(conformance, [true, true]);
  const hosts = globalThis as Record<symbol, any>;
  for (const key of ["pi-teamwork.host", "pi-swarm.host"]) {
    const host = hosts[Symbol.for(key)];
    assert.equal(host?.version, 1, key);
    assert.equal(typeof host?.cancel, "function", key);
  }
});

test("teamwork and swarm results carry the ids orchestrator records", async (t) => {
  let teamwork: any, swarm: any, closeTeamwork: any, closeSwarm: any;
  try {
    teamwork = (await import("../pi-teamwork/index.ts")).default; swarm = (await import("../pi-swarm/index.ts")).default;
    closeTeamwork = (await import("../pi-teamwork/durable-runtime.ts")).closeDurableRuntime; closeSwarm = (await import("../pi-swarm/durable-runtime.ts")).closeDurableRuntime;
  } catch { t.skip("sibling packages are not present in this checkout"); return; }
  const tools: Record<string, any> = {};
  const fake = { on: () => {}, registerCommand: () => {}, registerTool: (tool: any) => { tools[tool.name] = tool; }, getSettings: () => ({}), sendMessage: () => {} };
  teamwork(fake);
  swarm(fake);
  const sessionId = `memory-${crypto.randomUUID()}`;
  // No provider "p" exists, so each worker ends at once without a model call.
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => sessionId, getSessionDir: () => "" }, modelRegistry: { getAll: () => [], getProvider: () => undefined, find: () => ({ provider: "p", id: "m" }), hasConfiguredAuth: () => true }, model: { provider: "p", id: "m" }, thinkingLevel: "off", hasUI: false, ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} } };
  try {
    const updates: any[] = [];
    const ended = await tools.teamwork_workflow.execute("call", { mode: "single", tasks: [{ role: "scout", task: "t" }] }, undefined, (partial: any) => updates.push(partial.details), ctx);
    assert.equal(typeof ended.details.workflowId, "string");
    assert.equal(updates[0]?.id, ended.details.workflowId, "the first update names the workflow the result ends");
    const added = await tools.swarm.execute("call", { action: "add", name: "Scout", brief: "b" }, undefined, undefined, ctx);
    assert.equal(Array.isArray(added.details.ids) && added.details.ids.every((id: unknown) => typeof id === "string"), true, "orchestrator reads details.ids");
    const status = await tools.swarm_read.execute("call", { action: "status" }, undefined, undefined, ctx);
    assert.deepEqual(status.details.workers.map((worker: any) => worker.id), added.details.ids, "the ids are the ones the swarm host's cancel takes");
    const stopped = await tools.swarm.execute("call", { action: "stop", name: "Scout" }, undefined, undefined, ctx);
    assert.equal(stopped.details.worker, added.details.ids[0], "orchestrator reads details.worker on stop");
    const background = await tools.teamwork_workflow.execute("call", { mode: "single", async: true, tasks: [{ role: "scout", task: "t" }] }, undefined, undefined, ctx);
    assert.equal(background.details.async, true, "an async workflow answers with details.async");
    assert.equal(typeof background.details.workflowId, "string");
  } finally { await closeTeamwork(ctx, "pi-teamwork"); await closeSwarm(ctx, "pi-swarm"); }
});
