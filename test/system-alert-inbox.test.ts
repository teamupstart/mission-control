// System alerts in the Attention Inbox (`system-notifications`): the fold, its figures, the tray
// counts, notification and Away rules, the card, and the browser-spec fixture's refusal.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, parse } from "node:path";
import test, { after } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ServerEvent } from "../src/shared/types.ts";
import type { AlertScope, NotifySwitches } from "../src/shared/alerts.ts";
import type { SystemNotification } from "../src/shared/system-notifications.ts";
import type { SystemAlertControls } from "../src/web/components/SystemAlertCard.tsx";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-system-alert-inbox-");
process.env.MISSION_HOME = join(home, "state");

const { INBOX_TITLE_BAR_FLAG_ID, SYSTEM_NOTIFICATIONS_FLAG_ID, WORKFLOW_INBOX_CARDS_FLAG_ID } =
  await import("../src/shared/feature-flag-registry.ts");
const { UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
const { attentionDismissalKeys, foldAttention } = await import("../src/shared/inbox/fold.ts");
const { inboxFigures } = await import("../src/shared/inbox/figures.ts");
const { detectAlerts, shouldDeliver } = await import("../src/shared/alerts.ts");
const { emptyBuffer, eventLines, foldAlerts, rollupLine } = await import("../src/shared/away-buffer.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent, getFeatureFlagsConfig } = await import("../src/server/feature-flags/index.ts");
const { snoozeAttentionItem } = await import("../src/server/attention-snoozes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { SystemNotificationService } = await import("../src/server/system-notifications/index.ts");
const { SYSTEM_NOTIFICATION_FIXTURE_FILE, isDisposableStateDir, startSystemNotificationFixture } =
  await import("../src/server/system-notifications/test-fixture.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { api } = await import("../src/web/lib/api.ts");
const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
const { withOverlayHost } = await import("./helpers/overlay-host.ts");
const { mkReportControls } = await import("./helpers/report-fixture.ts");
const { SystemAlertCard, systemAlertOccurrence } = await import("../src/web/components/SystemAlertCard.tsx");
const { SnoozedReminderInboxRow } = await import("../src/web/components/ReviewSnooze.tsx");
const { entriesForTab, inboxSplitEntries } = await import("../src/web/lib/inbox-split.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const alert = (over: Partial<SystemNotification> = {}): SystemNotification => {
  const key = over.key ?? "scheduled";
  return {
    id: `database-backup:${key}`, source: "database-backup", key, sourceLabel: "Database backup",
    title: "Scheduled database backup failed", summary: "The backup folder is not writable.", details: null,
    fingerprint: "EACCES", occurrenceRevision: 1, occurrenceCount: 1, firstSeenAt: 1_000, lastSeenAt: 1_000,
    settingsLink: null, canFix: true, canRetry: false, remediationTaskId: null, remediationSessionId: null,
    ...over,
  };
};
const ITEM = "system-alert:database-backup:scheduled";
type Input = Parameters<typeof foldAttention>[0];
const fold = (over: Partial<Input> = {}) => foldAttention({ sessions: [], reviews: [], ensembles: [], ...over });

// ---- the fold ----

test("each open alert is one ask of its own, longest open first, and belongs to no session", () => {
  const result = fold({ systemNotifications: [alert({ key: "newer", firstSeenAt: 2_000 }), alert()] });
  assert.deepEqual(result.items.map((item) => [item.kind, item.id]), [
    ["system_alert", ITEM],
    ["system_alert", "system-alert:database-backup:newer"],
  ]);
  assert.equal(result.total, 2);
  assert.equal(result.toRead, 0);
  const figures = inboxFigures(result);
  assert.equal(figures.asks, 2);
  assert.equal(figures.blocking, 2);
  assert.equal(figures.bySession.size, 0);
});

test("with no alerts passed the fold is exactly the one it was", () => {
  assert.deepEqual(fold({ systemNotifications: [] }), fold());
  assert.equal("snoozedSystemAlerts" in fold({ systemNotifications: [alert()] }), false);
});

test("the System alerts category off hides the rows and the snoozed ones, and their count", () => {
  const categories = { systemAlerts: false };
  const snoozes = new Map([[ITEM, { rule: "system-alert", until: 50 }]]);
  const result = fold({ systemNotifications: [alert(), alert({ key: "other" })], categories, snoozes, now: 10 });
  assert.deepEqual(result.items, []);
  assert.equal(result.total, 0);
  assert.equal(result.snoozedSystemAlerts, undefined);
});

test("a snoozed alert leaves the asks for the Snoozed tab and returns when the time is up, with or without inbox rules", () => {
  const snoozes = new Map([[ITEM, { rule: "system-alert", until: 50 }]]);
  for (const inboxRules of [false, true]) {
    const input = { systemNotifications: [alert()], snoozes, inboxRules };
    const held = fold({ ...input, now: 49 });
    assert.deepEqual(held.items, []);
    assert.deepEqual(held.snoozedSystemAlerts?.map((row) => [row.id, row.until]), [[ITEM, 50]]);
    assert.equal(inboxFigures(held).asks, 0);
    assert.equal(inboxFigures(held).snoozed, 1);
    const entries = entriesForTab(inboxSplitEntries(held, [], null), "snoozed");
    assert.deepEqual(entries.map((entry) => [entry.type, entry.title]), [["snoozedReminder", alert().title]]);

    const back = fold({ ...input, now: 50 });
    assert.deepEqual(back.items.map((item) => item.id), [ITEM]);
    assert.equal(back.snoozedSystemAlerts, undefined);
  }
  // A snooze stored under another rule says nothing about this alert.
  const other = new Map([[ITEM, { rule: "workflow-run", until: 50 }]]);
  assert.equal(fold({ systemNotifications: [alert()], snoozes: other, now: 10 }).total, 1);
});

test("a dismissal by key covers one problem, never the next", () => {
  const keys = (revision: number) =>
    attentionDismissalKeys({ kind: "system_alert", id: ITEM, notification: alert({ occurrenceRevision: revision }) });
  assert.deepEqual(keys(1), [{ itemId: ITEM, occurrence: "1" }]);
  assert.notDeepEqual(keys(1), keys(2));
});

// ---- notifications and Away ----

const scope = (systemNotifications?: SystemNotification[]): AlertScope => ({
  sessions: [], reviews: [], tasks: [], ...(systemNotifications ? { systemNotifications } : {}),
} as AlertScope);
const raised = (before?: SystemNotification[], next?: SystemNotification[]) =>
  detectAlerts(scope(before), scope(next)).map((a) => a.systemNotificationId);

test("an alert is announced when it opens and when its problem changes, never on a repeat", () => {
  assert.deepEqual(raised([], [alert()]), ["database-backup:scheduled"]);
  assert.deepEqual(raised([alert()], [alert({ occurrenceCount: 4, lastSeenAt: 9_000 })]), []);
  assert.deepEqual(raised([alert()], [alert({ occurrenceRevision: 2, fingerprint: "ENOSPC" })]), ["database-backup:scheduled"]);
  assert.deepEqual(raised([alert()], []), []);
});

test("alerts already open when the flag turns on or the page loads are not announced", () => {
  assert.deepEqual(raised(undefined, [alert()]), []);
  assert.deepEqual(raised([alert()], undefined), []);
});

test("turning the preview on sends the alerts already open with the flag, before their own updates", () => {
  setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, false);
  const { registry, service, stop } = daemon();
  const events: ServerEvent[] = [];
  const unsubscribe = registry.subscribe((event) => events.push(event));
  const change = (enabled: boolean, other = false) => {
    events.length = 0;
    registry.emitFeatureFlags(getFeatureFlagsConfig());
    setFlag(other ? INBOX_TITLE_BAR_FLAG_ID : SYSTEM_NOTIFICATIONS_FLAG_ID, enabled);
    registry.emitFeatureFlags(getFeatureFlagsConfig());
    return events.filter((event) => event.type === "feature_flags").at(-1)?.systemNotifications?.map((n) => n.id);
  };
  try {
    service.raise(problem);
    assert.deepEqual(change(true), ["database-backup:scheduled"]);
    assert.equal(change(true, true), undefined, "another flag's change carries no list");
    assert.equal(change(false), undefined);
  } finally {
    unsubscribe();
    stop();
    setFlag(INBOX_TITLE_BAR_FLAG_ID, false);
  }
});

test("the daemon can read open alerts before the Away watcher takes its first look", () => {
  const boot = readFileSync(new URL("../src/server/index.ts", import.meta.url), "utf8");
  const reader = boot.indexOf("registry.setSystemNotificationsReader(");
  assert.ok(reader > 0 && reader < boot.indexOf("= startAwayWatcher("));
});

test("desktop delivery is opt in, off by default, and never happens with no switches to read", () => {
  const [raisedAlert] = detectAlerts(scope([]), scope([alert()]));
  assert.ok(raisedAlert);
  const defaults: NotifySwitches = UI_CONFIG_DEFAULTS.alerts.notify;
  assert.equal(defaults.systemAlerts, false);
  assert.equal(shouldDeliver(raisedAlert, defaults, false), false);
  assert.equal(shouldDeliver(raisedAlert, null, false), false);
  assert.equal(shouldDeliver(raisedAlert, { ...defaults, systemAlerts: true }, false), true);
});

test("the Away digest names a system alert and counts it", () => {
  const buffer = foldAlerts(emptyBuffer(1), detectAlerts(scope([]), scope([alert()])), 2);
  assert.match(rollupLine(buffer), /1 system alert/);
  assert.match(eventLines(buffer, 5).join("\n"), /Scheduled database backup failed/);
});

// ---- the daemon's counts, which the tray and title bar read ----

function setFlag(id: string, enabled: boolean): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}

function daemon() {
  openDb().exec("DELETE FROM system_notifications; DELETE FROM attention_snoozes;");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const service = new SystemNotificationService({
    registry, tasks, remediationWorkspacesDir: join(home, "remediation"),
    stateDir: process.env.MISSION_HOME!, bootHandoffPath: join(home, "boot.json"),
  });
  registry.setSystemNotificationsReader(() => service.listOpen());
  return { registry, tasks, service, stop: () => { service.stop(); registry.setSystemNotificationsReader(null); } };
}
const problem = { source: "database-backup", key: "scheduled", fingerprint: "EACCES", title: "Backup failed", summary: "Not writable." };

test("an alert is in the tray's counts even with the title bar off, and leaves on snooze, resolve and flag off", () => {
  setFlag(INBOX_TITLE_BAR_FLAG_ID, false);
  setFlag(WORKFLOW_INBOX_CARDS_FLAG_ID, false);
  setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);
  const { registry, service, stop } = daemon();
  const events: ServerEvent["type"][] = [];
  const unsubscribe = registry.subscribe((event) => events.push(event.type));
  try {
    assert.equal(registry.reportCountsNow().inbox, undefined);
    service.raise(problem);
    assert.ok(events.includes("system_notification_upsert"));
    assert.equal(registry.reportCountsNow().inbox?.asks, 1);

    setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, false);
    assert.equal(registry.reportCountsNow().inbox, undefined);
    assert.equal(registry.awayScopeView().systemNotifications, undefined);
    setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);
    assert.equal(registry.awayScopeView().systemNotifications?.length, 1);

    snoozeAttentionItem({ itemId: ITEM, rule: "system-alert", until: Date.now() + 60_000, snoozedAt: Date.now() });
    assert.equal(registry.reportCountsNow().inbox?.asks, 0);

    service.resolve("database-backup", "scheduled");
    assert.equal(registry.reportCountsNow().inbox, undefined);
  } finally {
    unsubscribe();
    stop();
  }
});

// ---- the card ----

const controls: SystemAlertControls = {
  onFix: async () => ({ ok: true, taskId: null, sessionId: null }),
  taskEnded: () => false,
  onRetry: async () => ({ ok: true, message: "" }),
  onAcknowledge: async () => null,
  onRemindLater: async () => null,
  onShowNow: async () => null,
  onOpenSettings: () => {},
};
const card = (over: Partial<SystemNotification> = {}, withControls = true) =>
  renderToStaticMarkup(createElement(SystemAlertCard, {
    itemId: ITEM, notification: alert(over), onOpenSession: () => {}, ...(withControls ? { controls } : {}),
  }));

test("the card says what failed and draws only the ways out the alert offers", () => {
  const plain = card();
  assert.match(plain, /aria-label="System alert: Scheduled database backup failed"/);
  assert.match(plain, /Database backup/);
  assert.match(plain, /The backup folder is not writable\./);
  assert.match(plain, />Acknowledge</);
  assert.match(plain, />Remind me later ▾</);
  assert.match(plain, />Fix with agent</);
  assert.doesNotMatch(plain, />Retry<|technical details|Open session/);

  const full = card({
    canRetry: true, details: "EACCES: permission denied",
    settingsLink: { category: "storage", anchor: "storage/backups", label: "Open backup settings" } as SystemNotification["settingsLink"],
  });
  assert.match(full, />Retry</);
  assert.match(full, />Open backup settings</);
  assert.match(full, />Show technical details</);
  assert.doesNotMatch(full, /EACCES/, "the details stay folded until they are asked for");
  assert.doesNotMatch(card({ canFix: false }), /Fix with agent/);
  assert.doesNotMatch(card({}, false), /<button/);
});

test("the fix control follows the troubleshooting session: starting, then Open session", () => {
  assert.match(card({ remediationTaskId: "t-1" }), /disabled=""[^>]*>Starting agent…</);
  const running = card({ remediationTaskId: "t-1", remediationSessionId: "s-1" });
  assert.match(running, />Open session</);
  assert.doesNotMatch(running, /Fix with agent|Starting agent/);
});

test("the occurrence line counts repeats only when there are some", () => {
  const now = 7_200_000;
  assert.match(systemAlertOccurrence({ occurrenceCount: 1, firstSeenAt: 1, lastSeenAt: 1 }, now), /^First seen /);
  assert.match(systemAlertOccurrence({ occurrenceCount: 3, firstSeenAt: 1, lastSeenAt: now - 60_000 }, now), /^Failed 3 times · first seen .+ · last .+/);
});

test("a snoozed alert is drawn with no session, and offers Show now", () => {
  const html = renderToStaticMarkup(createElement(SnoozedReminderInboxRow, {
    row: { kind: "system_alert", id: ITEM, notification: alert(), until: Date.now() + 60_000 }, onShowNow: async () => null, onOpenSession: () => {},
  }));
  assert.match(html, /aria-label="Snoozed: Scheduled database backup failed"/);
  assert.match(html, />Show now</);
});

// ---- the inbox around the card ----

function drawInbox(result: ReturnType<typeof foldAttention>, withControls: boolean): string {
  return renderToStaticMarkup(withOverlayHost(createElement(AttentionInbox, {
    fold: result, onClose: () => {}, onDismiss: async () => null, onOpenEnsemble: () => {}, onOpenSession: () => {},
    reports: mkReportControls(null).controls, ...(withControls ? { systemAlerts: controls } : {}),
  })));
}

test("the inbox draws an open and a snoozed alert with or without controls, and nothing once both clear", () => {
  const open = fold({ systemNotifications: [alert()] });
  const snoozed = fold({
    systemNotifications: [alert()], snoozes: new Map([[ITEM, { rule: "system-alert", until: 50 }]]), now: 10,
  });
  assert.match(drawInbox(open, true), /aria-label="System alert: Scheduled database backup failed"[\s\S]*>Fix with agent</);
  const bare = drawInbox(open, false);
  assert.match(bare, /aria-label="System alert: Scheduled database backup failed"/);
  assert.doesNotMatch(bare, /Fix with agent|Acknowledge/);

  assert.match(drawInbox(snoozed, true), /aria-label="Snoozed: Scheduled database backup failed"[\s\S]*>Show now</);
  const bareSnoozed = drawInbox(snoozed, false);
  assert.match(bareSnoozed, /aria-label="Snoozed: Scheduled database backup failed"/);
  assert.doesNotMatch(bareSnoozed, />Show now</);

  assert.doesNotMatch(drawInbox(fold({ systemNotifications: [] }), true), /Scheduled database backup failed/);
});

test("the alerts popover is the one place the notify switches are drawn, and it is given the flag", () => {
  const root = new URL("../src/web/", import.meta.url);
  const callers = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name))
    .flatMap((name) => [...readFileSync(new URL(name, root), "utf8").matchAll(/<AlertPanel\b[\s\S]*?\/>/g)].map((match) => ({ name, markup: match[0] })));
  assert.deepEqual(callers.map((caller) => caller.name), [join("components", "AlertBar.tsx")]);
  assert.match(callers[0]!.markup, /systemAlerts=\{systemAlerts\}/);
});

// ---- the dashboard's calls, answered by the daemon's real routes ----

test("each dashboard call reads its route's answer: success, a retry that failed, a refusal and no daemon", async () => {
  setFlag(SYSTEM_NOTIFICATIONS_FLAG_ID, true);
  const { registry, tasks, service, stop } = daemon();
  const app = buildApp({
    registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry), systemNotifications: service,
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("host", "127.0.0.1:7317");
    return app.request(path, { ...init, headers });
  }) as typeof fetch;
  let retry: { ok: boolean; message?: string } = { ok: false, message: "Still not writable." };
  service.registerSource({ id: "database-backup", label: "Database backup", retry: async () => retry });
  try {
    const { id } = service.raise(problem);
    assert.deepEqual(await api.retrySystemNotification(id), { ok: false, message: "Still not writable." });
    retry = { ok: true };
    assert.deepEqual(await api.retrySystemNotification(id), { ok: true, message: "Retry finished." });

    const fixed = await api.fixSystemNotification(id);
    assert.equal(fixed.ok, true);
    assert.equal(fixed.sessionId, null, "the session has no id until it launches");
    assert.equal(fixed.task?.kind, "chat");
    assert.equal((await api.acknowledgeSystemNotification(id)).ok, true);

    // Cleared while its card was still drawn: every action says so and none throws.
    service.resolve(problem.source, problem.key);
    const gone = "System notification not found";
    assert.deepEqual(await api.retrySystemNotification(id), { ok: false, message: gone });
    const refusals = [await api.fixSystemNotification(id), await api.acknowledgeSystemNotification(id)];
    assert.deepEqual(refusals.map(({ ok, error }) => ({ ok, error })), refusals.map(() => ({ ok: false, error: gone })));

    // A daemon that never answers gives the card its controls back, and says so.
    const realTimeout = AbortSignal.timeout;
    AbortSignal.timeout = () => AbortSignal.abort(new DOMException("signal timed out", "TimeoutError"));
    globalThis.fetch = async (_path, init) => { init?.signal?.throwIfAborted(); throw new Error("sent with no deadline"); };
    try {
      const silent = "the daemon did not answer in time";
      assert.equal((await api.acknowledgeSystemNotification(id)).error, silent);
      assert.equal((await api.fixSystemNotification(id)).error, silent);
      const retried = await api.retrySystemNotification(id);
      assert.equal(retried.ok, false);
      assert.match(retried.message, /may still be running/);
    } finally {
      AbortSignal.timeout = realTimeout;
    }

    globalThis.fetch = async () => { throw new Error("connection refused"); };
    assert.deepEqual(await api.retrySystemNotification(id), { ok: false, message: "connection refused" });
    assert.equal((await api.acknowledgeSystemNotification(id)).error, "connection refused");
  } finally {
    globalThis.fetch = realFetch;
    stop();
  }
});

// ---- the browser specs' fixture ----

test("the fixture runs only when asked for, and only over a state directory physically inside the temp dir", () => {
  const { service, stop } = daemon();
  const outside = parse(process.cwd()).root;
  const link = join(home, "link-out");
  symlinkSync(outside, link);
  const warned = console.warn;
  const warnings: string[] = [];
  console.warn = (text: string) => { warnings.push(text); };
  try {
    assert.equal(isDisposableStateDir(home), true);
    for (const dir of [outside, link, join(home, "missing")]) {
      assert.equal(isDisposableStateDir(dir), false, dir);
      assert.equal(startSystemNotificationFixture(service, dir, true), null, dir);
    }
    assert.equal(warnings.length, 3);
    assert.match(warnings[0]!, /refused/);
    assert.equal(startSystemNotificationFixture(service, home), null, "not asked for");
  } finally {
    console.warn = warned;
    stop();
  }
});

test("the fixture applies each command once, and its retry resolves the alert only when it succeeds", async () => {
  const { service, stop } = daemon();
  const dir = join(home, "fixture");
  mkdirSync(dir);
  const send = (command: object) => appendFileSync(join(dir, SYSTEM_NOTIFICATION_FIXTURE_FILE), `${JSON.stringify(command)}\n`);
  const until = async (done: () => boolean) => {
    for (let tries = 0; !done(); tries++) {
      assert.ok(tries < 100, "the fixture did not apply the command");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  const stopFixture = startSystemNotificationFixture(service, dir, true);
  assert.ok(stopFixture);
  try {
    send({ do: "source", id: "database-backup", label: "Database backup", retry: { ok: false, message: "Still failing." } });
    send({ do: "raise", ...problem });
    await until(() => service.listOpen().length === 1);
    const [open] = service.listOpen();
    assert.equal(open!.canRetry, true);
    assert.equal(open!.occurrenceCount, 1);
    const failed = await service.retry(open!.id);
    assert.ok(failed.ok && !failed.result.ok);
    assert.equal(service.listOpen().length, 1);

    send({ do: "source", id: "database-backup", label: "Database backup", retry: { ok: true, message: "Done." } });
    send({ do: "raise", ...problem });
    await until(() => service.listOpen()[0]?.occurrenceCount === 2);
    const passed = await service.retry(open!.id);
    assert.ok(passed.ok && passed.result.ok);
    assert.deepEqual(service.listOpen(), []);
  } finally {
    stopFixture();
    stop();
  }
});
