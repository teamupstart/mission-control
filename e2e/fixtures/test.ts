import { test as base, expect, type Page } from "@playwright/test";

import { startBrowserCoverage } from "./coverage.ts";
import { FIXTURE_FEATURE_FLAGS_SEED, startDaemon, type DaemonHandle } from "./daemon.ts";
import { waitForDashboardReady } from "./dashboard-ready.ts";

/** The default-on inbox flags the `daemon` fixture seeds off unless a spec sets `legacyInbox: false`. */
export const LEGACY_INBOX_FLAGS = ["inbox-title-bar", "inbox-file-previews", "inbox-launch-failures", "focused-inbox", "inbox-scout-reports"] as const;

/**
 * The fixture daemon's `MISSION_FEATURE_FLAGS_SEED`: `FIXTURE_FEATURE_FLAGS_SEED`, plus an off for
 * `LEGACY_INBOX_FLAGS` unless a spec opts out, and nothing at all under `shippedFlagDefaults`.
 * A seed is stored once, when the fresh database is made, as an operator's off is; an id a
 * substituted registry does not declare is kept and enables nothing.
 */
/**
 * Wait until the dashboard has applied the daemon's flag snapshot, on a daemon whose seed switched
 * `inbox-title-bar` off (the `legacyInbox` default).
 *
 * Until the stream's first message arrives the dashboard resolves every flag from its registry
 * stage, so it first draws the default-on Inbox mark and then redraws the title bar without it.
 * A click in between can land on a control that is replaced under it, which on a slow runner
 * loses the click. The mark leaving is the visible proof that the stored offs are in force.
 */
export async function waitForSeededFlags(page: Page): Promise<void> {
  await expect(defaultInboxMark(page)).toHaveCount(0);
}

/**
 * The same wait with no deadline of its own, only the test's, for one that stands in front of a
 * press on a page `waitForDashboardReady` cannot serve: its stream never reads as live.
 */
export async function waitForSeededFlagsBeforePress(page: Page): Promise<void> {
  await defaultInboxMark(page).waitFor({ state: "detached" });
}

const defaultInboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });

function fixtureFlagSeed(shippedFlagDefaults: boolean, legacyInbox: boolean): string {
  if (shippedFlagDefaults) return "";
  const seed = JSON.parse(FIXTURE_FEATURE_FLAGS_SEED) as { overrides: Record<string, boolean> };
  if (legacyInbox) for (const id of LEGACY_INBOX_FLAGS) seed.overrides[id] = false;
  return JSON.stringify(seed);
}

/**
 * The suite's own `test`, with a daemon attached.
 *
 * The daemon is TEST-scoped, not worker-scoped, and that costs about a second and a half
 * per test on purpose. Sharing one daemon across a file makes every test a function of the
 * ones before it: a spec that asserts "exactly one session on the fleet" silently depends on
 * running before the spec that dispatches a second, and reordering or `-g`-filtering the
 * file breaks it in a way that reads as a product bug. A fresh daemon per test means each
 * one states its own preconditions.
 */
export const test = base.extend<{
  /**
   * Extra environment for THIS file's daemon, through `test.use({ daemonEnv: … })`.
   *
   * An option rather than an argument because the daemon boots before a test body runs, so a
   * spec that needs a different cadence has no other moment to say so. Per file rather than
   * in the shared list in `daemon.ts` deliberately: every override there runs in all four
   * workers' daemons for every spec in the suite, and a poller sped up for one spec is
   * background work the other fifty pay for.
   */
  daemonEnv: Record<string, string>;
  /**
   * Leave the product's startup picker default intact for a fresh-profile assertion.
   * Ordinary browser specs turn it off before any page can load, so their setup does not
   * become a test of onboarding.
   */
  startupPicker: boolean;
  /**
   * Leave the first-launch Setup reminder intact for the spec that owns onboarding.
   * Ordinary browser specs acknowledge it before the first page load so their layout and
   * role selectors remain about the surface they were written to exercise.
   */
  setupReminder: boolean;
  /**
   * Turn on **Show sessions started outside Mission Control** before the test runs. A spec that
   * starts an agent by hand in a terminal (a fake binary in a tmux or Herdr pane) is starting an
   * outside session, which discovery hides by default. One whose sessions all come from a
   * dispatch, a resume, or an observed pipeline worktree must NOT set this: those sessions are
   * shown with it off, and that is what such a spec should keep proving. One that pairs those
   * with a hand-started control session sets it, because the control is an outside session
   * (`session-driven-by-engine.spec.ts`); see "outsideSessions" in `e2e/README.md`.
   */
  outsideSessions: boolean;
  /**
   * Start the daemon with the shipped feature-flag defaults. Every other fixture daemon starts with
   * Copilot, Achievements and Voice switched off (`FIXTURE_FEATURE_FLAGS_SEED` in `daemon.ts`).
   * Use this for untouched installations and for the Feature flags panel and its Enable all control.
   */
  shippedFlagDefaults: boolean;
  /**
   * Add an off for the five inbox flags (`LEGACY_INBOX_FLAGS`) to that seed. They ship on by
   * default, but the suite was written while they were previews: about sixty specs open the inbox
   * through the `to answer` and `to read` title-bar segments the Inbox mark replaces, or expect a
   * checkout link in a question to open Files. Seeded off, those go on saying what they always
   * said. A spec that owns the new inbox sets `test.use({ legacyInbox: false })`, or
   * `shippedFlagDefaults: true` when it also asserts that no choice is stored at all;
   * `inbox-default-on.spec.ts` covers the shipped default.
   */
  legacyInbox: boolean;
  daemon: DaemonHandle;
  dashboard: Page;
}>({
  daemonEnv: [{}, { option: true }],
  startupPicker: [false, { option: true }],
  setupReminder: [false, { option: true }],
  outsideSessions: [false, { option: true }],
  shippedFlagDefaults: [false, { option: true }],
  legacyInbox: [true, { option: true }],

  daemon: async ({ daemonEnv, startupPicker, setupReminder, outsideSessions, shippedFlagDefaults, legacyInbox }, provide, info) => {
    const daemon = await startDaemon({ MISSION_FEATURE_FLAGS_SEED: fixtureFlagSeed(shippedFlagDefaults, legacyInbox), ...daemonEnv });
    try {
      if (!startupPicker) {
        const pinned = await fetch(`${daemon.baseURL}/api/ui/config`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ showToursOnStartup: false }),
        });
        if (!pinned.ok) throw new Error("the daemon should accept the startup-picker pin");
      }
      if (!setupReminder) {
        const checks = await fetch(`${daemon.baseURL}/api/setup/checks`);
        if (!checks.ok) throw new Error("the daemon should expose the first-launch Setup snapshot");
        const snapshot = await checks.json() as {
          snapshotToken: string;
          banner: { attentionRowIds: unknown[] };
        };
        const acknowledged = await fetch(`${daemon.baseURL}/api/setup/checks`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            snapshotToken: snapshot.snapshotToken,
            acknowledged: snapshot.banner.attentionRowIds,
          }),
        });
        if (!acknowledged.ok) {
          throw new Error("the daemon should accept the first-launch Setup acknowledgement");
        }
      }
      // The free-space floor is switched off for the same reason the pins above exist: its
      // 10 GiB default judges the machine running the suite, not the product. Below it, every
      // page grows a "Disk space is running low" banner that moves the layout a geometry spec
      // measures. A runner short of disk is enough, and so is the RAM-backed temp root Linux
      // runs use, whose mount is sized from memory (docs/test-temp-dirs.md). The specs about the
      // warning set a floor of their own; none depends on the default.
      const unfloored = await fetch(`${daemon.baseURL}/api/storage/limits`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ freeFloorBytes: null }),
      });
      if (!unfloored.ok) throw new Error("the daemon should accept switching the free-space floor off");
      if (outsideSessions) {
        const shown = await fetch(`${daemon.baseURL}/api/terminals/config`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ externalSessions: true }),
        });
        if (!shown.ok) throw new Error("the daemon should accept showing outside sessions");
      }
      await provide(daemon);
    } finally {
      if (info.status !== info.expectedStatus) {
        await info.attach("daemon.log", { body: daemon.readLog(), contentType: "text/plain" });
      }
      await daemon.stop();
    }
  },

  /**
   * The dashboard, loaded on the fleet page with a clean slate.
   *
   * `localStorage` is cleared because the dispatch modal pre-seeds its repo field from
   * `mission-control.dispatch.repo`. A fresh browser context starts empty, but a reused
   * profile - or a second test in the same context - would open the modal pointed at a repo
   * this daemon has never heard of.
   *
   * `guidedDispatch` and the startup tour picker are then pinned OFF, and
   * `conversationView` to Chat and `lineDensity` to Expanded, explicitly, and
   * none is the same statement as "it ships that way". Roughly fifty specs drive the
   * dispatch modal, and every one of them
   * expects the ordinary form with the caret in the task box; the preference decides which
   * of two forms they get. Left to the shipped default, all of them would silently depend on
   * it, and a default flip would turn the whole suite red for a reason
   * that has nothing to do with the change being made. Pinned here, that flip is one line in
   * `UI_CONFIG_DEFAULTS` and this fixture goes on saying what it always said. The specs that
   * want the pass turn it on for themselves - see `specs/guided-dispatch.spec.ts`.
   * Conversation-facing specs likewise keep their original Chat precondition; the default
   * itself is covered through the raw page fixture in `settings-conversation-picker.spec.ts`.
   *
   * `layout` is pinned to Console for the same reason. The dashboard ships Board, but the
   * suite was written while Console was the default, and a spec that wants Board says so
   * with its own PUT. The shipped default is covered through the raw page fixture in
   * `fresh-install-defaults.spec.ts`.
   *
   * `residentPlacement` is pinned to Board and Console for the same reason. Residents ship in
   * the Residents drawer, but every resident spec before it was written against residents on
   * the Board and the Console rail with the dock. `specs/residents-drawer.spec.ts` opts into
   * the drawer itself, and covers the shipped default through the raw page fixture.
   *
   * `lineHidden` and `lineDensity` are the same story and the newest instance of it. The Line
   * SHIPS Disabled (`lineHidden: true`) with `lineDensity: "condensed"`, and `line-strip.spec.ts`
   * and the drawer specs expect the expanded strip with each stage's sentence as their proof that
   * the daemon's fold arrived over SSE at all. Pinned shown and Expanded, those proofs go on
   * saying what they always said, and the shipped default is covered where it belongs:
   * `line-density.spec.ts` checks Disabled by default and toggles every mode through the raw
   * page fixture.
   *
   * Both halves are needed. The PUT is what `hydrateUiConfig()` adopts as the truth on the
   * next load; the cache write is what the FIRST PAINT reads, synchronously, before that
   * fetch has landed - and the first paint is early enough for a modal to be opened in it.
   */
  dashboard: async ({ page, daemon, daemonEnv, shippedFlagDefaults, legacyInbox }, provide) => {
    // Off by default, so an ordinary suite pays nothing for it, and started before the first
    // navigation because V8 counts calls only in functions it compiled with counters in them.
    const stopCoverage = process.env.MC_COVERAGE ? await startBrowserCoverage(page) : null;
    /*
     * Everything after the collector starts is inside the `try`, not only the test body.
     *
     * `provide` runs the test, so an assertion that throws would otherwise skip the final drain and
     * the write, and the coverage file would silently be missing every handler that test pressed
     * - a lower number with no error to explain it. The SETUP below belongs in here for the same
     * reason and one more: a preference pin or a navigation that throws leaves the sampling timer
     * and the CDP session running with nothing to stop them.
     */
    try {
      const pinned = await fetch(`${daemon.baseURL}/api/ui/config`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          guidedDispatch: false,
          showToursOnStartup: false,
          conversationView: "chat",
          lineDensity: "expanded",
          lineHidden: false,
          layout: "console",
          residentPlacement: "fleet",
        }),
      });
      expect(pinned.ok, "the daemon should accept the dashboard preference pins").toBe(true);
      // Establish the origin without booting the application. A dashboard followed by a
      // reload left its uncancelled Setup/catalog probes competing with the next boot.
      await page.goto(`${daemon.baseURL}/api/health`);
      await page.evaluate(() => window.localStorage.clear());
      await page.evaluate(() =>
        window.localStorage.setItem(
          "mission-control.ui",
          JSON.stringify({
            guidedDispatch: false,
            showToursOnStartup: false,
            conversationView: "chat",
            lineDensity: "expanded",
            lineHidden: false,
            lineHiddenDefaultApplied: true,
            residentPlacement: "fleet",
          }),
        ),
      );
      await page.goto(`${daemon.baseURL}/#/fleet`);
      // Exact: a spec that switches discovery on (`session-driven-by-engine.spec.ts`) adopts
      // whatever agents the machine is running, and a rail row whose title merely mentions
      // "dispatch" would otherwise make this ready check a strict-mode violation.
      await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
      // Only when the fixture's own seed is in force: a spec that brings its own seed decides.
      if (legacyInbox && !shippedFlagDefaults && daemonEnv.MISSION_FEATURE_FLAGS_SEED === undefined) {
        await waitForSeededFlags(page);
      }
      // The bar is drawn before the daemon's first snapshot, with every default-on control, and
      // moves when the stored flags arrive, whatever the seed. Hand the page over only after that,
      // so no spec's first press lands on a moving button. Under the fixture's own seed the line
      // above has already bounded it. A spec's own seed was never waited for, so this wait has no
      // deadline of its own and adds none to that spec.
      await waitForDashboardReady(page);
      await provide(page);
    } finally {
      if (stopCoverage) await stopCoverage();
    }
  },
});

export { expect };
