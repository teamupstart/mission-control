import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionPause } from "../src/shared/pause.ts";
import { TranscriptPanel } from "../src/web/components/TranscriptPanel.tsx";
import { mkSession } from "./helpers/session-fixture.ts";

const styles = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");
const panelSource = readFileSync(
  new URL("../src/web/components/TranscriptPanel.tsx", import.meta.url),
  "utf8",
);

const frozenPause: SessionPause = {
  reason: "operator",
  phase: "frozen",
  since: 1_700_000_000_000,
  interrupted: null,
  stopped: true,
  frozenAt: 1_700_000_000_000,
  mode: "now",
};

test("running composer renders a circular Send control with decorative ArrowUp and send-label text", () => {
  const html = renderToStaticMarkup(
    createElement(TranscriptPanel, {
      session: mkSession({ id: "send-running", pause: null }),
      canSend: true,
    }),
  );
  const button = /<button[^>]*class="btn btn-send"[^>]*>([\s\S]*?)<\/button>/.exec(html);
  assert.ok(button, "running composer must render .btn.btn-send without queue or uploading classes");
  assert.doesNotMatch(button[0], /\bis-queue\b|\bis-uploading\b/);
  assert.match(button[1]!, /<svg[^>]*aria-hidden="true"[^>]*>/, "Send button draws decorative SVG icon");
  assert.match(button[1]!, /<span class="send-label">Send<\/span>/, "Send button retains Send label text");
  assert.match(html, /Send this reply to the agent(?:&#x27;|')s prompt \(Enter\)/);
});

test("paused composer switches the Send control to the .is-queue pill labeled Queue", () => {
  const html = renderToStaticMarkup(
    createElement(TranscriptPanel, {
      session: mkSession({ id: "send-paused", pause: frozenPause }),
      canSend: true,
    }),
  );
  const button = /<button[^>]*class="btn btn-send is-queue"[^>]*>([\s\S]*?)<\/button>/.exec(html);
  assert.ok(button, "paused composer must add .is-queue to .btn-send");
  assert.match(button[1]!, /<svg[^>]*aria-hidden="true"[^>]*>/, "Queue button keeps decorative SVG icon");
  assert.match(button[1]!, /<span class="send-label">Queue<\/span>/, "Queue button switches label text to Queue");
  assert.match(html, /Queue this reply - it is delivered when the session resumes \(Enter\)/);
});

test("uploading state wires .is-uploading, disabled state, and Uploading label on the Send control", () => {
  assert.match(
    panelSource,
    /className=\{`btn btn-send\$\{session\.pause \? " is-queue" : ""\}\$\{drop\.uploading \? " is-uploading" : ""\}`\}/,
  );
  assert.match(
    panelSource,
    /disabled=\{!canSend \|\| dialogOpen \|\| sending \|\| drop\.uploading\}/,
  );
  assert.match(
    panelSource,
    /<span className="send-label">\s*\{drop\.uploading \? "Uploading…" : session\.pause \? "Queue" : "Send"\}\s*<\/span>/,
  );
});

test("stylesheet visually hides default send-label without display:none and restores pill layout for queue/uploading", () => {
  const hiddenRule =
    /\.transcript-compose \.btn-send:not\(\.is-queue\):not\(\.is-uploading\) \.send-label\s*\{([^}]*)\}/.exec(
      styles,
    );
  assert.ok(hiddenRule, "default circular Send must target .send-label with :not(.is-queue):not(.is-uploading)");
  assert.match(hiddenRule[1]!, /clip-path:\s*inset\(50%\)/);
  assert.doesNotMatch(hiddenRule[1]!, /display:\s*none/);

  const pillRule =
    /\.transcript-compose \.btn-send\.is-queue,\s*\.transcript-compose \.btn-send\.is-uploading\s*\{([^}]*)\}/.exec(
      styles,
    );
  assert.ok(pillRule, "queue and uploading states must share pill padding");
  assert.match(pillRule[1]!, /padding:\s*0 11px/);

  const queuePaintRule = /\.transcript-compose \.btn-send\.is-queue\s*\{([^}]*)\}/.exec(styles);
  assert.ok(queuePaintRule, "queue pill must define paused-compatible background paint for all skins");
  assert.match(queuePaintRule[1]!, /color:\s*var\(--paused\)/);
  assert.match(queuePaintRule[1]!, /background:\s*color-mix\(/);
});
