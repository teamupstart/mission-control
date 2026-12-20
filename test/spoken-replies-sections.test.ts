import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement, type ContextType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { VOICE_CONFIG_DEFAULTS, voiceStateOff } from "../src/shared/voice.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPEAKER_OVERLAY_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "../src/shared/voice-replies.ts";
import { SpokenReplies } from "../src/web/components/SpokenReplies.tsx";
import { SPOKEN_REPLIES_SECTIONS, spokenRepliesSectionForAnchor, voiceTabForAnchor } from "../src/web/lib/voice-settings-tabs.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

// Settings > Voice > Spoken replies shows one section at a time from its own row of section tabs.
// These checks hold the arrangement to the registry: every control is drawn in exactly the
// section a deep link opens, flags remove whole sections or single rows, and nothing is lost.

const ALL_ON = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_SPOKEN_REPLIES_FLAG]: true, [VOICE_INBOX_REPLIES_FLAG]: true,
  [VOICE_ANSWER_LENGTH_FLAG]: true, [VOICE_SPEAKER_OVERLAY_FLAG]: true } };
const NO_LENGTH_NO_INBOX = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_SPOKEN_REPLIES_FLAG]: true, [VOICE_SPEAKER_OVERLAY_FLAG]: true,
  [VOICE_INBOX_REPLIES_FLAG]: false, [VOICE_ANSWER_LENGTH_FLAG]: false } };
// These previews are on by default, so "off" is always an explicit override.
const ANNOUNCEMENTS_OFF = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_SPOKEN_REPLIES_FLAG]: false } };

/** Render the tab with the section a deep link to `anchor` opens, as VoiceSettingsPanel hands it down. */
function render(flags: ContextType<typeof FeatureFlagsContext> = ALL_ON, anchor: string | null = null, voice = voiceStateOff()): string {
  const section = (anchor && spokenRepliesSectionForAnchor(anchor)) || undefined;
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flags },
    createElement(SpokenReplies, { voice, section,
      state: { config: VOICE_CONFIG_DEFAULTS, update: async () => true } })));
}
const tabs = (html: string) => Array.from(html.matchAll(/role="tab"[^>]*>([^<]+)</g), match => match[1]);
const selected = (html: string) => html.match(/role="tab" aria-selected="true"[^>]*>([^<]+)</)?.[1];
const panel = (html: string) => html.slice(html.indexOf('role="tabpanel"'));

test("each anchor drawn in Spoken replies belongs to exactly one section of the Spoken replies tab", () => {
  const source = readFileSync("src/web/components/SpokenReplies.tsx", "utf8");
  const drawn = Array.from(source.matchAll(/anchor[=:]\s*\{?"(voice\/[a-z-]+)"/g), match => match[1]!)
    .filter(anchor => anchor !== "voice/spoken-replies");
  assert.ok(drawn.length >= 5, `the scan found the section anchors: ${drawn.join(", ")}`);
  for (const anchor of [...drawn, "voice/speech-speed"]) {
    assert.ok(spokenRepliesSectionForAnchor(anchor), `${anchor} is drawn but no section claims it`);
  }
  const claimed = SPOKEN_REPLIES_SECTIONS.flatMap(section => [...section.anchors]);
  assert.equal(new Set(claimed).size, claimed.length, "no anchor is claimed by two sections");
  for (const anchor of claimed) {
    assert.equal(voiceTabForAnchor(anchor), "replies", `${anchor} lives on the Spoken replies tab`);
    const destination = panel(render(ALL_ON, anchor));
    assert.ok(destination.includes(`data-anchor="${anchor}"`), `${anchor} is missing from the section its jump opens`);
  }
  assert.equal(spokenRepliesSectionForAnchor("voice/spoken-replies"), null, "the whole tab names no section");
});

test("the tab opens on Playback and offers only the sections whose previews are on", () => {
  const all = render();
  assert.deepEqual(tabs(all), ["Playback", "Answers", "Announcements", "Inbox replies", "Names &amp; captions"]);
  assert.equal(selected(all), "Playback");
  assert.match(all, /role="tablist" aria-label="Spoken replies sections"/);
  assert.match(panel(all), /^role="tabpanel" id="spoken-replies-panel-playback" aria-labelledby="spoken-replies-tab-playback"/);
  for (const label of ["Speak replies aloud", "Play sample", "Speech speed", "Mute spoken replies during calls", "Hold muted replies for after the call"]) {
    assert.ok(panel(all).includes(label), `Playback shows ${label}`);
  }
  assert.ok(!all.includes("Direct answers"), "other sections are not rendered");
  assert.deepEqual(tabs(render(NO_LENGTH_NO_INBOX)), ["Playback", "Answers", "Announcements", "Names &amp; captions"]);
  const off = render(ANNOUNCEMENTS_OFF);
  assert.deepEqual(tabs(off), ["Playback", "Answers", "Names &amp; captions"], "Spoken inbox announcements off removes its sections");
  assert.ok(off.includes("Mute spoken replies during calls"), "but muting gates every spoken line, so its switch stays offered");
  assert.ok(off.includes("Hold muted replies for after the call") && off.includes("Needs Spoken inbox announcements."),
    "and the hold is shown, with the reason it is off");
});

test("every control is drawn in the section a deep link to it opens", () => {
  const sections: [string, string, string[]][] = [
    ["voice/speech-speed", "Playback", ["Speak replies aloud", "Voice", "Play sample", "Speech speed", "Mute spoken replies during calls", "Hold muted replies for after the call"]],
    ["voice/plan-forms", "Answers", ["Direct answers", "When to answer aloud", "Addressed messages", "Spoken answer length", "Answering by voice", "Plan forms by voice"]],
    ["voice/inbox-announcements", "Announcements", ["Your task", "Work started", "Completion acknowledgment", "New inbox items",
      "Announce inbox questions", "Announce reports", "Private inbox announcements"]],
    ["voice/replies-in-inbox", "Inbox replies", ["When to file", "Which requests", "Keep replies for (days)", "Muted replies"]],
    ["voice/focus-spoken", "Names &amp; captions", ["Your name", "Always say the agent&#x27;s call sign", "Say who you focused", "Speaker overlay", "Live captions"]],
  ];
  for (const [anchor, tab, labels] of sections) {
    const html = render(ALL_ON, anchor);
    assert.equal(selected(html), tab, `${anchor} opens ${tab}`);
    assert.ok(panel(html).includes(`data-anchor="${anchor}"`), `${anchor} is drawn in ${tab}`);
    for (const label of labels) assert.ok(panel(html).includes(label), `${tab} shows ${label}`);
    if (tab === "Playback") continue;
    const at = labels.map(label => panel(html).indexOf(label));
    assert.deepEqual(at, [...at].sort((a, b) => a - b), `${tab} keeps the decided order`);
  }
});

test("a flag-gated row is hidden inside its section, and a jump to a hidden section falls back to Playback", () => {
  const answers = render(NO_LENGTH_NO_INBOX, "voice/plan-forms");
  assert.equal(selected(answers), "Answers");
  assert.ok(!answers.includes("Spoken answer length"), "voice-answer-length off hides the length row");
  assert.ok(answers.includes("When to answer aloud"));
  const inbox = render(NO_LENGTH_NO_INBOX, "voice/replies-in-inbox");
  assert.equal(selected(inbox), "Playback", "an unavailable section is never shown");
  const names = render({ ...FEATURE_FLAGS_DEFAULTS, overrides: { [VOICE_SPOKEN_REPLIES_FLAG]: true, [VOICE_SPEAKER_OVERLAY_FLAG]: false } }, "voice/focus-spoken");
  assert.ok(!names.includes("Speaker overlay"), "voice-speaker-overlay off hides the overlay rows");
  assert.ok(names.includes("Always say the agent&#x27;s call sign"));
});

test("each section describes itself, and its select rows carry a description", () => {
  for (const section of SPOKEN_REPLIES_SECTIONS) assert.match(section.description, /\.$/, `${section.id} has a one-line description`);
  const answers = render(ALL_ON, "voice/plan-forms");
  assert.match(answers, /aria-describedby="spoken-replies-section-desc"/);
  for (const id of ["direct-answer-scope", "direct-answer-intent", "spoken-answer-length"]) {
    assert.match(answers, new RegExp(`<select id="${id}"[^>]*aria-describedby="${id}-desc[ "]`), `${id} is described`);
  }
  const inbox = render(ALL_ON, "voice/replies-in-inbox");
  for (const id of ["reply-filing", "reply-scope"]) {
    assert.match(inbox, new RegExp(`<select id="${id}"[^>]*aria-describedby="${id}-desc[ "]`), `${id} is described`);
  }
});

test("Announcements lists Your task, then New inbox items, then Stop announcement while one plays", () => {
  const voice = voiceStateOff();
  voice.speech.job = { id: "job-1", purpose: "announcement", state: "speaking", cardId: null };
  const html = render(ALL_ON, "voice/inbox-announcements", voice);
  const open = panel(html);
  const order = ["Your task", "Work started", "Completion acknowledgment", "New inbox items", "Announce inbox questions",
    "Announce reports", "Private inbox announcements", "Stop announcement"].map(text => open.indexOf(text));
  assert.ok(order.every(at => at >= 0), `every Announcements row is drawn: ${order.join(", ")}`);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "Announcements keeps the decided order");
  assert.ok(!render(ALL_ON, "voice/inbox-announcements").includes("Stop announcement"), "no Stop announcement while nothing plays");
});

test("Announcements links to the download in Playback only while the voices are missing and playback is on", () => {
  const missing = render(ALL_ON, "voice/inbox-announcements");
  assert.match(panel(missing), /stay silent until they are downloaded[\s\S]*<button type="button" class="settings-link"[^>]*>Download them in Playback<\/button>/);
  const ready = voiceStateOff();
  ready.speech.model = { ...ready.speech.model, status: "ready" };
  assert.ok(!render(ALL_ON, "voice/inbox-announcements", ready).includes("Download them in Playback"), "no link once the voices are ready");
});
