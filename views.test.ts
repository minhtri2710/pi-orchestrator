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
