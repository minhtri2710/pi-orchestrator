import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";

initTheme("dark");
import { diffLines, gitDiff, openReviewPane, reviewNotesMessage, type DiffResult, type ReviewChoice } from "./pane.ts";
import type { Plan } from "./orchestrator-utils.ts";

const plan = (): Plan => ({ id: "plan-1", goal: "Ship the parser", approved: false, phase: "plan", createdAt: "now", steps: [
  { id: "lex", task: "Write the lexer, with tests", files: ["lex.ts"], verify: ["npm test"], replanIf: ["the grammar is ambiguous"], status: "pending" },
  { id: "parse", task: "Write the parser", status: "pending" },
] });
const DOWN = "\x1b[B", ESC = "\x1b", ENTER = "\r";
const screen = (lines: string[]) => lines.join("\n");

/** Opens the pane on a fake TUI; `body` drives it, and the pane's choice comes back. */
async function drive(source: Partial<Parameters<typeof openReviewPane>[1]>, body: (pane: any) => Promise<void> | void, rows = 40) {
  let renders = 0;
  const ctx = { ui: { custom: (factory: Function) => new Promise<ReviewChoice>((resolve) => {
    let finished = false;
    const pane = factory({ terminal: { rows }, requestRender: () => { renders++; } }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), (choice: ReviewChoice) => { finished = true; resolve(choice); });
    void Promise.resolve(body(pane)).then(() => { if (!finished) { pane.dispose(); resolve("left open" as never); } });
  }) } };
  const notes = source.notes ?? new Map<string, string>();
  const choice = await openReviewPane(ctx as never, { plan: plan(), status: "approval required", canApprove: true, notes, diff: async () => ({ stat: "", diff: "", untracked: [] }), ...source });
  return { choice, notes, renders };
}
const type = (pane: any, text: string) => { for (const ch of text) pane.handleInput(ch); };

test("the pane lists the steps and shows the selected step's task, files, checks and note, within the width", async () => {
  await drive({ notes: new Map([["parse", "use a Pratt parser"]]) }, (pane) => {
    for (const width of [120, 60]) for (const line of pane.render(width)) assert.ok(visibleWidth(line) <= width, line);
    const first = screen(pane.render(120));
    assert.match(first, /Plan review · plan-1 · approval required · 0\/2 done · 1 note/);
    assert.match(first, /Goal: Ship the parser/);
    assert.match(first, /○ lex: Write the lexer/);
    assert.match(first, /○ parse: Write the parser ✎/);
    assert.match(first, /1\. lex · pending/);
    assert.match(first, /Files: lex\.ts/);
    assert.match(first, /Verify: npm test/);
    assert.match(first, /Replan if: the grammar is ambiguous/);
    assert.match(first, /No note\. n adds one\./);
    assert.match(first, /d git diff · n note · a approve · s send notes/);
    pane.handleInput(DOWN);
    assert.match(screen(pane.render(120)), /2\. parse · pending[\s\S]*Note: use a Pratt parser/);
  });
});

test("the note prompt shows a step id without its control characters", async () => {
  const odd = plan();
  odd.steps[0]!.id = "lex\n\x1b]0;x\x07";
  await drive({ plan: odd }, (pane) => {
    pane.handleInput("n");
    const prompt = pane.render(120).find((line: string) => line.includes("Note for lex"))!;
    assert.doesNotMatch(prompt, /\n|\x1b\]|\x07/);
  });
});

test("n edits the selected step's note inline: Enter saves, an empty one removes it, Escape discards", async () => {
  const { notes } = await drive({}, (pane) => {
    pane.handleInput("n");
    type(pane, "split tokens by kind");
    assert.match(screen(pane.render(120)), /Note for lex: Enter saves/);
    pane.handleInput(ENTER);
    assert.match(screen(pane.render(120)), /Note saved for lex\.[\s\S]*/);
    assert.match(screen(pane.render(120)), /lex: Write the lexer ✎/);
    // Escape while editing discards the edit and keeps the pane open.
    pane.handleInput("n");
    type(pane, " and more");
    pane.handleInput(ESC);
    pane.handleInput(DOWN);
    pane.handleInput("n");
    type(pane, "drop");
    pane.handleInput(ENTER);
    pane.handleInput("n");
    for (let i = 0; i < 4; i++) pane.handleInput("\x7f");
    pane.handleInput(ENTER);
    assert.match(screen(pane.render(120)), /Note removed from parse\./);
  });
  assert.deepEqual([...notes], [["lex", "split tokens by kind"]]);
});

test("focus reaches the note being edited, set before or after it opens", async () => {
  await drive({}, (pane) => {
    pane.focused = true;
    pane.handleInput("n");
    assert.ok(screen(pane.render(120)).includes(CURSOR_MARKER));
    pane.focused = false;
    assert.ok(!screen(pane.render(120)).includes(CURSOR_MARKER));
  });
});

test("a body taller than the pane shows its window in the rule", async () => {
  const diff = async (): Promise<DiffResult> => ({ stat: "", diff: Array.from({ length: 30 }, (_, i) => `+line ${i}`).join("\n"), untracked: [] });
  await drive({ diff }, async (pane) => {
    pane.handleInput("d");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const lines = pane.render(120);
    assert.ok(lines.length <= 18, "the pane fits the terminal");
    const [, from, to, total] = screen(lines).match(/Git diff · lines (\d+)-(\d+)\/(\d+)/)!.map(Number);
    assert.deepEqual([from, total], [1, 31], "30 patch lines after the stat's blank line");
    pane.handleInput("\x1b[6~");
    assert.match(screen(pane.render(120)), new RegExp(`lines ${to + 1}-`));
  }, 20);
});

test("a then y approves, any other key backs out; a plan not awaiting approval refuses", async () => {
  assert.equal((await drive({}, (pane) => { pane.handleInput("a"); assert.match(screen(pane.render(120)), /y approves/); pane.handleInput("y"); })).choice, "approve");
  assert.equal((await drive({}, (pane) => { pane.handleInput("a"); pane.handleInput("n"); pane.handleInput(ESC); })).choice, undefined, "n backed out of the confirm, Escape closed");
  await drive({ canApprove: false }, (pane) => {
    assert.doesNotMatch(screen(pane.render(120)), /a approve/);
    pane.handleInput("a");
    assert.match(screen(pane.render(120)), /not waiting for approval/);
    pane.handleInput("y");
  });
});

test("s sends only with a note; d shows the git diff and switches back", async () => {
  await drive({}, (pane) => { pane.handleInput("s"); assert.match(screen(pane.render(120)), /No notes to send/); });
  assert.equal((await drive({ notes: new Map([["lex", "x"]]) }, (pane) => { pane.handleInput("s"); })).choice, "send");
  let calls = 0;
  const diff = async (): Promise<DiffResult> => { calls++; return { stat: " a.ts | 2 +-", diff: "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new", untracked: ["b.ts"] }; };
  await drive({ diff }, async (pane) => {
    pane.handleInput("d");
    assert.match(screen(pane.render(120)), /Git diff[\s\S]*Loading git diff/);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const shown = screen(pane.render(120));
    assert.match(shown, /a\.ts \| 2 \+-[\s\S]*Untracked \(not in git diff\): b\.ts[\s\S]*-old[\s\S]*\+new/);
    assert.match(shown, /d plan/);
    pane.handleInput("d");
    assert.match(screen(pane.render(120)), /1\. lex · pending/);
  });
  assert.equal(calls, 1);
});

test("the notes message lists notes in plan order with each step's status; none gives none", () => {
  const value = plan();
  value.steps[0].status = "running";
  assert.equal(reviewNotesMessage(value, new Map([["lex", "  "]])), undefined);
  const message = reviewNotesMessage(value, new Map([["parse", "second"], ["lex", " first "]]))!;
  assert.match(message, /^\[plan review notes\] The user reviewed plan plan-1 \(0\/2 done · ● lex\)/);
  assert.match(message, /- lex \[running\]: first\n- parse \[pending\]: second\n/);
});

test("diff lines color the stat, headers, hunks, additions and removals, and report a clean tree or an error", () => {
  assert.deepEqual(diffLines({ stat: "", diff: "", untracked: [] }), [{ text: "No changes in the working tree.", tone: "dim" }]);
  assert.notDeepEqual(diffLines({ stat: "", diff: "diff --git a/a b/a\nold mode 100644\nnew mode 100755", untracked: [] }), [{ text: "No changes in the working tree.", tone: "dim" }], "a patch without stat lines is still a change");
  assert.deepEqual(diffLines({ error: "not a git repository" }), [{ text: "git diff failed: not a git repository", tone: "error" }]);
  const tones = diffLines({ stat: " a | 1 +", diff: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -0,0 +1 @@\n+x\n-y\n z", untracked: [] }).map((line) => line.tone);
  assert.deepEqual(tones, ["accent", "dim", "accent", "accent", "accent", "dim", "toolDiffAdded", "toolDiffRemoved", "toolDiffContext"]);
});

test("gitDiff reads the stat, the patch and untracked files of a real repository, and an error outside one", async () => {
  const run = promisify(execFile);
  const exec = async (command: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number }) => {
    try { const { stdout, stderr } = await run(command, args, options); return { stdout, stderr, code: 0, truncated: false }; }
    catch (error: any) { return { stdout: error.stdout ?? "", stderr: error.stderr ?? "", code: typeof error.code === "number" ? error.code : 1, truncated: false }; }
  };
  const dir = mkdtempSync(join(tmpdir(), "orchestrator-diff-"));
  const outside = mkdtempSync(join(tmpdir(), "orchestrator-nogit-"));
  try {
    const git = (...args: string[]) => run("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    await git("init", "-q");
    writeFileSync(join(dir, "a.ts"), "old\n");
    await git("add", "a.ts");
    await git("commit", "-qm", "init");
    writeFileSync(join(dir, "a.ts"), "new\n");
    writeFileSync(join(dir, "b.ts"), "fresh\n");
    writeFileSync(join(dir, "c.ts"), "staged\n");
    await git("add", "c.ts");
    const result = await gitDiff(exec, dir);
    assert.ok(!("error" in result));
    assert.match(result.stat, /a\.ts \| 2 \+-/);
    assert.match(result.stat, /c\.ts \| 1 \+/, "staged changes are part of the diff");
    assert.match(result.diff, /-old\n\+new/);
    assert.match(result.diff, /\+staged/);
    assert.deepEqual(result.untracked, ["b.ts"]);
    const failed = await gitDiff(exec, outside);
    assert.ok("error" in failed && /not a git repository|git/.test(failed.error));
    // Before the first commit there is no HEAD: staged files still show, against the empty tree.
    await run("git", ["init", "-q"], { cwd: outside });
    writeFileSync(join(outside, "c.ts"), "staged\n");
    writeFileSync(join(outside, "d.ts"), "loose\n");
    await run("git", ["add", "c.ts"], { cwd: outside });
    const unborn = await gitDiff(exec, outside);
    assert.ok(!("error" in unborn));
    assert.match(unborn.stat, /c\.ts \| 1 \+/);
    assert.match(unborn.diff, /\+staged/);
    assert.deepEqual(unborn.untracked, ["d.ts"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
});

test("closing the review pane aborts an in-flight gitDiff signal and gitDiff forwards the signal to exec", async () => {
  let seenSignal: AbortSignal | undefined;
  const diff = (signal?: AbortSignal) => new Promise<DiffResult>((_resolve, reject) => {
    seenSignal = signal;
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  await drive({ diff }, (pane) => {
    pane.handleInput("d");
    assert.equal(seenSignal?.aborted, false);
    pane.handleInput(ESC);
    assert.equal(seenSignal?.aborted, true, "Escape aborts in-flight diff");
  });
  const controller = new AbortController();
  const seenExecSignals: (AbortSignal | undefined)[] = [];
  const aborted = await gitDiff(async (_cmd, _args, opts) => {
    seenExecSignals.push(opts.signal);
    controller.abort();
    return { stdout: "", stderr: "", code: 0, truncated: false };
  }, process.cwd(), controller.signal);
  assert.ok("error" in aborted);
  assert.equal(seenExecSignals[0], controller.signal);
});
