import { resolve } from "node:path";
import { buildSync } from "esbuild";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";

// `DictationEditor.retract` removes a phrase's live preview when a voice focus moves the caret
// ("focus Luna" said in Steve's box). It needs a real selection, `execCommand` and CodeMirror, so
// it runs in the browser on the module itself. The dashboard flow is covered by
// voice-focus-command.spec.ts; this pins the branches that flow does not reach.

const bundle = buildSync({
  stdin: {
    resolveDir: resolve("."),
    contents: `
      import { DictationEditor } from "./src/web/lib/voice-dictation.ts";
      import { EditorView } from "@codemirror/view";
      Object.assign(window, { DictationEditor, EditorView });`,
    loader: "ts",
  },
  bundle: true, format: "iife", platform: "browser", write: false,
  alias: { "@shared": "./src/shared" },
}).outputFiles[0]!.text;

type Harness = Window & {
  DictationEditor: typeof import("../../src/web/lib/voice-dictation.ts").DictationEditor;
  EditorView: typeof import("@codemirror/view").EditorView;
  editor: InstanceType<Harness["DictationEditor"]>;
  view?: InstanceType<Harness["EditorView"]>;
};

async function load(page: Page) {
  await page.setContent(`<!doctype html><textarea aria-label="Draft"></textarea><div id="code"></div>`);
  await page.addScriptTag({ content: bundle });
  await page.evaluate(() => { (window as unknown as Harness).editor = new (window as unknown as Harness).DictationEditor(); });
}

/** Send one dictation frame for `capture` to the focused field, as the dashboard's listener does. */
async function dictate(page: Page, capture: string, text: string, interim = true) {
  await page.evaluate(({ capture, text, interim }) => {
    const harness = window as unknown as Harness;
    const field = (harness.view?.contentDOM ?? document.activeElement) as HTMLElement;
    harness.editor.insert(field, { type: "voice_dictation", windowId: "w", target: "t", capture, text, interim });
  }, { capture, text, interim });
}

async function retract(page: Page, capture: string): Promise<boolean> {
  return page.evaluate(capture => {
    const harness = window as unknown as Harness;
    const field = (harness.view?.contentDOM ?? document.activeElement) as HTMLElement;
    return harness.editor.retract(field, capture);
  }, capture);
}

test("retract removes a preview and its space, and later phrases move with it", async ({ page }) => {
  await load(page);
  const draft = page.getByRole("textbox", { name: "Draft" });
  await draft.focus();
  await dictate(page, "a", "Okay");
  await dictate(page, "b", "then");
  await expect(draft).toHaveValue("Okay then");
  expect(await retract(page, "a")).toBe(true);
  await expect(draft).toHaveValue(" then");
  // The later phrase's span moved down by what was removed, so its final still replaces it in place.
  await dictate(page, "b", "then the rest", false);
  await expect(draft).toHaveValue(" then the rest");
  // A phrase already retracted, or never previewed, changes nothing.
  expect(await retract(page, "a")).toBe(false);
  expect(await retract(page, "never")).toBe(false);
  await expect(draft).toHaveValue(" then the rest");
});

test("a removed preview's final, typed back when the caret could not move, lands at the caret", async ({ page }) => {
  await load(page);
  const draft = page.getByRole("textbox", { name: "Draft" });
  await draft.focus();
  await page.keyboard.type("Draft so far.");
  await dictate(page, "a", "Okay, focus");
  expect(await retract(page, "a")).toBe(true);
  await expect(draft).toHaveValue("Draft so far.");
  await dictate(page, "a", "Okay, focus Luna.", false);
  await expect(draft).toHaveValue("Draft so far. Okay, focus Luna.");
});

test("a preview the operator edited is left as edited", async ({ page }) => {
  await load(page);
  const draft = page.getByRole("textbox", { name: "Draft" });
  await draft.focus();
  await dictate(page, "a", "Okay, focus");
  await page.keyboard.type(" my own words");
  expect(await retract(page, "a")).toBe(false);
  await expect(draft).toHaveValue("Okay, focus my own words");
  // The editor gave the phrase up: its final no longer rewrites what was typed.
  await dictate(page, "a", "Okay, focus Luna.", false);
  await expect(draft).toHaveValue("Okay, focus my own words");
});

test("a CodeMirror editor retracts through its own transaction", async ({ page }) => {
  await load(page);
  await page.evaluate(() => {
    const harness = window as unknown as Harness;
    harness.view = new harness.EditorView({ doc: "keep this", parent: document.getElementById("code")! });
    harness.view.focus();
    harness.view.dispatch({ selection: { anchor: harness.view.state.doc.length } });
  });
  await dictate(page, "a", "Okay, focus");
  expect(await page.evaluate(() => (window as unknown as Harness).view!.state.doc.toString())).toBe("keep this Okay, focus");
  expect(await retract(page, "a")).toBe(true);
  expect(await page.evaluate(() => (window as unknown as Harness).view!.state.doc.toString())).toBe("keep this");
  expect(await page.evaluate(() => (window as unknown as Harness).view!.state.selection.main.head)).toBe(9);
});
