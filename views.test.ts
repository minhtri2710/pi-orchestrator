import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ModelsView } from "./views.ts";

initTheme("dark");
const models = (hint: string) => new ModelsView(hint, { autoApprove: true }, ["b/run"], (text) => text, () => {}, () => {});

test("the models screen stays within a narrow terminal when a search matches no model", () => {
  const view = models("Saved.");
  view.handleInput("\r");
  for (const char of "zzz") view.handleInput(char);
  for (const line of view.render(20)) assert.ok(visibleWidth(line) <= 20, JSON.stringify(line));
});

test("the models screen shows a config error without the control characters it quotes from the file", () => {
  let message = "";
  try { JSON.parse("x\r\n\u001b]0;t\u0007"); } catch (error) { message = (error as Error).message; }
  assert.match(message, /\r\n\u001b/);
  assert.doesNotMatch(models(message).render(80).join(""), /[\r\u0007]|\u001b\]/);
});
