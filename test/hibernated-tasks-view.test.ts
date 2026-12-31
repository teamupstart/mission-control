import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HibernatedSection } from "../src/web/components/HibernatedTasks.tsx";
import { BacklogColumn } from "../src/web/components/layouts/BacklogColumn.tsx";
import { BacklogDrawer } from "../src/web/components/line/BacklogDrawer.tsx";
import { mkTask } from "./helpers/session-fixture.ts";

const record = {
  sessionId: "sdk:h",
  runtime: "sdk" as const,
  agentSessionId: "conv",
  permissionMode: null,
  checkout: null,
  noteKey: "conv",
  hibernatedAt: Date.now() - 3 * 86_400_000,
  blocker: { kind: "dependency" as const, reason: "Needs the staging Stripe key", waitingOn: "Priya", startedAt: 1 },
  failure: null,
};

test("a hibernated task is drawn with its blocker, its age and Resume", () => {
  const html = renderToStaticMarkup(createElement(HibernatedSection, {
    tasks: [mkTask({ id: "h", title: "Migrate billing webhooks", status: "hibernated", branch: "billing-v2", hibernation: record })],
  }));
  assert.match(html, /aria-label="Hibernated tasks"/);
  assert.match(html, /Hibernated<\/span><span class="bl-hib-n">1</);
  assert.match(html, /aria-label="Hibernated task: Migrate billing webhooks"/);
  assert.match(html, /Dependency<\/span><span class="bl-hib-blocker-reason">Needs the staging Stripe key/);
  assert.match(html, /Hibernated 3d ago/);
  assert.match(html, />Resume<\/button>/);
  assert.match(html, />Mark done<\/button>/);
  assert.match(html, />Cancel task<\/button>/);
  assert.match(html, /bl-hib-title">Migrate billing webhooks</);
  assert.match(html, /Its agent is stopped and uses no memory\./, "a clean hibernation says its memory is free");
  assert.doesNotMatch(html, /Could not resume/);
});

test("a failed resume shows its reason and offers Retry", () => {
  const html = renderToStaticMarkup(createElement(HibernatedSection, {
    tasks: [mkTask({
      id: "f",
      title: "Upgrade Hono",
      status: "hibernated",
      hibernation: { ...record, failure: { reason: "its checkout /wt/x no longer exists", at: 2, launch: null } },
    })],
  }));
  assert.match(html, /class="bl-hib-card is-failed"/);
  assert.match(html, /role="alert">Could not resume: its checkout \/wt\/x no longer exists\. Its worktree and conversation are kept\./);
  assert.match(html, />Retry<\/button>/);
  assert.match(html, />Mark done<\/button>/);
  assert.match(html, />Cancel task<\/button>/);
  assert.match(html, /See the note below: its agent may not have stopped cleanly\./);
});

test("a stop that had not finished never claims the agent's memory was freed", () => {
  const html = renderToStaticMarkup(createElement(HibernatedSection, {
    tasks: [mkTask({
      id: "l",
      title: "Lingering agent",
      status: "hibernated",
      hibernation: { ...record, failure: {
        reason: "Hibernate asked its agent in \"work\" to stop, but it had not exited after 10 seconds and may still be running and using memory",
        at: 3,
        launch: null,
      } },
    })],
  }));
  assert.doesNotMatch(html, /uses no memory/);
  assert.match(html, /See the note below: its agent may not have stopped cleanly\./);
  assert.match(html, /role="alert">Could not resume: Hibernate asked its agent .* may still be running and using memory\./);
});

test("no hibernated task draws nothing, and the Backlog draws the section above its queue", () => {
  assert.equal(renderToStaticMarkup(createElement(HibernatedSection, { tasks: [] })), "");
  const queued = mkTask({ id: "q", title: "Queued work", status: "backlog" });
  const sleeping = mkTask({ id: "s", title: "Sleeping work", status: "hibernated", hibernation: record });
  const html = renderToStaticMarkup(createElement(BacklogColumn, {
    tasks: [queued],
    hibernated: [sleeping],
    allTasks: [queued, sleeping],
    plan: null,
    onAssignError: () => {},
    onDragging: () => {},
    onEdit: () => {},
  }));
  const hib = html.indexOf("Hibernated task: Sleeping work");
  const queue = html.indexOf(">Queued</h3>");
  const card = html.indexOf("Queued work");
  assert.ok(hib >= 0 && queue > hib && card > queue, "Hibernated, then the Queued heading, then the queued cards");
});

test("hibernated cards highlight matching search terms and show a task-text excerpt when needed", () => {
  const html = renderToStaticMarkup(createElement(HibernatedSection, {
    tasks: [mkTask({
      id: "h",
      title: "Migrate billing webhooks",
      intent: "Rotate the signing secret before cutover",
      status: "hibernated",
      hibernation: {
        ...record,
        failure: { reason: "checkout missing", at: 2, launch: null },
      },
    })],
    highlight: "billing stripe signing checkout",
  }));
  assert.match(html, /bl-hib-title">Migrate <mark class="bl-hit">billing<\/mark> webhooks</);
  assert.match(html, /bl-hib-blocker-reason">Needs the staging <mark class="bl-hit">Stripe<\/mark> key</);
  assert.match(html, /Could not resume: <mark class="bl-hit">checkout<\/mark> missing\./);
  assert.match(html, /Task text<\/span> .*<mark class="bl-hit">signing<\/mark> secret/);
});

test("a backlog with only hibernated tasks still shows Search and omits queued-only facets", () => {
  const sleeping = mkTask({ id: "s", title: "Sleeping work", status: "hibernated", hibernation: record });
  const columnHtml = renderToStaticMarkup(createElement(BacklogColumn, {
    tasks: [],
    hibernated: [sleeping],
    allTasks: [sleeping],
    plan: null,
    onAssignError: () => {},
    onDragging: () => {},
    onEdit: () => {},
  }));
  assert.match(columnHtml, /aria-label="Search the backlog"/);
  assert.doesNotMatch(columnHtml, /aria-label="Filter the backlog/);

  const drawerHtml = renderToStaticMarkup(createElement(BacklogDrawer, {
    tasks: [sleeping],
    backlogPlan: null,
    now: Date.now(),
    autoBacklog: false,
    autopilot: null,
    autopilotGate: "launches",
    onClose: () => {},
    onEditTask: () => {},
    onOpenSitrep: () => {},
    onSetAutoBacklog: async () => true,
  }));
  assert.match(drawerHtml, /aria-label="Search the backlog"/);
  assert.doesNotMatch(drawerHtml, /aria-label="Filter the backlog/);
  assert.match(drawerHtml, /line-drawer-count">1 hibernated</);
  assert.doesNotMatch(drawerHtml, /nothing queued/);

  const mixedDrawerHtml = renderToStaticMarkup(createElement(BacklogDrawer, {
    tasks: [sleeping, mkTask({ id: "q", title: "Queued work", status: "backlog" })],
    backlogPlan: null,
    now: Date.now(),
    autoBacklog: false,
    autopilot: null,
    autopilotGate: "launches",
    onClose: () => {},
    onEditTask: () => {},
    onOpenSitrep: () => {},
    onSetAutoBacklog: async () => true,
  }));
  assert.match(mixedDrawerHtml, /line-drawer-count">1 hibernated · 1 ready</);
});
