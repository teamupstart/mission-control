const { app } = require("electron");
const {
  budgetFromArgv,
  measurePages,
  pagesFromArgv,
  viewportFromArgv,
} = require("./measuring-window.cjs");

/**
 * Measures the Copilot console against what it shares the window with: the voice status line,
 * the floating voice button, the Residents drawer, launch-failure toasts and voice cards.
 *
 * Every page carries the REAL `CopilotConsole` markup and the REAL stylesheets. This file
 * supplies only the viewport and reads back where the layout put each surface, and which one
 * is on top where they cross.
 */
const MEASURE = `() => {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: r.top, right: r.right, bottom: r.bottom, left: r.left, width: r.width, height: r.height };
  };
  const q = (selector) => document.querySelector(selector);
  const topAt = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return hit ? (hit.closest('.copilot-console') ? 'console' : hit.closest('.lf-toasts') ? 'toast'
      : hit.closest('.voice-card-stack') ? 'voice-card' : hit.closest('.vi-floating') ? 'voice-button'
      : hit.closest('.vi-status-line') ? 'status-line' : 'page') : null;
  };
  return {
    console: rect(q('.copilot-console')),
    head: rect(q('.copilot-head')),
    tab: rect(q('.copilot-tab')),
    status: rect(q('.vi-status-line')),
    floating: rect(q('.vi-floating')),
    drawer: rect(q('.residents-drawer')),
    content: rect(q('.copilot-geometry-content')),
    toast: rect(q('.lf-toasts')),
    card: rect(q('.voice-card-stack')),
    onTop: {
      toast: topAt(q('.lf-toasts')),
      card: topAt(q('.voice-card-stack')),
      floating: topAt(q('.vi-floating')),
      status: topAt(q('.vi-status-line')),
    },
    pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
}`;

app.whenReady().then(async () => {
  try {
    const measured = await measurePages({
      paths: pagesFromArgv(process.argv),
      viewport: viewportFromArgv(process.argv),
      budgetMs: budgetFromArgv(process.argv),
      measure: MEASURE,
    });
    process.stdout.write(`${JSON.stringify(measured)}\n`, () => app.exit(0));
  } catch (error) {
    console.error(error);
    setImmediate(() => app.exit(1));
  }
});
