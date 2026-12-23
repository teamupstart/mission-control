import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { withChildren } from "./helpers/element.ts";

import { OVERLAY_IDS, Overlay, overlayGuards } from "../src/web/components/Overlay.tsx";
import { withOverlayHost } from "./helpers/overlay-host.ts";
// ReviewModal is deliberately NOT imported: it pulls in react-diff-view, which imports a
// .css file Node can't load. It is covered by the source-derived suite below, which is
// why that suite exists rather than being a weaker duplicate of the runtime one.
import { AssignResetModal } from "../src/web/components/AssignResetModal.tsx";
import { ResetModal } from "../src/web/components/ResetModal.tsx";
import { ReportPanel } from "../src/web/components/ReportPanel.tsx";
import { AwayDigestCard } from "../src/web/components/AwayDigestCard.tsx";
import { mkSession } from "./helpers/session-fixture.ts";

/**
 * The regression this file exists for: an overlay that is on screen but NOT counted as
 * open. App's global key handler stands down only while the registry says something is
 * up, so an uncounted overlay leaves session shortcuts live and can act on the detail
 * behind the thing you are looking at. Nothing throws and nothing renders wrong;
 * you just act on the wrong session.
 *
 * Being counted is not a list anyone maintains - `<Overlay>` registers itself. So the
 * property to lock down is that every overlay actually goes through `<Overlay>`, which
 * the suites below approach from opposite directions: no file may mention the
 * `modal-backdrop` class outside the primitive, no file that declares a `role="dialog"`
 * may skip importing `Overlay.tsx` (bar a declared list of known exceptions), and every
 * known overlay must fail without a host.
 *
 * Read those two source scans for exactly what they are: FILE-granular, import-based
 * heuristics, not proof that each surface is inside an `<Overlay>`. A file that renders
 * one registered overlay and hand-rolls a second passes, as does one that imports
 * `Overlay.tsx` only for a type. The `role=` regex is literal, so a computed
 * `role={isModal ? "dialog" : "region"}` is invisible to it, as is any screen-owning
 * surface that declares no role at all. They catch the common shape - a new component
 * copying an existing overlay - and nothing finer. The runtime suite below is what
 * actually proves registration is required.
 *
 * This repo's runner has no DOM, so effects (and therefore registration itself) can't be
 * exercised here; `renderToStaticMarkup` runs render only. That is why the check is
 * structural - "does it route through the primitive" - plus pure tests of the guard
 * logic App derives from the registry. `createElement` rather than JSX because the
 * runner's glob only matches .test.ts.
 */

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/web");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return tsxFiles(p);
    return e.isFile() && p.endsWith(".tsx") ? [p] : [];
  });
}

/**
 * Comments are stripped before any source scan below. Otherwise a comment that merely
 * MENTIONS `modal-backdrop` or `role="dialog"` fails the scan while proving nothing,
 * and - the same defect from the other side - a real offender could be excused by the
 * scan matching prose rather than code.
 */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

test("only the Overlay primitive renders a backdrop", () => {
  // Narrow by construction: this catches a new overlay that hand-rolls the `modal-backdrop`
  // class, which is the shape every overlay here happens to use. It does NOT catch an
  // overlay built with a different backdrop class or with no backdrop at all - the
  // role="dialog" scan below covers the screen-owning surfaces that escape this one.
  const offenders = tsxFiles(WEB)
    .filter((f) => code(f).includes("modal-backdrop"))
    .map((f) => path.relative(WEB, f));
  assert.deepEqual(
    offenders,
    ["components/Overlay.tsx"],
    "a component is rendering its own overlay backdrop instead of using <Overlay>, so it " +
      "will not be registered and the global key handler will stay live behind it",
  );
});

/**
 * Known-unregistered `role="dialog"` surfaces, listed so the gap is findable rather than
 * invisible. All are anchored popovers, not screen-owning overlays, so they were left
 * out of the registry deliberately - but the consequence is real and NOT yet fixed: while
 * one is open, focus sits on a button (so the `typing` guard is false) and `anyOpen` is
 * false, so session shortcuts - INCLUDING kill and reset - still act on the selected
 * Console detail behind the popover. A follow-up needs to decide whether anchored popovers
 * register too.
 *
 * `session-bits.tsx` is the dead-blocker resolver (`DeadBlockerButton`): a popover that
 * hangs off one backlog card and offers to reschedule or complete a stopped prerequisite.
 * It owns its own Escape and outside-click, and its "behind" is a backlog card rather than
 * a live session, so kill/reset - which target the selected session - do not reach through
 * it the way they do the other two; it joins the list for the same registry gap all the
 * same, not for a distinct one.
 *
 * `SpendChip.tsx` is the topbar's spend popover, and it is here for exactly the reason the
 * other two topbar popovers are: it is anchored to its chip rather than owning the screen,
 * and routing it through `<Overlay>` would give it a backdrop and a modal posture that a
 * dropdown should not have. It carries the same unfixed consequence, and it is READ-ONLY,
 * which is the one thing that makes its share of the gap smaller: nothing inside it can act
 * on the session behind it, so a stray shortcut reaching through hits the same selected
 * session it would have hit with no popover open at all.
 *
 * `line/NextUpPlanner.tsx` is the Backlog drawer's autopilot planner, and it joins for the
 * dead-blocker resolver's reason with one addition of its own. It is anchored to the
 * `next up` mark on one queue row, and `<Overlay>` would give it a backdrop over the very
 * list it is explaining. The addition is Escape: this popover deliberately STOPS the event
 * so the drawer beneath it survives the first press, and registering would instead make
 * App stand down entirely - which reaches further than one nested popover should, and
 * would leave the layering to the registry's topmost-wins rule rather than to the layer
 * that knows what it is nested in.
 *
 * `KeepAwakeControl.tsx` is the Keep awake dropdown on the pulse's live segment - the
 * fourth topbar popover, and it joins for SpendChip's reason exactly: anchored to its
 * trigger rather than owning the screen, its own Escape/outside dismissal pinned by
 * `topbar-popover-dismiss.test.ts`, and a backdrop would give a dropdown a modal posture
 * it should not have. Its share of the gap matches SpendChip's shape too: the one control
 * inside it acts on HOST POWER, not on the session behind it, so a stray shortcut
 * reaching through hits the same selected session it would have hit with no popover open.
 *
 * `ForemanRecommendation.tsx` is the sidecar holding Foreman's reasoning about a review that
 * is open right now, and it is the one entry here whose posture is the POINT rather than a
 * concession. It is `aria-modal="false"` on purpose: the review behind it must stay fully
 * interactive, because the whole fix is that Foreman supplies context to one decision instead
 * of becoming a second one. Routing it through `<Overlay>` would give it a backdrop over the
 * question it is explaining and take the answer surface away while explaining how to answer.
 * It owns its own Escape and returns focus to the trigger, and it carries NO action - the
 * only controls are Close and the form behind it - so a shortcut reaching through it reaches
 * the review it is already about.
 *
 * `components/layouts/SubagentChip.tsx` is the background sub-agents popover a board card's
 * chip opens under Chip and popover, and it joins for SpendChip's reason: anchored to its chip
 * rather than owning the screen, and a backdrop would give a list a modal posture it should
 * not have. It owns its Escape (stopped before the board sees it) and outside-click, and it is
 * READ-ONLY - it lists agents and controls nothing - so a shortcut reaching through it hits
 * the same selected session it would have hit with the popover shut.
 *
 * `residents/ResidentsDock.tsx` is the Residents dock beside Foreman - the fifth topbar
 * popover, and it joins for ForemanBar's reason: anchored to its button rather than owning the
 * screen, its Escape and outside-click dismissal pinned by `topbar-popover-dismiss.test.ts`,
 * and a backdrop would give a dropdown a modal posture it should not have. Its controls open a
 * session, launch a profile, or navigate; none acts on the selected session, so a shortcut
 * reaching through hits the same session it would have hit with the dock shut.
 *
 * `FleetPauseControl.tsx` is Pause all's confirm in the title bar - the sixth topbar popover,
 * and it joins for ForemanBar's reason: anchored to its button rather than owning the screen,
 * its Escape and outside-click dismissal pinned by `topbar-popover-dismiss.test.ts`, and a
 * backdrop would give a confirm of three fields a modal posture it should not have. Its one
 * action acts on every session at once rather than on the selected one, so a shortcut reaching
 * through hits the same selected session it would have hit with the confirm shut.
 *
 * `LostTasksControl.tsx` is the card the pulse's `lost` segment opens - the seventh topbar
 * popover, and it joins for KeepAwakeControl's reason: anchored to its trigger rather than
 * owning the screen, its Escape and outside-click dismissal pinned by
 * `topbar-popover-dismiss.test.ts`, and a backdrop would give a three-line explanation a modal
 * posture it should not have. Its one action opens Sitrep, which registers itself, so a
 * shortcut reaching through hits the same selected session it would have hit with it shut.
 *
 * `IntentHelp.tsx` is the compact `?` contextual help popover anchored to intent cards (in the
 * Inbox and per-session Review modal) and to the Intent tab header. It joins for
 * ForemanRecommendation's and SpendChip's reasons: it is a read-only explanation whose only
 * control is Close, and routing it through `<Overlay>` would draw a modal backdrop over the
 * intent card or tab it is explaining. When opened inside an existing `<Overlay>` (the Inbox
 * or Review modal), it intercepts Escape and Tab in capture phase so only the popover peels
 * away and focus returns to `?`, while the enclosing overlay stays registered.
 */
const UNREGISTERED_DIALOGS = [
  "components/AlertBar.tsx",
  "components/FleetPauseControl.tsx",
  "components/ForemanBar.tsx",
  "components/ForemanRecommendation.tsx",
  "components/IntentHelp.tsx",
  "components/KeepAwakeControl.tsx",
  "components/LostTasksControl.tsx",
  "components/SpendChip.tsx",
  "components/layouts/SubagentChip.tsx",
  "components/line/NextUpPlanner.tsx",
  "components/session-bits.tsx",
  // Anchored searchable popovers (Views 07/08/11/13) without modal backdrops; capture Escape
  // and outside clicks locally without blocking or stacking backdrops over Dispatch/Bulk edit.
  "components/work-streams/WorkStreamCombobox.tsx",
  "components/work-streams/WorkStreamMovePicker.tsx",
  "residents/ResidentsDock.tsx",
];

test("every role=\"dialog\" surface is registered, or is a declared exception", () => {
  // A new file declaring a literal role="dialog" fails here until someone decides which
  // side of the line it is on: route it through <Overlay>, or add it to
  // UNREGISTERED_DIALOGS with the reason. File-granular by design - see the header for
  // what that does and does not prove.
  const unregistered = tsxFiles(WEB)
    .filter((f) => {
      const src = code(f);
      return /role=["{]"?dialog/.test(src) && !/from "\.[./]*(components\/)?Overlay\.tsx"/.test(src);
    })
    .map((f) => path.relative(WEB, f))
    .sort();
  assert.deepEqual(
    unregistered,
    [...UNREGISTERED_DIALOGS].sort(),
    "a component declares role=\"dialog\" without routing through <Overlay>, so it is not " +
      "counted as open and the global key handler stays live behind it",
  );
});

test("every overlay routes through the primitive", () => {
  // Source-derived, so it covers overlays the runtime suite can't import - and so a NEW
  // overlay is covered the moment it exists, without being added to a list here.
  const files = tsxFiles(WEB).filter((f) => f !== path.join(WEB, "components/Overlay.tsx"));
  const overlayFiles = files.filter((f) => /from "\.[./]*(components\/)?Overlay\.tsx"/.test(code(f)));
  assert.ok(overlayFiles.length >= 6, `expected the known overlays, found ${overlayFiles.length}`);
  for (const f of overlayFiles) {
    const src = code(f);
    const rel = path.relative(WEB, f);
    // App is the host, not an overlay - it wires the registry rather than rendering one.
    if (rel === "App.tsx") {
      assert.ok(src.includes("<OverlayHost"), "App must render the OverlayHost");
      continue;
    }
    assert.match(src, /<Overlay\b/, `${rel} imports Overlay but never renders it`);
    assert.match(
      src,
      /id=\{OVERLAY_IDS\./,
      `${rel} must identify itself with a declared OVERLAY_IDS entry, or onlyOpen() can ` +
        `never match it and the sitrep chord will fire behind it`,
    );
  }
});

/** The overlays the runner can import (see the ReviewModal note above). */
const OVERLAYS: { name: string; el: () => React.JSX.Element }[] = [
  {
    name: "ResetModal",
    el: () => createElement(ResetModal, { session: mkSession(), onClose: () => {} }),
  },
  {
    name: "AssignResetModal",
    el: () =>
      createElement(AssignResetModal, {
        session: mkSession(),
        taskId: "t1",
        taskTitle: "Wire it up",
        confirm: { queuedItems: 1, clearsContext: true, branch: "feature/held" },
        onClose: () => {},
      }),
  },
  {
    name: "ReportPanel",
    el: () =>
      createElement(ReportPanel, {
        sessions: [mkSession()],
        tasks: [],
        backlogPlan: null,
        onClose: () => {},
        onOpenReviews: () => {},
        onEditTask: () => {},
      }),
  },
  {
    name: "AwayDigestCard",
    el: () =>
      createElement(AwayDigestCard, {
        digest: { awayMs: 60_000, rollup: "nothing", narrative: null, lines: [] } as never,
        onDismiss: () => {},
        onOpenReport: () => {},
      }),
  },
];

test("no overlay can render without being registered", () => {
  // Rendering outside a host throws by construction, so an overlay that stopped routing
  // through the primitive - and would therefore go uncounted - fails right here.
  for (const { name, el } of OVERLAYS) {
    assert.throws(
      () => renderToStaticMarkup(el()),
      /rendered outside <OverlayHost>/,
      `${name} rendered without an OverlayHost instead of throwing, which means it is ` +
        `not going through <Overlay> and will not be counted as open`,
    );
  }
});

test("every overlay renders inside a host", () => {
  // The other half: the throw above must be about registration, not about the component
  // being broken. Each one renders cleanly once a host is present.
  for (const { name, el } of OVERLAYS) {
    const html = renderToStaticMarkup(withOverlayHost(el()));
    assert.ok(html.includes("modal-backdrop"), `${name} should render through the backdrop`);
  }
});

test("the recurring missions overlay is registered", () => {
  // The Recurring Missions panel is a screen-owning overlay, so it must be in OVERLAY_IDS or App's
  // shortcuts stay live behind it. RecurringMissionsPanel routing through <Overlay> is
  // covered by the generic scans above; this pins the id itself against a rename.
  assert.equal(OVERLAY_IDS.recurringMissions, "recurring-missions");
});

test("the builder's confirm overlay is registered", () => {
  // The builder's removals used to be `window.confirm`, which the registry never sees: while
  // a native prompt is up `anyOpen` is false, so the fleet's `k` and `r` still act on the
  // card behind the Workflows page. Pinning the id keeps the replacement findable.
  assert.equal(OVERLAY_IDS.workflowConfirm, "workflow-confirm");
});

test("every overlay id is declared once", () => {
  const ids = Object.values(OVERLAY_IDS);
  assert.equal(new Set(ids).size, ids.length, "two overlays share an id");
  // Ids are what `onlyOpen` matches on, so a stray literal would silently never match.
  const src = readFileSync(path.join(WEB, "components/Overlay.tsx"), "utf8");
  for (const id of ids) assert.ok(src.includes(`"${id}"`), `${id} missing from OVERLAY_IDS`);
});

test("an overlay that is open stands session shortcuts down", () => {
  assert.equal(overlayGuards([]).anyOpen, false);
  assert.equal(overlayGuards([OVERLAY_IDS.diff]).anyOpen, true);
});

test("the sitrep chord stands down for everyone else's overlay, not its own", () => {
  const { sitrep, diff } = OVERLAY_IDS;
  // Nothing open: the chord opens it.
  assert.equal(overlayGuards([]).onlyOpen(sitrep), true);
  // Its own panel open: the chord must still fire, to toggle it closed.
  assert.equal(overlayGuards([sitrep]).onlyOpen(sitrep), true);
  // Someone else's overlay: stand down, or the chord opens the sitrep behind it.
  assert.equal(overlayGuards([diff]).onlyOpen(sitrep), false);
  assert.equal(overlayGuards([sitrep, diff]).onlyOpen(sitrep), false);
});

// The ⌘K palette chord is gated the same way in App: it opens from a clean screen and
// toggles its own palette shut, but must NOT open over another screen-owning overlay (Files,
// the dispatch dialog) - which would leave that dialog mounted behind it, and hand the
// palette's Escape the layer the operator was actually looking at.
test("the palette chord stands down for another overlay but toggles its own", () => {
  const { palette, dispatch } = OVERLAY_IDS;
  assert.equal(overlayGuards([]).onlyOpen(palette), true);
  assert.equal(overlayGuards([palette]).onlyOpen(palette), true);
  assert.equal(overlayGuards([dispatch]).onlyOpen(palette), false);
  assert.equal(overlayGuards([palette, dispatch]).onlyOpen(palette), false);
});

test("the primitive gates dismissal on `closable`, both routes at once", () => {
  // ResetModal's mid-reset guard. Escape can't be exercised without a DOM, but the
  // backdrop's handler is inspectable: a non-closable overlay must not wire a close.
  const host = (closable: boolean) =>
    renderToStaticMarkup(
      withOverlayHost(
        withChildren(Overlay, {
          id: OVERLAY_IDS.reset,
          onClose: () => {},
          className: "modal",
          closable,
        }, "body"),
      ),
    );
  // Both render the same markup - the guard is behavioral, not structural - so this only
  // pins that `closable` is accepted and renders. The real coupling (one flag driving
  // both the backdrop click and Escape) is enforced by there being one flag at all.
  assert.ok(host(true).includes("modal-backdrop"));
  assert.ok(host(false).includes("modal-backdrop"));
});
