/** Delivery against a real Pi session: what it queues is not yet what it holds. */
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { afterEach } from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import orchestrator from "./index.ts";
import { createDelivery } from "./delivery.ts";
import { stepHandlers } from "./executor.ts";
import { writeConfig } from "./orchestrator-utils.ts";

const AGENT = mkdtempSync(join(tmpdir(), "orchestrator-real-"));
process.once("exit", () => rmSync(AGENT, { recursive: true, force: true }));
process.env.PI_CODING_AGENT_DIR = AGENT;
writeConfig(join(AGENT, "pi-orchestrator.json"), { autoApprove: true, executor: { model: "faux/b" } });
(globalThis as Record<symbol, unknown>)[Symbol.for("pi-guards.host")] = { version: 1, extensions: () => [], opened: () => {}, closed: () => {} };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean) => { for (let i = 0; i < 800 && !done(); i++) await sleep(10); assert.ok(done(), "timed out waiting"); };
const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }, { id: "b" }] });
/** Ends the planner's turn in progress with an answer; while unset, the planner answers at once. */
let holding = false, release: (() => void) | undefined;
/** While set, every run of the planner ends in this provider error. */
let failing: string | undefined, failed = 0;
const respond = (_context: unknown, options: { signal?: AbortSignal } | undefined, _state: unknown, model: { id: string }) => {
  if (model.id === "a" && failing) { failed++; return fauxAssistantMessage("", { stopReason: "error", errorMessage: failing }); }
  if (model.id === "a" && !holding) return fauxAssistantMessage("ok");
  return new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve, reject) => {
    const stop = () => reject(new Error("aborted"));
    options?.signal?.addEventListener("abort", stop, { once: true });
    if (model.id === "a") release = () => resolve(fauxAssistantMessage("answered"));
  });
};
const answerAsUsual = () => faux.setResponses(Array(500).fill(respond) as never);
answerAsUsual();

/** Sessions not yet quit: a failed test must not leave one holding the process open. */
const live = new Set<() => Promise<void>>();
afterEach(async () => { for (const quit of [...live]) await quit(); });
/** Runs as the session settles, before the orchestrator hears of it. */
let settling: ((followUp: () => void) => Promise<unknown>) | undefined;

/** `tools` are those switched on; none by default. */
async function open(file?: string, tools?: string[]) {
  const cwd = await mkdtemp(join(AGENT, "cwd-")), dir = join(cwd, "sessions");
  await mkdir(dir, { recursive: true });
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } });
  let tool: { execute: (...args: unknown[]) => Promise<unknown> }, context: ExtensionContext;
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: AGENT, settingsManager, noExtensions: true, noSkills: true, extensionFactories: [(pi: ExtensionAPI) => {
    pi.on("session_start", (_event, ctx) => { context = ctx; });
    // Registered before the orchestrator, so it stands for another extension that hears of the settling first.
    pi.on("agent_settled", async () => {
      const act = settling;
      settling = undefined;
      await act?.(() => pi.sendMessage({ customType: "other", content: "follow up", display: true }, { deliverAs: "followUp", triggerTurn: true }));
    });
    orchestrator(new Proxy(pi, { get: (target, key) => key === "registerTool" ? (value: any) => { if (value.name === "orchestrator_plan") tool = value; target.registerTool(value); } : (target as any)[key] }));
  }] });
  await resourceLoader.reload();
  const modelRuntime = await ModelRuntime.create({ authPath: join(AGENT, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const sessionManager = file ? SessionManager.open(file, dirname(file)) : SessionManager.create(cwd, dir);
  const { session } = await createAgentSession({ cwd, agentDir: AGENT, modelRuntime, model: faux.getModel("a")!, thinkingLevel: "off", resourceLoader, sessionManager, settingsManager, ...(tools ? { tools } : { noTools: "all" as const }) });
  const errors: string[] = [];
  const statuses: Record<string, string | undefined> = {}, notes: string[] = [];
  const uiContext = { setStatus: (key: string, text: string | undefined) => { statuses[key] = text; }, notify: (text: string) => { notes.push(text); }, setWidget: () => {} };
  await session.bindExtensions({ uiContext: uiContext as never, onError: (error) => { errors.push(String(error.error)); } });
  if (!file) await session.prompt("hello");
  const quit = async () => { live.delete(quit); await session.abort(); await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); session.dispose(); };
  live.add(quit);
  return {
    session,
    errors,
    statuses,
    notes,
    /** The titles of the orchestrator's messages the session holds, in order, without a plan's progress. */
    titles: () => sessionManager.getEntries().flatMap((entry) => entry.type === "custom_message" && entry.customType === "pi-orchestrator" ? [String((entry.details as { title?: string }).title).split(" · ")[0]] : []),
    file: sessionManager.getSessionFile()!,
    /** The plan reviews the session holds. */
    reviews: () => sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && String(entry.content).startsWith("[plan review]")).length,
    plan: () => tool.execute("t", { goal: "g", steps: [{ id: "one", task: "do" }] }, undefined, undefined, context),
    /** What quitting Pi does. */
    quit
  };
}

/** A session in the middle of a turn whose plan review waits in Pi's queue. */
async function queuedReview() {
  holding = false; release = undefined;
  const pi = await open();
  await pi.plan();
  await until(() => [...stepHandlers.values()].some(Boolean));
  holding = true;
  const turn = pi.session.prompt("go").catch(() => {});
  await until(() => release !== undefined);
  await [...stepHandlers.values()].find(Boolean)!({ action: "complete_step", stepId: "one", evidence: "ran it" });
  assert.equal(pi.reviews(), 0, "queued, not held");
  holding = false;
  return { pi, turn };
}
/** The reviews a reopened session holds once everything has settled. */
async function reopened(file: string) {
  const pi = await open(file);
  await until(() => pi.reviews() > 0);
  await sleep(300);
  const count = pi.reviews();
  await pi.quit();
  return count;
}

test("a review the running turn takes is held once, also after reopening", async () => {
  const { pi, turn } = await queuedReview();
  release!();
  await turn;
  await pi.session.waitForIdle();
  assert.equal(pi.reviews(), 1);
  await pi.quit();
  assert.equal(await reopened(pi.file), 1);
});

test("a quit with the review queued loses nothing: it arrives once on reopening", async () => {
  const { pi, turn } = await queuedReview();
  await pi.quit();
  await turn;
  assert.equal(pi.reviews(), 0);
  assert.equal(await reopened(pi.file), 1);
});

test("an abort that keeps the queue, then a /reload, delivers the queued review once", async () => {
  const { pi, turn } = await queuedReview();
  await pi.session.abort();
  await turn;
  await pi.session.reload();
  await sleep(200);
  assert.equal(pi.reviews(), 0, "still in Pi's queue: not sent again");
  await pi.session.prompt("on");
  await pi.session.waitForIdle();
  await sleep(200);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
  assert.equal(await reopened(pi.file), 1);
});

test("an abort that drops the queue gets the review again after the next turn that ends normally", async () => {
  const { pi, turn } = await queuedReview();
  pi.session.clearQueue();
  await pi.session.abort();
  await turn;
  assert.equal(pi.reviews(), 0);
  await pi.session.prompt("on");
  await until(() => pi.reviews() === 1);
  await pi.session.waitForIdle();
  await sleep(200);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
});

test("a message the session already holds is not sent again, as after a save that failed", async () => {
  const sessionManager = SessionManager.inMemory(process.cwd());
  const anchor = sessionManager.appendMessage({ role: "user", content: "launch", timestamp: 1 });
  let sent = 0, fail = true;
  const pi = { sendMessage: (message: { customType: string; content: string; display: boolean; details: unknown }) => { sent++; sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details); } };
  const ctx = { sessionManager, isIdle: () => true, ui: { notify() {} } } as never;
  const saved = [{ id: "one", kind: "review" as const, planId: "p", anchor, title: "r", content: "[plan review] x" }];
  const load = () => {
    const delivery = createDelivery(pi as never, { current: () => true, save: async () => { if (fail) throw new Error("disk full"); }, changed() {}, fail() {} });
    delivery.open("held", false);
    delivery.load(saved);
    return delivery;
  };
  await assert.rejects(load().deliver(ctx), /disk full/);
  fail = false;
  const again = load();
  await again.deliver(ctx);
  assert.equal(sent, 1);
  assert.deepEqual(again.list(), []);
});

test("a review made as the session settles is sent once", async () => {
  holding = false; release = undefined;
  const pi = await open();
  await pi.plan();
  await until(() => [...stepHandlers.values()].some(Boolean));
  const report = [...stepHandlers.values()].find(Boolean)!;
  settling = () => report({ action: "complete_step", stepId: "one", evidence: "ran it" });
  await pi.session.prompt("go");
  await until(() => pi.reviews() > 0);
  await pi.session.waitForIdle();
  await sleep(300);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
});

/** The session's runs are over, deferred ones included, and nothing more is on its way. */
async function quiet(pi: Awaited<ReturnType<typeof open>>) {
  await until(() => pi.reviews() > 0);
  await sleep(500);
  await pi.session.waitForIdle();
}
/** A review that Esc dropped from Pi's queue. */
async function droppedReview() {
  const { pi, turn } = await queuedReview();
  pi.session.clearQueue();
  await pi.session.abort();
  await turn;
  return pi;
}

test("a dropped review comes back once while goal mode runs audit after audit", async () => {
  const pi = await droppedReview();
  await pi.session.prompt("/goal ship it");
  await quiet(pi);
  assert.equal(pi.reviews(), 1);
  assert.ok(pi.titles().indexOf("Plan review") < pi.titles().indexOf("Goal audit 3/20"), "not held back until goal mode gives up");
  await pi.quit();
});

test("a dropped review comes back once when another extension follows up as the session settles", async () => {
  const pi = await droppedReview();
  settling = async (followUp) => followUp();
  await pi.session.prompt("on");
  await quiet(pi);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
});

test("a review deferred behind another extension's message is sent once", async () => {
  holding = false; release = undefined;
  const pi = await open();
  await pi.plan();
  await until(() => [...stepHandlers.values()].some(Boolean));
  const report = [...stepHandlers.values()].find(Boolean)!;
  settling = async (followUp) => { followUp(); await report({ action: "complete_step", stepId: "one", evidence: "ran it" }); };
  await pi.session.prompt("go");
  await quiet(pi);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
});

test("a turn that settles after the shutdown raises no error, and its review is not repeated", async () => {
  const { pi, turn } = await queuedReview();
  await pi.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  release!();
  await turn;
  await pi.session.waitForIdle();
  assert.deepEqual(pi.errors, []);
  assert.equal(pi.reviews(), 1);
  await pi.quit();
  assert.equal(await reopened(pi.file), 1);
});

test("a quit before the look after a settling loses nothing", async () => {
  const pi = await droppedReview();
  await pi.session.prompt("on");
  assert.equal(pi.reviews(), 0, "quitting before the timer fires");
  await pi.quit();
  assert.equal(await reopened(pi.file), 1);
});

test("a message Pi put off and never ran is counted and shown, and comes on reopening", async () => {
  holding = false; release = undefined;
  const pi = await open();
  await pi.plan();
  await until(() => [...stepHandlers.values()].some(Boolean));
  const report = [...stepHandlers.values()].find(Boolean)!;
  // Another extension's put-off message, ahead of the review, fails to start: Pi then runs none of what it put off.
  const start = pi.session.sendCustomMessage.bind(pi.session);
  settling = async (followUp) => {
    followUp();
    await report({ action: "complete_step", stepId: "one", evidence: "ran it" });
    pi.session.sendCustomMessage = async (message: any, options: any) => { if (message.customType === "other") throw new Error("boom"); return start(message, options); };
  };
  await pi.session.prompt("go").catch(() => {});
  await sleep(500);
  assert.equal(pi.reviews(), 0);
  assert.match(pi.statuses["pi-orchestrator"] ?? "", /1 waiting/);
  await pi.session.prompt("/orchestrator status");
  assert.match(pi.notes.at(-1)!, /Not in the session yet:\n[\s\S]*\[plan review\]/);
  await pi.quit();
  assert.equal(await reopened(pi.file), 1);
});

test("the planner reads why a plan with a misspelt field was refused, and nothing is recorded", async () => {
  const pi = await open(undefined, ["orchestrator_plan"]);
  const bad = { goal: "g", steps: [{ id: "one", task: "do", verfy: ["x"] }] };
  faux.setResponses([fauxAssistantMessage(fauxToolCall("orchestrator_plan", bad), { stopReason: "toolUse" }), fauxAssistantMessage("noted")]);
  await pi.session.prompt("/orchestrator on");
  await pi.session.prompt("plan it");
  const result = pi.session.messages.find((message) => message.role === "toolResult")!;
  assert.match(JSON.stringify(result), /unknown \\"verfy\\" in steps\[0\] \(allowed: id, task, files, verify, replanIf\)/);
  await pi.session.prompt("/orchestrator status");
  assert.match(pi.notes.at(-1)!, /no plan yet/);
  await pi.quit();
  answerAsUsual();
});

test("a goal whose run ends in a provider error stops and tells the user the error", async () => {
  const pi = await open();
  failing = "400 the request was refused"; failed = 0;
  try {
    await pi.session.prompt("/goal make it work");
    await until(() => pi.notes.some((note) => note.startsWith("Goal mode ended")) || pi.notes.some((note) => note.startsWith("Goal mode stopped")));
    assert.match(pi.notes.at(-1)!, /Goal mode ended: .*400 the request was refused/);
    assert.equal(failed, 1);
    assert.equal(pi.statuses["pi-orchestrator-goal"], undefined);
  } finally { failing = undefined; }
  await pi.quit();
});
