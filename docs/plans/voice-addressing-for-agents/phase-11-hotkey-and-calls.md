# Phase 11: hotkey, call auto-mute and push-to-talk

Part of `docs/plans/voice-addressing-for-agents/phased-plan.md`. Source plan: `plan.md` beside
this file. Owns V6, V7 and V37. Mock-up: `mockup-voice-settings.html`.

## 1. Outcome

A system-wide hotkey mutes voice from any app. While another app uses the microphone, voice mutes
itself, and holding the hotkey talks through it.

## 2. Entry criteria

Phase 10 is merged.

## 3. Scope and non-goals

In scope: two native addons, the tap and hold rule, the hotkey setting, docs and tests. Not in
scope: Linux equivalents (the follow-on plan).

## 4. Repository findings and inherited contracts

As of `2088bd522`:

- Electron's `globalShortcut` gives a press and no release, and nothing in `src/` uses it.
- The addon precedent is `native/keep-awake` (Objective-C++), built by
  `scripts/build-keep-awake-native.mjs`, published by `publishNativeAddon` and loaded as
  `src/server/keep-awake-native.ts` does. `test/native-addon-publish.test.ts` refuses a builder
  that copies onto the published path.
- Chords are captured in the dashboard by `KeyboardPanel` with `chordFromEvent`
  (`src/web/lib/keybindings.ts:481`).
- Inherited: `hotkey` and `autoMuteDuringCalls` (contract A); `callActive`, `pushToTalk` and
  `hotkeyError` in the shell report and `voiceMode` (contract B); the spike's S5 and S6.

## 5. Implementation steps

1. **Hotkey addon.** `native/voice-hotkey/`: register one chord with the Carbon hot-key API and
   call back on press and on release; unregister; report a failed registration. Built for macOS
   and loaded by the shell.
2. **Tap and hold.** In the shell: a press and release within 350 milliseconds is a tap, which
   toggles mute. A longer hold sets `pushToTalk` in the shell report while held. `voiceMode`
   honours push-to-talk during auto-mute, as Phase 1 defines; elsewhere a hold does nothing.
3. **Registration.** The shell registers the chord from the config and re-registers when it
   changes. On failure it keeps the previous chord registered and reports `hotkeyError` as
   contract B shapes it, with the reason and the chord still in force. When
   the first registration fails, of the default `ctrl+alt+m` for instance, there is no previous
   chord: none is in force, and the row in step 5 says so. A null `hotkey` registers nothing.
4. **Call addon.** `native/mic-activity/`: on macOS 14.2 or later, list the processes with running
   audio input, leave out the listener's own process and the app's, and return whether any
   remain. The shell polls at the spike's interval and reports `callActive`. On an older macOS the
   `call-detection` capability reads unavailable with the reason, and auto-mute does not engage.
5. **Setting.** A Mute hotkey row in Voice settings using the keyboard panel's capture control. It
   saves through the config route. When the shell reports `hotkeyError`, the row shows the
   warning and names the chord still in force. Without the `hotkey` capability the row reads
   "Needs the desktop app". The auto-mute row gains the unavailable reason.
6. **Capabilities.** Report `hotkey` and `call-detection`. Include the native registrar's current
   chord in `registeredHotkey` on each shell report, or `null` when no chord is registered.
   Phase 7 shows the keycap when that chord matches the configured chord, the capability is
   available, and the report is current and free of registration errors.
7. **Docs.** `docs/voice.md` (what auto-mute can and cannot know about a call), `docs/ui.md`.

## 6. Data and compatibility

No storage beyond the config. The addons are built on macOS and skipped elsewhere, as the
keep-awake addon is.

## 7. Tests and verification

- `test/voice-hotkey.test.ts`: the tap and hold rule with a fake clock; a failed registration
  keeps the old chord; a failed first registration leaves none in force; a null `hotkey`
  registers nothing. Exercise the desktop report producer and assert its outgoing
  `registeredHotkey` and `hotkeyError` after a successful registration, a failed replacement,
  and unregistration.
- Additions to `test/voice-state.test.ts`: push-to-talk during a call, a tap during a call,
  auto-mute off.
- `test/native-addon-publish.test.ts` covers the two new builders.
- `e2e/specs/voice-hotkey-setting.spec.ts`: with a fake shell report offering the capability,
  capture a chord and see it saved; a reported `hotkeyError` shows the warning; a reported call
  turns the mode line at the top of Voice settings (Phase 1's) to auto-muted, and a reported
  hold to push-to-talk.
- For the physical check, start the built desktop app with Voice enabled and confirm the daemon
  reports `cmd+ctrl+alt+v` as registered. With Zoom focused in a real call, verify the mode
  reads **Muted for a call**, including while Zoom is muted. Tap Control+Command+Option+V
  twice to observe **Muted** and then **Muted for a call**. Hold for two seconds to observe
  **Push to talk**, release to return to **Muted for a call**, and leave to return to
  **Listening**. Retain the daemon mode transitions with the operator's account of the run.
  The earlier Control+Option+M trial observed input start and stop with no key edges. S5
  supplies the fallback chord's physical press/release evidence.

## 8. Merge and exit criteria

The hotkey mutes from another app. A call auto-mutes and a hold talks through it. A chord the
system refuses leaves the old one working.

## 9. Downstream handoff

Phase 7's keycap prints the configured chord. The follow-on Linux plan supplies other
implementations behind the same shell-report fields.

## 10. Cross-phase audit record

- If S5 is no-go, the operator is asked whether to ship tap-only on `globalShortcut`; this file's
  steps 1 and 2 change and V7's push-to-talk is deferred.
- If S6 is no-go, `call-detection` reads unavailable on each macOS version and V7's auto-mute is
  deferred.

## 11. Call diagnostics and their privacy limits

Added after the Dec 16 2026 report of holds with no call and speech with no record. It changes no
detection, auto-mute or hold behavior: it only makes them explainable from `daemon.log`. The lines and
their fields are in [Reading a call from the log](../../voice.md#reading-a-call-from-the-log).

- **Call and hold transitions.** The shell and the daemon each log a call detected and a call cleared. The
  daemon also logs each time lines start or stop being held, with the condition that changed (the call, the
  setting, the preview or Voice itself), the unread count and the microphone holders. The reason a call
  ended is `shell-reported`, or `shell-report-lapsed` when the shell's reports stopped for 15 seconds.
- **Mic-check failure and recovery.** A failing CoreAudio query keeps the last reading, so the shell logs
  once when the query starts failing (with the reading it keeps) and once when it recovers. The daemon marks
  names taken from a failing scan `last-known:` and says `detection=failing` on the call line.
- **Who held the microphone.** A native `sample()` returns the reading and the holders from one scan. A holder
  whose two name lookups fail is left out rather than given a stand-in name. A holder-only change travels in
  its own `POST /voice/shell-holders` message, never as a shell report, so it renews nothing a report renews.
- **Speech lifecycle.** Every spoken line, including routing questions, Settings samples and focus lines that
  take no table row, logs `opened`, `handed`, `started` and `playback` under one random `job` id. The
  playback line carries the outcome (`finished`, `stopped`, `failed`, `timed-out` or `dropped`), a stop
  cause from a closed list, and whether the line was handed over and heard. A long answer logs a `handed`
  and a `started` line for each part under the one `job` id, and its playback line describes the part named
  by `part=`, so a part stopped before it started is told from one stopped after.
- **Ordering.** A holder reading carries the shell's sample time. A call reads the samples inside it, from
  the report that started it to the report that ended it, so a message that arrives late or early still
  lands on the right call. A call that lapses with no end report is bounded by its last report.
  A report that omits the holder list reads as nobody, so the current holder is `unknown` while the end lines
  keep the last identified one. Names are distinct, in the native scan (two processes of one app are one
  holder and take one slot) and in the shell and daemon sanitizer, so a change is a change of the set. Past
  eight holders the native scan keeps the eight that sort first, so a reordered process list is no change. A start
  recovered from an end receipt is logged with `recovered=yes`, the receipt's start time and `callAtReceipt=`,
  because the receipt can arrive after the call cleared.
  A call-start or hold line written while a call goes on marks a holder newer than the latest report as
  `unattached:` and writes beside it, as `confirmed=`, what that report itself read (`last-known:` after a
  failing query, `unknown` when it named nobody), because it cannot yet be told from the next call's. The
  daemon keeps the newest 32 readings plus the newest identified one it dropped, so a long call keeps its last
  identified holder for its end lines.
- **Privacy limit.** Only a bundle identifier or process name is logged, at most eight a reading, each cut
  to letters, digits, `_`, `.`, `-` and space. Never audio, a window title, a spoken word, a call sign or a
  transcript. The log is private to the account (mode 0600), and names are logged only when they change.
- **What it cannot show.** A `handed` or `started` line records what the daemon offered and the listener
  reported, not which words were audible. The mic API cannot tell a call from dictation or a recorder, so
  the log names the app but does not narrow detection. Narrowing or configuring auto-mute was offered and
  not chosen.

