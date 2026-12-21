import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { CONDUCTOR_INTEGRATION_ENABLED, setupFamilyAvailable, visibleSetupFamilyIds } from "../src/shared/conductor-integration.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagId } from "../src/shared/feature-flags.ts";
import {
  SETUP_DERIVED_ROW_IDS,
  SETUP_FAMILY_IDS,
  SETUP_FAMILY_INFO,
  SETUP_FLAG_INPUTS,
  SHAPER_SIGN_INS_INFO,
  SetupRowIdSchema,
  setupFamilyFlagOn,
  setupReadingFlags,
  type SetupChecksSnapshot,
  type SetupRowView,
} from "../src/shared/setup-catalog.ts";
import { SIGN_IN_REASONS, ShaperManifestSchema, ShaperSchema, ShapingConfigSchema, type ShapingSignInView } from "../src/shared/shaping.ts";
import {
  SHAPER_SIGN_INS_FALLBACK,
  SIGN_IN_REMINDER_MS,
  SIGN_IN_REMINDERS_MAX,
  lapseBannerIds,
  nextReminderPrune,
  pruneSignInReminders,
  shaperSignInsStatus,
  signInExpiryPhrase,
  signInLapsed,
  signInReminded,
  signInRemindersWith,
} from "../src/shared/shaping-sign-in.ts";
import { UiConfigPatchSchema, UiConfigSchema } from "../src/shared/protocol.ts";
import { setupChecksView } from "../src/server/setup/index.ts";
import { shaperSignInsRow, switchedOnSignInConnections } from "../src/server/setup/shaper-sign-ins.ts";
import { connectionId } from "../src/server/shaping/sign-in/connection.ts";
import type { SetupDeps } from "../src/server/setup/types.ts";
import { SetupPanel } from "../src/web/components/SetupPanel.tsx";
import { ShaperSignInLapseBannerView, signInConnectionsOf } from "../src/web/components/ShaperSignInLapseBanner.tsx";
import { signInConnectionRow, shaperSignInRow } from "../src/web/lib/shaping-settings.ts";
import { shapingKeyRefresh } from "../src/web/useSetupChecks.ts";
import { shapingSetupKey } from "../src/web/lib/shaping-sign-ins.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { shaperLabels, SHAPER_SIGN_IN_OFF, ShaperSignInProvider, type ShaperSignInProps } from "../src/web/useShaperSignIn.ts";

const TARGET = { url: "https://tools.acme.example/mcp", scope: "mcp:context", issuer: null };
const ID = connectionId(TARGET);
const OTHER_TARGET = { url: "https://other.acme.example/mcp", scope: "mcp:other", issuer: null };
const OTHER_ID = connectionId(OTHER_TARGET);

const shaper = (id: string, target: { url: string; scope: string }) => ({
  id, label: `Label of ${id}`, stage: "select",
  transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: target.url, headers: {}, auth: { type: "oauth", scope: target.scope } } },
});

function entry(over: Partial<ShapingSignInView> = {}): ShapingSignInView {
  return {
    id: ID, url: TARGET.url, scope: TARGET.scope, issuer: null, state: "signed_out", storage: "keychain",
    expiresAt: null, attempt: over.state === "pending" ? 7 : null, reason: null, shapers: ["acme"], ...over,
  };
}
const LAPSED = entry({ reason: SIGN_IN_REASONS.signInAgain });

// ---------------------------------------------------------------------------------------------
// Shared helpers

test("a lapse is signed out with the server's reason, never an operator's own sign-out or a pending retry", () => {
  assert.equal(signInLapsed(LAPSED), true);
  assert.equal(signInLapsed(entry({ reason: null })), false, "an operator's sign-out carries no reason");
  // `begin()` keeps the reason in memory, so a retry in flight still carries it: the state decides.
  assert.equal(signInLapsed(entry({ state: "pending", reason: SIGN_IN_REASONS.signInAgain })), false);
  assert.equal(signInLapsed(entry({ state: "signed_in", reason: SIGN_IN_REASONS.signInAgain })), false);
  assert.equal(signInLapsed(entry({ reason: SIGN_IN_REASONS.signedOut })), false, "another reason is not a lapse");
});

test("the expiry phrase is local time from expiresAt and says nothing without a token that is still valid", () => {
  const now = new Date(2026, 11, 18, 9, 0, 0).getTime();
  const at = (h: number, m: number) => new Date(2026, 11, 18, h, m, 0).getTime();
  assert.equal(signInExpiryPhrase({ expiresAt: at(15, 40) }, now), "Access token valid until 15:40");
  assert.equal(signInExpiryPhrase({ expiresAt: at(7 + 0, 5) }, at(6, 0)), "Access token valid until 07:05", "hours and minutes are zero padded");
  assert.equal(signInExpiryPhrase({ expiresAt: null }, now), null);
  assert.equal(signInExpiryPhrase({ expiresAt: at(8, 59) }, now), null, "an expired token is not valid until anything");
  assert.equal(signInExpiryPhrase({ expiresAt: now }, now), null);
  const tomorrow = new Date(2026, 11, 19, 1, 30, 0).getTime();
  assert.match(signInExpiryPhrase({ expiresAt: tomorrow }, now) ?? "", /^Access token valid until Dec 19, 01:30$/);
});

test("a reminder holds a day, and only until then", () => {
  const now = 1_000_000;
  const held = signInRemindersWith({}, ID, now);
  assert.deepEqual(held, { [ID]: now + SIGN_IN_REMINDER_MS });
  assert.equal(signInReminded(held, ID, now + SIGN_IN_REMINDER_MS - 1), true);
  assert.equal(signInReminded(held, ID, now + SIGN_IN_REMINDER_MS), false);
  assert.equal(signInReminded(held, OTHER_ID, now), false);
  assert.equal(signInReminded({}, "__proto__", now), false);
});

test("a reminder record stays within its bound, dropping the soonest to end and never the one just made", () => {
  let reminders: Record<string, number> = {};
  for (let i = 0; i < SIGN_IN_REMINDERS_MAX; i += 1) reminders[String(i).padStart(32, "0")] = 10_000 + i;
  const next = signInRemindersWith(reminders, "new".padEnd(32, "0"), 1);
  assert.equal(Object.keys(next).length, SIGN_IN_REMINDERS_MAX);
  assert.ok(Object.hasOwn(next, "new".padEnd(32, "0")));
  assert.equal(Object.hasOwn(next, "0".padStart(32, "0")), false);
  reminders = next;
  assert.ok(UiConfigSchema.safeParse({ shapingSignInReminders: reminders }).success);
});

test("the banner names lapsed connections that a switched-on shaper uses, unless reminded", () => {
  const now = 5_000;
  const list = [LAPSED, entry({ id: OTHER_ID, url: OTHER_TARGET.url, scope: OTHER_TARGET.scope, reason: SIGN_IN_REASONS.signInAgain })];
  assert.deepEqual(lapseBannerIds(list, [ID, OTHER_ID], {}, now), [ID, OTHER_ID]);
  assert.deepEqual(lapseBannerIds(list, [ID], {}, now), [ID], "a connection the snapshot does not name raises no banner");
  assert.deepEqual(lapseBannerIds(list, undefined, {}, now), [], "no Sign-ins row, no banner");
  assert.deepEqual(lapseBannerIds(list, [ID, OTHER_ID], { [ID]: now + 1 }, now), [OTHER_ID]);
  assert.deepEqual(lapseBannerIds(list, [ID, OTHER_ID], { [ID]: now }, now), [ID, OTHER_ID], "a reminder that has ended no longer holds");
  assert.deepEqual(lapseBannerIds([entry({ reason: null })], [ID], {}, now), [], "an operator's sign-out is not a lapse");
});

test("a connection the banner named stays while its sign-in is pending, and leaves when it signs in or is cancelled by a reminder", () => {
  const pending = entry({ state: "pending", reason: SIGN_IN_REASONS.signInAgain });
  assert.deepEqual(lapseBannerIds([pending], [ID], {}, 1, new Set([ID])), [ID]);
  assert.deepEqual(lapseBannerIds([pending], [ID], {}, 1, new Set()), [], "a pending sign-in the banner never named is not its business");
  assert.deepEqual(lapseBannerIds([entry({ state: "signed_in", reason: SIGN_IN_REASONS.signInAgain })], [ID], {}, 1, new Set([ID])), []);
  assert.deepEqual(lapseBannerIds([pending], [ID], { [ID]: 10 }, 1, new Set([ID])), [], "Remind me tomorrow wins while pending too");
});

test("reminders are pruned once a connection is gone, signed in or its day has passed", () => {
  const now = 100;
  const reminders = { [ID]: now + 50, [OTHER_ID]: now + 50 };
  assert.equal(pruneSignInReminders(reminders, [LAPSED], [ID, OTHER_ID], now), reminders, "nothing to drop returns the record itself");
  assert.deepEqual(pruneSignInReminders(reminders, [LAPSED], [ID], now), { [ID]: now + 50 }, "a connection no shaper names");
  assert.deepEqual(pruneSignInReminders(reminders, [entry({ state: "signed_in" })], [ID, OTHER_ID], now), { [OTHER_ID]: now + 50 }, "signed in again");
  assert.deepEqual(pruneSignInReminders({ [ID]: now }, [LAPSED], [ID], now), {}, "a day that has passed");
  assert.deepEqual(pruneSignInReminders(reminders, [], [ID, OTHER_ID], now), reminders, "a list that does not hold the connection yet keeps it");
});

test("a refused prune is not resubmitted by its rollback, and a later cycle still writes after a success", () => {
  const now = 100;
  const signedIn = [entry({ state: "signed_in" })];
  const held = { [ID]: now + 50 };
  // Remind, then sign in: the prune writes {}.
  let step = nextReminderPrune(held, signedIn, [ID], now, "");
  assert.deepEqual(step.write, {});
  // The optimistic update shows {}, which needs no pruning: the attempt is kept, not forgotten.
  step = nextReminderPrune({}, signedIn, [ID], now, step.attempted);
  assert.deepEqual(step.write, null);
  assert.equal(step.attempted, JSON.stringify({}));
  // The daemon refuses and the rollback restores the stale record: not written again.
  assert.equal(nextReminderPrune(held, signedIn, [ID], now, step.attempted).write, null);
  // After a successful write the caller clears the attempt, so the next cycle writes the same record.
  assert.deepEqual(nextReminderPrune(held, signedIn, [ID], now, "").write, {});
});

test("the first shaping key to arrive reads Setup again, and an unchanged or absent key does not", () => {
  assert.equal(shapingKeyRefresh(null, "k1"), true, "a read taken before the first snapshot had no key");
  assert.equal(shapingKeyRefresh("k1", "k1"), false);
  assert.equal(shapingKeyRefresh("k1", "k2"), true);
  assert.equal(shapingKeyRefresh("k1", null), false, "a key that goes with the flags is the flag stamp's to answer");
  assert.equal(shapingKeyRefresh(null, null), false);
});

test("the owning entry's label wins for a repeated shaper id", () => {
  const config = { shapers: [{ id: "a", label: "First" }, { id: "b", label: "Other" }, { id: "a", label: "Repeat" }] } as never;
  assert.deepEqual(shaperLabels(config), { a: "First", b: "Other" });
  assert.deepEqual(shaperLabels(null), {});
});

test("the Setup row's enablement follows the flags captured for the read, not the live ones", async () => {
  let live = true;
  const view = await setupChecksView(setupDeps({
    flagEnabled: () => true,
    // The flag flips while the read waits on the PATH refresh, before the row's own enablement check.
    refreshPath: async () => { live = false; },
    shaperSignIns: { enabled: () => live, view: () => [LAPSED], config: () => config([shaper("acme", TARGET)], { acme: true }), folder: async () => [] },
  }));
  assert.equal(view.rows.some((row) => row.family === "sign-ins"), true, "a live flag that flips mid-read does not drop the row the stamp promised");
});

test("the Sign-ins row is satisfied only when every connection is signed in", () => {
  assert.equal(shaperSignInsStatus([ID], [entry({ state: "signed_in" })]).state, "satisfied");
  assert.equal(shaperSignInsStatus([ID, OTHER_ID], [entry({ state: "signed_in" })]).state, "needs-setup");
  const gap = shaperSignInsStatus([ID], [LAPSED]);
  assert.equal(gap.state, "needs-setup");
  assert.equal(gap.state === "needs-setup" ? gap.why : "", SHAPER_SIGN_INS_FALLBACK);
  assert.match(SHAPER_SIGN_INS_FALLBACK, /^Tasks still start\. Until you sign in, this shaper is not called, and each session it would have shaped shows Context degraded with the reason\.$/);
  assert.equal(shaperSignInsStatus([ID], []).state, "needs-setup", "a connection the list lacks is not signed in");
});

// ---------------------------------------------------------------------------------------------
// The row builder

test("one builder serves a shaper row and a connection, so Settings keeps its states", () => {
  const options = { enabled: true, links: {}, now: 0 };
  const stored = ShaperSchema.parse(shaper("acme", TARGET));
  for (const view of [null, entry(), entry({ state: "renewing" }), entry({ state: "pending" }), entry({ state: "signed_in" }), entry({ state: "signed_in", storage: "memory" })]) {
    assert.deepEqual(shaperSignInRow(stored, "acme", { ...options, signIns: view ? [view] : [] }), signInConnectionRow(view, options));
  }
  assert.equal(shaperSignInRow(ShaperSchema.parse({ ...shaper("plain", TARGET), transport: { type: "http", url: "https://x.example/api", headers: {} } }), "plain", { ...options, signIns: [] }), null);
});

test("a signed-in sentence ends with the access token's expiry, and renewing keeps Settings' controls", () => {
  const now = new Date(2026, 11, 18, 9, 0, 0).getTime();
  const expiresAt = new Date(2026, 11, 18, 15, 40, 0).getTime();
  const kept = signInConnectionRow(entry({ state: "signed_in", expiresAt }), { enabled: true, links: {}, now });
  assert.equal(kept.kind === "status" ? kept.text : "", "Signed in. Kept in the macOS Keychain. Access token valid until 15:40.");
  const memory = signInConnectionRow(entry({ state: "signed_in", storage: "memory", expiresAt }), { enabled: true, links: {}, now });
  assert.equal(memory.kind === "status" ? memory.text : "", "Signed in until Mission Control restarts. Kept in memory. Access token valid until 15:40.");
  const bare = signInConnectionRow(entry({ state: "signed_in" }), { enabled: true, links: {}, now });
  assert.equal(bare.kind === "status" ? bare.text : "", "Signed in. Kept in the macOS Keychain.");
  const renewing = signInConnectionRow(entry({ state: "renewing", reason: SIGN_IN_REASONS.refused }), { enabled: true, links: {}, now });
  assert.deepEqual(renewing.kind === "status" ? [renewing.text, renewing.reason, renewing.controls] : null, ["Renewing the sign-in.", SIGN_IN_REASONS.refused, ["sign-in", "sign-out"]]);
  assert.equal(signInConnectionRow(null, { enabled: false, links: {} }).kind, "off");
});

// ---------------------------------------------------------------------------------------------
// The catalog

test("the Sign-ins family and its row id are appended, and the persisted dismissal accepts the row", () => {
  assert.equal(SETUP_FAMILY_IDS.at(-1), "sign-ins");
  assert.deepEqual(SETUP_FAMILY_IDS.slice(0, 10), ["agents", "terminals", "github", "repositories", "jira", "extensions", "pipelines", "runtime", "voice", "factory-droid"]);
  assert.deepEqual(SETUP_DERIVED_ROW_IDS, ["terminal-pair", "indexed-repositories", "shaper-sign-ins"]);
  assert.ok(SetupRowIdSchema.safeParse({ source: "derived", id: "shaper-sign-ins" }).success);
  assert.equal(SETUP_FAMILY_INFO["sign-ins"].label, "Sign-ins");
  assert.equal(SETUP_FAMILY_INFO["sign-ins"].description, "Services your task shaping signs in to. Your organization's shaping file names them.");
  assert.equal(SHAPER_SIGN_INS_INFO.requirement, "recommended");
  assert.deepEqual(SHAPER_SIGN_INS_INFO.remedy, { kind: "link", url: "#/settings/task-shaping", label: "Open Task shaping settings" });
});

test("only Sign-ins opts in to hiding while it has no rows", () => {
  assert.deepEqual(SETUP_FAMILY_IDS.filter((id) => SETUP_FAMILY_INFO[id].hideWhenEmpty), ["sign-ins"]);
  const drawn = visibleSetupFamilyIds([], undefined);
  assert.ok(drawn.includes("repositories"), "Repositories still draws while its read is loading");
  assert.equal(drawn.includes("sign-ins"), false);
  assert.equal(setupFamilyAvailable("sign-ins"), false);
  assert.ok(visibleSetupFamilyIds([{ family: "sign-ins" }], undefined).includes("sign-ins"));
  assert.deepEqual(
    visibleSetupFamilyIds([], CONDUCTOR_INTEGRATION_ENABLED).filter((id) => id !== "sign-ins" && id !== "voice" && id !== "factory-droid"),
    SETUP_FAMILY_IDS.filter((id) => id !== "sign-ins" && id !== "voice" && id !== "factory-droid" && (CONDUCTOR_INTEGRATION_ENABLED || id !== "pipelines")),
  );
});

test("the Sign-ins family follows both task-shaping and shaper-sign-in, and a change to either re-reads Setup", () => {
  const on = (...flags: FeatureFlagId[]) => (flag: FeatureFlagId) => flags.includes(flag);
  assert.equal(setupFamilyFlagOn("sign-ins", on("task-shaping", "shaper-sign-in")), true);
  assert.equal(setupFamilyFlagOn("sign-ins", on("shaper-sign-in")), false);
  assert.equal(setupFamilyFlagOn("sign-ins", on("task-shaping")), false);
  assert.equal(setupFamilyFlagOn("sign-ins"), true, "without a reader every flag counts as on");
  assert.ok(SETUP_FLAG_INPUTS.includes("task-shaping") && SETUP_FLAG_INPUTS.includes("shaper-sign-in"));
  const key = (...flags: FeatureFlagId[]) => setupReadingFlags(on("shaper-sign-in", ...flags));
  assert.notEqual(key("task-shaping"), key(), "task-shaping toggling under shaper-sign-in changes the stamp");
  assert.equal(setupReadingFlags(on("task-shaping")), undefined, "neither the voice nor any other gated family is on");
});

// ---------------------------------------------------------------------------------------------
// The daemon's row

const SHAPING_ON = { enabled: () => true };

function config(shapers: unknown[], overrides: Record<string, boolean> = {}) {
  return ShapingConfigSchema.parse({ shapers, overrides });
}

function discoveredShaper(id: string, target: { url: string; scope: string }, over: { state?: "ok" | "invalid"; enabled?: boolean } = {}) {
  return {
    id, path: `/state/shapers/${id}`, state: over.state ?? "ok", problem: null, sha256: "a".repeat(64),
    shaper: ShaperManifestSchema.parse({ ...shaper(id, target), ...(over.enabled === undefined ? {} : { enabled: over.enabled }) }),
  } as never;
}

test("connections come from switched-on shapers only, registered or found on disk", () => {
  const registered = config([shaper("acme", TARGET), shaper("off", OTHER_TARGET)], { acme: true });
  assert.deepEqual(switchedOnSignInConnections(registered, []), [ID], "a registered shaper is off until switched on");
  assert.deepEqual(switchedOnSignInConnections(config([]), [discoveredShaper("folder", OTHER_TARGET)]), [OTHER_ID], "a folder shaper is on unless its manifest says otherwise");
  assert.deepEqual(switchedOnSignInConnections(config([]), [discoveredShaper("folder", OTHER_TARGET, { enabled: false })]), []);
  assert.deepEqual(switchedOnSignInConnections(config([], { folder: false }), [discoveredShaper("folder", OTHER_TARGET)]), [], "a stored off wins");
  assert.deepEqual(switchedOnSignInConnections(config([]), [discoveredShaper("folder", OTHER_TARGET, { state: "invalid" })]), []);
  assert.deepEqual(switchedOnSignInConnections(config([shaper("acme", TARGET)], { acme: true }), [discoveredShaper("acme", OTHER_TARGET)]), [ID], "a registered shaper wins an id clash");
  const two = config([shaper("acme", TARGET), shaper("twin", TARGET)], { acme: true, twin: true });
  assert.deepEqual(switchedOnSignInConnections(two, []), [ID], "two shapers on one connection list it once");
  const plain = config([{ id: "plain", label: "Plain", stage: "select", transport: { type: "http", url: "https://x.example/api", headers: {} } }], { plain: true });
  assert.deepEqual(switchedOnSignInConnections(plain, []), [], "a shaper with no auth marker has no connection");
});

test("the row appears only with both flags on and a connection to sign in to, and carries its ids", async () => {
  const seam = (over: Partial<Parameters<typeof shaperSignInsRow>[0] & object> = {}) => ({
    ...SHAPING_ON, view: () => [LAPSED], config: () => config([shaper("acme", TARGET)], { acme: true }), folder: async () => [], ...over,
  });
  const row = await shaperSignInsRow(seam());
  assert.equal(row?.rowId.id, "shaper-sign-ins");
  assert.deepEqual(row?.signInConnections, [ID]);
  assert.equal(row?.status.state, "needs-setup");
  assert.equal((await shaperSignInsRow(seam({ view: () => [entry({ state: "signed_in" })] })))?.status.state, "satisfied");
  assert.equal(await shaperSignInsRow(seam({ enabled: () => false })), null, "either flag off");
  assert.equal(await shaperSignInsRow(seam({ config: () => config([shaper("acme", TARGET)]) })), null, "no switched-on shaper");
  assert.equal(await shaperSignInsRow(seam({ folder: async () => { throw new Error("unreadable"); } })), null);
  assert.equal(await shaperSignInsRow(undefined), null);
});

function setupDeps(over: Partial<SetupDeps>): SetupDeps {
  return {
    environment: { homeDir: "/home/operator", readText: async () => ({ ok: false, missing: true, reason: "missing" }), subdirectories: async () => [], isExecutable: async () => true },
    agentBin: (agent) => `/tools/${agent}`,
    installedBackend: async () => null,
    herdrServer: async () => ({ state: "missing" }) as never,
    cmuxControl: async () => ({ state: "missing" }) as never,
    ghBin: () => "/tools/gh",
    resolveBinPath: async () => null,
    runCommand: async () => ({ stdout: "", stderr: "", code: 1 }) as never,
    installedPlugins: async () => ({ ok: true, plugins: [], recordPath: "/p" }),
    skills: () => ({ enabled: false, readable: true, configured: 0, directories: [], problems: [] }),
    conductorProbe: async () => ({ provider: "ai-conductor", found: false, bin: "x", binPath: null, version: null, registryPath: "/r", projects: [], error: null, checkedAt: 1 }),
    terminalTargets: () => [],
    repositoryIndex: async () => ({ repoCount: 1, directories: [] }),
    environmentChecks: async () => [],
    readBannerDismissal: () => ({ firstLaunchAcknowledged: false, acknowledged: [] }),
    writeBannerDismissal: () => {},
    conductorIntegration: () => false,
    flagEnabled: () => true,
    factoryKeyPresent: async () => false,
    ...over,
  };
}

test("the Setup read lists the Sign-ins row last, and a fixture without the seam has none", async () => {
  const withSeam = await setupChecksView(setupDeps({
    shaperSignIns: { ...SHAPING_ON, view: () => [LAPSED], config: () => config([shaper("acme", TARGET)], { acme: true }), folder: async () => [] },
  }));
  const signIns = withSeam.rows.filter((row) => row.family === "sign-ins");
  assert.equal(signIns.length, 1);
  assert.deepEqual(signIns[0]!.signInConnections, [ID]);
  assert.equal(withSeam.rows.at(-1), signIns[0], "it follows every other family's rows");
  assert.ok(!withSeam.banner.attentionRowIds.some((id) => id.source === "derived" && id.id === "shaper-sign-ins"), "a recommended row never raises the required banner");
  assert.equal((await setupChecksView(setupDeps({}))).rows.some((row) => row.family === "sign-ins"), false);
  const off = await setupChecksView(setupDeps({
    flagEnabled: (flag) => flag !== "shaper-sign-in",
    shaperSignIns: { ...SHAPING_ON, view: () => [LAPSED], config: () => config([shaper("acme", TARGET)], { acme: true }), folder: async () => [] },
  }));
  assert.equal(off.rows.some((row) => row.family === "sign-ins"), false, "with a flag off the family is neither probed nor listed");
});

// ---------------------------------------------------------------------------------------------
// The panel and the banner

const HOME = "/home/operator";
const ON = { enableAll: false, overrides: { "task-shaping": true, "shaper-sign-in": true } } as typeof FEATURE_FLAGS_DEFAULTS;

function signInsRow(connections: string[] = [ID], over: Partial<SetupRowView> = {}): SetupRowView {
  return { ...SHAPER_SIGN_INS_INFO, status: { state: "needs-setup", why: SHAPER_SIGN_INS_FALLBACK, evidence: "0 of 1 signed in" }, signInConnections: connections, ...over } as SetupRowView;
}

function signInProps(signIns: ShapingSignInView[], over: Partial<ShaperSignInProps> = {}): ShaperSignInProps {
  return { ...SHAPER_SIGN_IN_OFF, enabled: true, signIns, ...over };
}

function renderSetup(rows: SetupRowView[], signIns: ShapingSignInView[], flags = ON): string {
  const view: SetupChecksSnapshot = {
    snapshotToken: "00000000-0000-4000-8000-000000000000", rows, home: HOME, banner: { visible: false, attentionRowIds: [], attentionCount: 0 },
  };
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flags }, createElement(SetupPanel, {
    state: { loading: false, error: null, refresh: async () => {}, dismissBanner: async () => null, view },
    jumpAnchor: "setup/family-sign-ins", jumpRequestId: 1,
  })));
}

test("Setup draws the Sign-ins family only while a row names a connection, with both flags on", () => {
  const html = renderSetup([signInsRow()], []);
  assert.match(html, /id="setup-family-sign-ins"/);
  assert.match(html, /Services your task shaping signs in to\. Your organization&#x27;s shaping file names them\./);
  assert.doesNotMatch(renderSetup([], []), /setup-family-sign-ins/, "no row, no family");
  const oneFlag = { enableAll: false, overrides: { "task-shaping": true, "shaper-sign-in": false } } as typeof FEATURE_FLAGS_DEFAULTS;
  assert.doesNotMatch(renderSetup([signInsRow()], [], oneFlag), /setup-family-sign-ins/, "an older snapshot's row leaves with the flag");
});

test("a Sign-ins row says what a missing sign-in costs and where to fix it", () => {
  const html = renderSetup([signInsRow()], []);
  assert.match(html, /Tasks still start\. Until you sign in, this shaper is not called, and each session it would have shaped shows Context degraded with the reason\./);
  assert.match(html, /href="#\/settings\/task-shaping"/);
  assert.match(html, /recommended/);
});

function renderLive(signIns: ShapingSignInView[], snapshot: SetupRowView = signInsRow(), labels: Record<string, string> = { acme: "Shared context" }): string {
  const view: SetupChecksSnapshot = {
    snapshotToken: "00000000-0000-4000-8000-000000000000", rows: [snapshot], home: HOME, banner: { visible: false, attentionRowIds: [], attentionCount: 0 },
  };
  const config = { shapers: Object.entries(labels).map(([id, label]) => ({ id, label })) } as never;
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: ON }, createElement(ShaperSignInProvider, { signIns, config } as never, createElement(SetupPanel, {
      state: { loading: false, error: null, refresh: async () => {}, dismissBanner: async () => null, view },
      jumpAnchor: "setup/family-sign-ins", jumpRequestId: 1,
    }))));
}

/** The sub-row's accessible control names, in order. */
function subRowControls(html: string): string[] {
  const start = html.indexOf('class="shaping-sign-in setup-sign-in');
  return [...html.slice(start).matchAll(/<button [^>]*aria-label="([^"]+)"/g)].map((match) => match[1]!);
}

test("Setup's sub-row follows the live list in every state, with Settings' controls", () => {
  const future = Date.now() + 3 * 60 * 60 * 1000;
  const cases: Array<{ name: string; list: ShapingSignInView[]; text: RegExp; controls: string[]; reason?: string }> = [
    { name: "signed out", list: [entry()], text: /Not signed in\./, controls: ["Sign in Shared context"] },
    { name: "after a lapse", list: [LAPSED], text: /Not signed in\./, controls: ["Sign in Shared context"], reason: "The authorization server ended this sign-in" },
    { name: "pending elsewhere", list: [entry({ state: "pending" })], text: /Waiting for the browser\. Started in another window/, controls: ["Sign in Shared context", "Cancel sign-in for Shared context"] },
    { name: "signed in", list: [entry({ state: "signed_in", expiresAt: future })], text: /Signed in\. Kept in the macOS Keychain\. Access token valid until (?:[A-Z][a-z]{2} \d+, (?:<!-- -->)?)?\d\d:\d\d(?:<!-- -->)?\./, controls: ["Sign out Shared context"] },
    { name: "renewing", list: [entry({ state: "renewing", reason: SIGN_IN_REASONS.refused })], text: /Renewing the sign-in\./, controls: ["Sign in Shared context", "Sign out Shared context"], reason: "server refused its sign-in" },
  ];
  for (const { name, list, text, controls, reason } of cases) {
    const html = renderLive(list);
    assert.match(html, text, name);
    assert.deepEqual(subRowControls(html), controls, name);
    if (reason) assert.ok(html.includes(reason), `${name}: ${reason}`);
    assert.match(html, /<strong>Shared context<\/strong><code>tools\.acme\.example<\/code><span>Scope mcp:context<\/span>/, name);
  }
});

test("the row's tick and the family's count follow the live list over a needs-setup snapshot", () => {
  const stale = signInsRow();
  const signedOut = renderLive([entry()], stale);
  assert.match(signedOut, /aria-label="Sign-ins: 0 of 1 ready"/);
  assert.match(signedOut, /aria-label="Needs setup"/);
  const signedIn = renderLive([entry({ state: "signed_in" })], stale);
  assert.match(signedIn, /aria-label="Sign-ins: 1 of 1 ready"/);
  assert.match(signedIn, /aria-label="Ready"/);
  assert.doesNotMatch(signedIn, /Tasks still start\. Until you sign in/, "a satisfied row drops its fallback sentence");
});

test("a connection Setup lists before the daemon's list has it waits, with no control to start from", () => {
  const html = renderLive([]);
  assert.match(html, /Waiting for Mission Control to list this sign-in\./);
  assert.equal(subRowControls(html).length, 0);
});

test("a folder shaper is named by its id, and two shapers on one connection share one sub-row", () => {
  const folder = renderLive([entry({ shapers: ["folder-only"] })], signInsRow(), {});
  assert.match(folder, /<strong>folder-only<\/strong>/);
  const shared = renderLive([entry({ shapers: ["acme", "twin"] })], signInsRow(), { acme: "Shared context", twin: "Twin guidance" });
  assert.match(shared, /<strong>Shared context, Twin guidance<\/strong>/);
  assert.equal(shared.match(/class="shaping-sign-in setup-sign-in/g)?.length, 1);
});

function renderBanner(entries: ShapingSignInView[], over: Partial<ShaperSignInProps> = {}, error?: string): string {
  return renderToStaticMarkup(createElement(ShaperSignInLapseBannerView, {
    entries, labels: { acme: "Shared context", twin: "Twin guidance" }, signIn: signInProps(entries, over), onRemind: () => {}, error,
  }));
}

test("the lapse banner says what ended, why, and that tasks still start, with both buttons", () => {
  const html = renderBanner([LAPSED]);
  assert.match(html, /class="app-banner app-banner-sign-in"/);
  assert.match(html, /<strong>Shared context sign-in ended\.<\/strong>/);
  assert.ok(html.includes(SIGN_IN_REASONS.signInAgain.replaceAll("'", "&#x27;").replaceAll(">", "&gt;")), html);
  assert.match(html, /Tasks still start without its guidance\./);
  assert.match(html, /aria-label="Sign in again Shared context"[^>]*>Sign in again<\/button>/);
  assert.match(html, /aria-label="Remind me tomorrow about Shared context"[^>]*>Remind me tomorrow<\/button>/);
  assert.equal(renderBanner([]), "", "nothing lapsed, nothing drawn");
});

test("several lapsed connections share one banner, one line each", () => {
  const second = entry({ id: OTHER_ID, url: OTHER_TARGET.url, scope: OTHER_TARGET.scope, reason: SIGN_IN_REASONS.signInAgain, shapers: ["twin"] });
  const html = renderBanner([LAPSED, second]);
  assert.equal(html.match(/class="app-banner /g)?.length, 1);
  assert.equal(html.match(/app-banner-sign-in-line/g)?.length, 2);
  assert.match(html, /Shared context sign-in ended\./);
  assert.match(html, /Twin guidance sign-in ended\./);
});

test("a sign-in started from the banner shows the link controls and drops Remind me tomorrow", () => {
  const pending = entry({ state: "pending", reason: SIGN_IN_REASONS.signInAgain });
  const html = renderBanner([pending], { links: { [ID]: "https://tools.acme.example/authorize?state=fake" } });
  assert.match(html, /Waiting for the browser\./);
  assert.match(html, /aria-label="Open the sign-in page for Shared context"/);
  assert.match(html, /aria-label="Copy the sign-in link for Shared context"/);
  assert.match(html, /aria-label="Cancel sign-in for Shared context"/);
  assert.doesNotMatch(html, /Remind me tomorrow/);
  assert.doesNotMatch(html, /authorize\?state=fake/, "the link is never drawn as text");
});

test("a connection is labelled by its shapers, or by its host when none is known, and a refusal shows", () => {
  const html = renderToStaticMarkup(createElement(ShaperSignInLapseBannerView, {
    entries: [entry({ reason: SIGN_IN_REASONS.signInAgain, shapers: ["folder-only"] })], labels: {}, signIn: signInProps([LAPSED]), onRemind: () => {}, error: "Could not save.",
  }));
  assert.match(html, /<strong>folder-only sign-in ended\.<\/strong>/);
  assert.match(html, /role="alert">Could not save\./);
});

test("the Setup snapshot names the connections the banner may use", () => {
  assert.deepEqual(signInConnectionsOf({ rows: [signInsRow([ID, OTHER_ID])] } as never), [ID, OTHER_ID]);
  assert.equal(signInConnectionsOf({ rows: [] } as never), undefined);
  assert.equal(signInConnectionsOf(null), undefined);
});

// ---------------------------------------------------------------------------------------------
// The UI config field and the Setup re-read trigger

test("the reminders field is bounded, defaults empty and refuses a bad write", () => {
  assert.deepEqual(UiConfigSchema.parse({}).shapingSignInReminders, {});
  assert.ok(UiConfigPatchSchema.safeParse({ shapingSignInReminders: { [ID]: 5 } }).success);
  assert.equal(UiConfigPatchSchema.safeParse({ shapingSignInReminders: { [ID]: "soon" } }).success, false);
  assert.equal(UiConfigPatchSchema.safeParse({ shapingSignInReminders: { [ID]: -1 } }).success, false);
  const tooMany = Object.fromEntries(Array.from({ length: SIGN_IN_REMINDERS_MAX + 1 }, (_, i) => [`c${i}`, i]));
  assert.equal(UiConfigPatchSchema.safeParse({ shapingSignInReminders: tooMany }).success, false);
  const atBound = Object.fromEntries(Array.from({ length: SIGN_IN_REMINDERS_MAX }, (_, i) => [`c${i}`, i]));
  assert.ok(UiConfigPatchSchema.safeParse({ shapingSignInReminders: atBound }).success);
});

test("Setup is read again for a shaper switched on or off, and not for an unrelated config change", () => {
  const view = (overrides: Record<string, boolean>, revisions: Record<string, string>, limits = 1) =>
    ({ overrides, revisions, limits }) as never;
  assert.equal(shapingSetupKey(null), null);
  const base = shapingSetupKey(view({}, { acme: "r1" }));
  assert.notEqual(shapingSetupKey(view({ acme: true }, { acme: "r1" })), base, "switched on");
  assert.notEqual(shapingSetupKey(view({}, { acme: "r2" })), base, "replaced");
  assert.equal(shapingSetupKey(view({}, { acme: "r1" }, 2)), base, "a budget change reads nothing");
});
