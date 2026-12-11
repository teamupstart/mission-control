import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { authorSubject, inboxSubjectText, LiveSessionsContext, sessionSubject, type NamedLiveSession } from "../src/web/lib/inbox-subject.ts";
import { followOnEntries, type InboxSplitEntry } from "../src/web/lib/inbox-split.ts";
import { InboxHead, InboxSubjectName } from "../src/web/components/InboxHead.tsx";
import { ReportCard } from "../src/web/components/ReportCard.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { ResidentNamesContext } from "../src/web/lib/agent-names.ts";
import type { ReportAuthor } from "../src/shared/reports.ts";
import { mkReport, reportCardProps } from "./helpers/report-fixture.ts";
import { mkSession, mkTaskSummary } from "./helpers/session-fixture.ts";

const LONG = "Refactor the dispatcher retry budget so held tasks stop starving the queue under heavy load";
const marlin: NamedLiveSession = { id: "s1", name: "inbox-names", task: mkTaskSummary({ id: "t1", title: "Show the session name", callSign: "Marlin" }) };
const stored: ReportAuthor = {
  key: "session:s1",
  name: "Marlin",
  labels: { spoken: "Marlin", fallback: "Show the session name" },
  residentProfileId: null,
};
const steveRun = {
  taskId: "t-steve",
  profileId: "p-steve",
  settings: { identity: { name: "Nightly triage", referenceName: "Steve" }, board: { colorId: "amber" as const } },
};

test("a session's subject is its title, with its call sign beside it only while voice is on", () => {
  assert.deepEqual(sessionSubject(marlin, [], true), { name: "Show the session name", colorId: null, callSign: "Marlin" });
  assert.deepEqual(sessionSubject(marlin, [], false), { name: "Show the session name", colorId: null });
  // Nothing names it: the rule's last rank, marked untitled so the call sign can stand in.
  const untitled = sessionSubject({ name: "", task: mkTaskSummary({ id: "t2", title: "", callSign: "Osprey" }) }, [], true);
  assert.deepEqual(untitled, { name: "a session", colorId: null, callSign: "Osprey", untitled: true });
});

test("a Reply or Report names its session's current title while it is live, and its stored one after", () => {
  const item = { sessionId: "s1", author: stored };
  const renamed = { ...marlin, task: mkTaskSummary({ id: "t1", title: "Renamed task", callSign: "Marlin" }) };
  assert.deepEqual(authorSubject(item, [renamed], [], true), { name: "Renamed task", colorId: null, callSign: "Marlin" });
  // Gone: the names stored at post time, the call sign only while voice is on.
  assert.deepEqual(authorSubject(item, [], [], true), { name: "Show the session name", colorId: null, callSign: "Marlin" });
  assert.deepEqual(authorSubject(item, [], [], false), { name: "Show the session name", colorId: null });
  // A row stored with no title.
  const bare = { sessionId: "gone", author: { key: "session:gone", name: "a session", residentProfileId: null } };
  assert.deepEqual(authorSubject(bare, [], [], true), { name: "a session", colorId: null, untitled: true });
  // A Reply that stored no name keeps "Agent" in its place, which names nobody either.
  const legacy = { sessionId: "gone", author: { key: "session:gone", name: "Wren", labels: { spoken: "Wren", fallback: "Agent" }, residentProfileId: null } };
  assert.deepEqual(authorSubject(legacy, [], [], true), { name: "a session", colorId: null, callSign: "Wren", untitled: true });
  assert.deepEqual(authorSubject(legacy, [], [], false), { name: "a session", colorId: null, untitled: true });
});

test("a gone session is named by the same rule as a live one, so the two never drift apart", () => {
  // A resident whose reference name reads the same as its profile name keeps its pill, as
  // `agentNamePair` keeps a spoken name that matches the title on a live session.
  const sameRun = { ...steveRun, profileId: "p-same", taskId: "t-same", settings: { ...steveRun.settings, identity: { name: "Steve", referenceName: "Steve" } } };
  const same = { sessionId: "gone", author: { key: "resident:p-same", name: "Steve", labels: { spoken: "Steve", fallback: "Steve" }, referenceNameActive: true, residentProfileId: "p-same" } };
  const goneSubject = authorSubject(same, [], [sameRun], true);
  const liveSubject = authorSubject(same, [{ id: "run", name: "x", task: mkTaskSummary({ id: "t-same", title: "Steve's run", kind: "resident" }) }], [sameRun], true);
  assert.deepEqual(goneSubject, { name: "Steve", colorId: "amber", callSign: "Steve" });
  assert.deepEqual(goneSubject, liveSubject);
  // With no run of the profile known, the stored profile name still names it, without a colour.
  assert.deepEqual(authorSubject(same, [], [], true), { name: "Steve", colorId: null, callSign: "Steve" });
});

test("a resident's Reply names the run of that resident that is up now, in its board colour", () => {
  const item = { sessionId: "old-run", author: { key: "resident:p-steve", name: "Steve", labels: { spoken: "Steve", fallback: "Nightly triage" }, referenceNameActive: true as const, residentProfileId: "p-steve" } };
  const current: NamedLiveSession = { id: "new-run", name: "triage", task: mkTaskSummary({ id: "t-steve", title: "Nightly triage run", kind: "resident" }) };
  const live = authorSubject(item, [current], [steveRun], true);
  assert.equal(live.name, "Nightly triage");
  assert.equal(live.callSign, "Steve");
  assert.equal(live.colorId, "amber");
  // Not running: the stored names, still in the profile's colour while its run summary is known.
  assert.deepEqual(authorSubject(item, [], [steveRun], true), { name: "Nightly triage", colorId: "amber", callSign: "Steve" });
});

test("the subject is read as both names, or the call sign alone for an untitled session", () => {
  assert.equal(inboxSubjectText({ name: "Show the session name", colorId: null, callSign: "Marlin" }), "Show the session name, call sign Marlin");
  assert.equal(inboxSubjectText({ name: "Show the session name", colorId: null }), "Show the session name");
  assert.equal(inboxSubjectText({ name: "a session", colorId: null, callSign: "Osprey", untitled: true }), "call sign Osprey");
});

test("a list row leads with the call sign chip, then the session name with its full text on hover", () => {
  const row = renderToStaticMarkup(createElement(InboxSubjectName, { subject: { name: LONG, colorId: null, callSign: "Granite" } }));
  assert.match(row, /^<span class="inbox-subject"><span class="cs-mark cs-chip">[\s\S]*?<span class="sr-only">Call sign <\/span>&quot;Granite&quot;<\/span><strong class="inbox-subject-name" aria-describedby="[^"]+">Refactor[^<]+<\/strong><span id="[^"]+" class="tt-desc">Refactor the dispatcher retry budget so held tasks stop starving the queue under heavy load<\/span><\/span>$/);
  // An untitled session with a call sign is the chip alone.
  const untitled = renderToStaticMarkup(createElement(InboxSubjectName, { subject: { name: "a session", colorId: null, callSign: "Osprey", untitled: true } }));
  assert.match(untitled, /&quot;Osprey&quot;<\/span><\/span>$/);
  assert.doesNotMatch(untitled, /a session/);
  // A row about no session leads with its kind's glyph.
  const halt = renderToStaticMarkup(createElement(InboxSubjectName, { subject: { name: "inbox-session-name", colorId: null, glyph: "⇶" } }));
  assert.match(halt, /<span class="inbox-subject-glyph" aria-hidden="true">⇶<\/span><strong class="inbox-subject-name" aria-describedby="[^"]+">inbox-session-name<\/strong>/);
});

test("the pane head puts the session name on its own line with its actions, and call sign, time and kind below", () => {
  const html = renderToStaticMarkup(createElement(InboxHead, {
    subject: { name: LONG, colorId: null, callSign: "Granite" },
    facts: ["20m ago", "Stuck", null, ""],
    actions: createElement("button", { type: "button" }, "Open session"),
  }));
  assert.match(html, /<div class="inbox-head-line"><strong class="inbox-head-name">Refactor[^<]+<\/strong><span class="inbox-head-actions"><button type="button">Open session<\/button><\/span><\/div>/);
  assert.match(html, /<div class="inbox-head-facts"><span class="cs-mark cs-inline">[\s\S]*?&quot;Granite&quot;<\/span><span class="inbox-head-fact">20m ago<\/span><span class="inbox-head-fact">Stuck<\/span><\/div>/);
  // Untitled with a call sign: the call sign names it on the first line, and is not repeated below.
  const untitled = renderToStaticMarkup(createElement(InboxHead, { subject: { name: "a session", colorId: null, callSign: "Osprey", untitled: true }, facts: ["Report"] }));
  assert.match(untitled, /<strong class="inbox-head-name inbox-head-callsign">Osprey<\/strong>/);
  assert.doesNotMatch(untitled, /cs-inline|a session/);
});

test("a session with no name and no call sign reads \"a session\", muted and italic, in the row and the pane head", () => {
  // The operator's choice for the last case: nothing names the session and voice draws no call sign.
  const bare = { name: "a session", colorId: null, untitled: true } as const;
  const row = renderToStaticMarkup(createElement(InboxSubjectName, { subject: bare }));
  assert.match(row, /^<span class="inbox-subject"><strong class="inbox-subject-name is-untitled" aria-describedby="[^"]+">a session<\/strong><span id="[^"]+" class="tt-desc">a session<\/span><\/span>$/);
  const head = renderToStaticMarkup(createElement(InboxHead, { subject: bare, facts: ["just now", "Reply"] }));
  assert.match(head, /<div class="inbox-head-line"><strong class="inbox-head-name is-untitled">a session<\/strong><\/div>/);
  assert.match(head, /<div class="inbox-head-facts"><span class="inbox-head-fact">just now<\/span><span class="inbox-head-fact">Reply<\/span><\/div>/);
  assert.doesNotMatch(head, /cs-mark|inbox-head-callsign/);
  // The class that draws it muted and italic is styled.
  const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.is-untitled\s*\{[^}]*font-style:\s*italic/);
});

function withNames(node: ReactElement, voice: boolean, sessions: readonly NamedLiveSession[] = []): ReactElement {
  return createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { voice } } },
    createElement(ResidentNamesContext.Provider, { value: [] },
      createElement(LiveSessionsContext.Provider, { value: sessions }, node)));
}

test("a Report card is headed by its session's name with the call sign beside it, and is named by both", () => {
  const report = mkReport({ id: "r-1", title: "Flaky e2e traced", author: stored });
  const html = renderToStaticMarkup(withNames(createElement(ReportCard, { report, open: true, ...reportCardProps() }), true));
  assert.match(html, /aria-label="Report: Flaky e2e traced, from Show the session name, call sign Marlin"/);
  assert.match(html, /<strong class="inbox-head-name">Show the session name<\/strong>/);
  assert.match(html, /<span class="cs-mark cs-inline">[\s\S]*?&quot;Marlin&quot;<\/span><span class="inbox-head-fact">[^<]*<\/span><span class="inbox-head-fact">Report<\/span>/);
  // The composer: Mark read is the primary button while the box is empty.
  assert.match(html, /<div class="agent-report-answer inbox-composer">/);
  assert.match(html, /class="btn btn-primary"[^>]*>Mark read/);
  // Voice off: the session name alone.
  const off = renderToStaticMarkup(withNames(createElement(ReportCard, { report, open: true, ...reportCardProps() }), false));
  assert.match(off, /aria-label="Report: Flaky e2e traced, from Show the session name"/);
  assert.doesNotMatch(off, /cs-mark/);
});

test("a row from the same session as the row above it, in the same group, is a follow-on", () => {
  const session = mkSession({ id: "s1" });
  const other = mkSession({ id: "s2" });
  const entry = (key: string, on: typeof session, heading: string): InboxSplitEntry & { heading: string } => ({
    type: "snoozed", key, group: "snoozed", title: key, at: null, heading,
    snoozed: { review: { id: key } as never, session: on },
  });
  const entries = [entry("a", session, "Q"), entry("b", session, "Q"), entry("c", other, "Q"), entry("d", other, "R")];
  const heading = (e: InboxSplitEntry) => (e as InboxSplitEntry & { heading: string }).heading;
  assert.deepEqual([...followOnEntries(entries, heading)], ["b"]);
});
