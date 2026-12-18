import assert from "node:assert/strict";
import test from "node:test";
import {
  bindTranscriptLayout,
  bindVoiceStackDialogLayout,
  computeSideBySidePlacement,
  TOAST_STACK_MIN_VISIBLE,
  type TranscriptLayoutView,
} from "../src/web/lib/voice-transcript-layout.ts";

class FakeStyle {
  private readonly props = new Map<string, string>();
  setProperty(name: string, value: string): void {
    this.props.set(name, value);
  }
  removeProperty(name: string): void {
    this.props.delete(name);
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? "";
  }
}

test("bindTranscriptLayout cancels a queued mutation frame on synchronous resize so a replaced effect cannot overwrite styles", () => {
  const frames = new Map<number, FrameRequestCallback>();
  const cancelled: number[] = [];
  let nextFrame = 1;
  let resizeListeners: Array<() => void> = [];
  const mutationCallbacks: Array<() => void> = [];

  const rootStyle = new FakeStyle();
  const backdropStyle = new FakeStyle();
  const elementStyle = new FakeStyle();
  const attrs = new Map<string, string>();
  const host = {
    parentElement: { style: backdropStyle },
  } as unknown as HTMLElement;

  const view: TranscriptLayoutView = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (target) => ({
      paddingTop: "12px",
      paddingBottom: "12px",
      getPropertyValue: (prop: string) => {
        if (target === host && prop === "--vt-dialog-min-height") return "160px";
        if (prop === "--vt-dialog-edge") return "12px";
        return "";
      },
    }) as unknown as CSSStyleDeclaration,
    requestAnimationFrame: (cb) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      cancelled.push(id);
      frames.delete(id);
    },
    addEventListener: (_type, listener) => { resizeListeners.push(listener); },
    removeEventListener: (_type, listener) => { resizeListeners = resizeListeners.filter((l) => l !== listener); },
  };

  class FakeResizeObserver {
    constructor(readonly cb: ResizeObserverCallback) {}
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  class FakeMutationObserver {
    constructor(cb: MutationCallback) {
      mutationCallbacks.push(() => cb([], this as unknown as MutationObserver));
    }
    observe(): void {}
    disconnect(): void {}
  }

  let rectHeight = 80;
  let rectBottom = 788;

  const doc = {
    documentElement: { style: rootStyle },
    body: {},
    querySelector: () => null,
  };
  const element = {
    ownerDocument: doc,
    style: elementStyle,
    setAttribute: (name: string, value: string) => { attrs.set(name, value); },
    removeAttribute: (name: string) => { attrs.delete(name); },
    getBoundingClientRect: () => ({
      left: 320,
      right: 960,
      top: rectBottom - rectHeight,
      bottom: rectBottom,
      height: rectHeight,
      width: 640,
    }),
  } as unknown as HTMLElement;

  const cleanupFirst = bindTranscriptLayout({
    element,
    transcriptHost: host,
    view,
    ResizeObserverCtor: FakeResizeObserver as unknown as typeof ResizeObserver,
    MutationObserverCtor: FakeMutationObserver as unknown as typeof MutationObserver,
  });
  // Inset and clearance are scoped to the active backdrop, never written to documentElement.
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "104px");
  assert.equal(rootStyle.getPropertyValue("--vt-inbox-clearance"), "");

  // 1. A DOM mutation queues an animation frame.
  mutationCallbacks[0]!();
  assert.equal(frames.size, 1);
  const queuedId = [...frames.keys()][0]!;
  const queuedCallback = frames.get(queuedId)!;

  // 2. A synchronous resize fires before the queued frame runs; it must cancel that queued frame.
  rectHeight = 96;
  for (const listener of resizeListeners) listener();
  assert.deepEqual(cancelled, [queuedId]);
  assert.equal(frames.size, 0);
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "120px");

  // 3. Replace the effect (e.g. placement changed) and set new layout styles.
  cleanupFirst();
  rectHeight = 110;
  rectBottom = 752;
  const cleanupSecond = bindTranscriptLayout({
    element,
    transcriptHost: null,
    view,
    ResizeObserverCtor: FakeResizeObserver as unknown as typeof ResizeObserver,
    MutationObserverCtor: FakeMutationObserver as unknown as typeof MutationObserver,
  });
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "");
  assert.equal(elementStyle.getPropertyValue("--vt-inbox-max-height"), "");

  // 4. Even if the old frame callback is invoked later, it must not write stale layout styles.
  queuedCallback(16);
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "");
  assert.equal(elementStyle.getPropertyValue("--vt-inbox-max-height"), "");

  cleanupSecond();
});

test("bindTranscriptLayout uses rendered placement, reserves stack clearance for short transcripts, and handles narrow short viewports", () => {
  let resizeListeners: Array<() => void> = [];
  let dialogEdge = "12px";
  let dialogMinHeight = "160px";
  let innerWidth = 900;
  let innerHeight = 800;

  const rootStyle = new FakeStyle();
  const backdropStyle = new FakeStyle();
  const elementStyle = new FakeStyle();
  const stackStyle = new FakeStyle();
  const attrs = new Map<string, string>();
  const stackAttrs = new Map<string, string>();
  const host = {
    parentElement: { style: backdropStyle },
  } as unknown as HTMLElement;

  const view: TranscriptLayoutView = {
    get innerWidth() {
      return innerWidth;
    },
    get innerHeight() {
      return innerHeight;
    },
    getComputedStyle: (target) => ({
      paddingTop: "12px",
      paddingBottom: "12px",
      getPropertyValue: (prop: string) => {
        if (target === host && prop === "--vt-dialog-min-height") return dialogMinHeight;
        if (prop === "--vt-dialog-edge") return dialogEdge;
        return "";
      },
    }) as unknown as CSSStyleDeclaration,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener: (_type, listener) => { resizeListeners.push(listener); },
    removeEventListener: (_type, listener) => { resizeListeners = resizeListeners.filter((l) => l !== listener); },
  };

  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  class FakeMutationObserver {
    observe(): void {}
    disconnect(): void {}
  }

  let rectHeight = 80;
  let unshiftedWidth = 630;
  let unshiftedLeftOverride: number | null = null;
  let stackPresent = false;
  let extraWideCard = false;
  const makeCard = (naturalWidth: number, rightOffset = 12) => ({
    getBoundingClientRect: () => {
      const compact = parseFloat(stackStyle.getPropertyValue("--voice-stack-card-max") || "0");
      const width = Math.min(compact || naturalWidth, Math.max(0, innerWidth - 24));
      const right = innerWidth - rightOffset;
      return {
        left: right - width,
        right,
        top: innerHeight - 260,
        bottom: innerHeight - 12,
        height: 248,
        width,
      };
    },
  });
  const narrowCard = makeCard(300, 12);
  // Placed with a distinct right edge (680 at width=900) so a right-edge transcript [720..884]
  // overlaps ONLY narrowCard [588..888] while wideCard [532..680] lies strictly outside the
  // transcript's overlap, distinguishing full-stack sizing (`allCards`) from `overlappingCards`.
  const wideCard = makeCard(148, 220);
  const fakeStack = {
    style: stackStyle,
    scrollHeight: 300,
    setAttribute: (name: string, value: string) => { stackAttrs.set(name, value); },
    removeAttribute: (name: string) => { stackAttrs.delete(name); },
    getBoundingClientRect: () => {
      const card = (extraWideCard ? wideCard : narrowCard).getBoundingClientRect();
      return {
        left: card.left,
        right: card.right,
        top: innerHeight - 260,
        bottom: innerHeight,
        height: 260,
        width: card.width,
      };
    },
    querySelectorAll: () => (extraWideCard ? [narrowCard, wideCard] : [narrowCard]),
  };

  const doc = {
    documentElement: { style: rootStyle },
    body: {},
    querySelector: (selector: string) => (stackPresent && selector === ".voice-card-stack" ? fakeStack : null),
  };
  const element = {
    ownerDocument: doc,
    style: elementStyle,
    setAttribute: (name: string, value: string) => { attrs.set(name, value); },
    removeAttribute: (name: string) => { attrs.delete(name); },
    getBoundingClientRect: () => {
      const edge = parseFloat(dialogEdge);
      const lift = parseFloat(elementStyle.getPropertyValue("--vt-lift") || "0");
      const bottom = innerHeight - edge - lift;
      const beside = attrs.get("data-vt-beside-stack") === "true";
      if (beside) {
        const right = innerWidth - parseFloat(elementStyle.getPropertyValue("--vt-beside-right") || "0");
        const width = parseFloat(elementStyle.getPropertyValue("--vt-beside-max-width") || "568");
        return { left: right - width, right, top: bottom - rectHeight, bottom, height: rectHeight, width };
      }
      const width = Math.min(unshiftedWidth, Math.max(0, innerWidth - 32));
      const left = unshiftedLeftOverride ?? (innerWidth - width) / 2;
      return { left, right: left + width, top: bottom - rectHeight, bottom, height: rectHeight, width };
    },
  } as unknown as HTMLElement;

  const cleanup = bindTranscriptLayout({
    element,
    transcriptHost: host,
    view,
    ResizeObserverCtor: FakeResizeObserver as unknown as typeof ResizeObserver,
    MutationObserverCtor: FakeMutationObserver as unknown as typeof MutationObserver,
  });

  // Single CSS edge owner: 80px transcript + 2 * 12px = 104px; changing --vt-dialog-edge to 20px yields 120px.
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "104px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "48px");
  assert.equal(rootStyle.getPropertyValue("--vt-inbox-clearance"), "");
  dialogEdge = "20px";
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "120px");

  // Constrained 900x240 viewport with a SHORT 1-line transcript (52px < 70px) and stacked confirmations:
  // backdrop clearance still reserves 94px for the taller confirmation stack (not 52 + 24 = 76px).
  dialogEdge = "12px";
  innerHeight = 240;
  rectHeight = 52;
  stackPresent = true;
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "8px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "94px");
  assert.equal(attrs.get("data-vt-beside-stack"), "true");
  assert.equal(stackAttrs.get("data-compact"), undefined);
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "94px");

  // Full-stack side-by-side sizing: transcript [720..884] overlaps ONLY narrowCard [588..888],
  // not wideCard [532..680]. Sizing from `allCards` still clears wideCard's left edge (532)
  // rather than only narrowCard's left edge (588).
  extraWideCard = true;
  unshiftedWidth = 164;
  unshiftedLeftOverride = 720;
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), "true");
  assert.equal(elementStyle.getPropertyValue("--vt-beside-right"), "376px"); // 900 - 532 + 8
  assert.equal(elementStyle.getPropertyValue("--vt-beside-max-width"), "512px"); // 532 - 12 - 8
  extraWideCard = false;
  unshiftedLeftOverride = null;
  unshiftedWidth = 630;

  // Narrow, short viewport (420x240): natural 300px card leaves only 88px (< 120px), so cards
  // compact to 209px side-by-side with a 179px transcript while keeping a 94px (70px visible) stack.
  innerWidth = 420;
  rectHeight = 70;
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), "true");
  assert.equal(stackAttrs.get("data-compact"), "true");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-card-max"), "209px");
  assert.equal(elementStyle.getPropertyValue("--vt-beside-max-width"), "179px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "94px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "94px");

  // Ultra-narrow short viewport (280x240): resolves within the same 94px gutter budget via
  // compact side-by-side placement so neither the transcript nor the confirmation stack extends
  // above y=146 into the Inbox dialog.
  innerWidth = 280;
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), "true");
  assert.equal(stackAttrs.get("data-compact"), "true");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-card-max"), "133px");
  assert.equal(elementStyle.getPropertyValue("--vt-beside-max-width"), "115px");
  assert.equal(elementStyle.getPropertyValue("--vt-lift"), "");
  const ultraNarrowStackMax = parseFloat(stackStyle.getPropertyValue("--voice-stack-max"));
  assert.equal(ultraNarrowStackMax, 94);
  assert.ok(ultraNarrowStackMax - 24 >= TOAST_STACK_MIN_VISIBLE);
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "94px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "8px");

  // Returning to 900x240 re-enters full-width side-by-side without compacting cards; then
  // shrinking the rendered unshifted transcript width so it clears the stack horizontally exits
  // side-by-side while STILL capping the confirmation stack to 94px and preserving 94px clearance
  // so the stack cannot extend over the Inbox.
  innerWidth = 900;
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), "true");
  assert.equal(stackAttrs.get("data-compact"), undefined);
  unshiftedWidth = 220; // centered at 900px -> [340..560], clears stack at [588..888]
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), undefined);
  assert.equal(elementStyle.getPropertyValue("--vt-beside-right"), "");
  assert.equal(elementStyle.getPropertyValue("--vt-beside-max-width"), "");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "94px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "94px");

  // Host-owned min height: a dialog declaring 120px keeps a 26px top inset at 240px.
  unshiftedWidth = 630;
  dialogMinHeight = "120px";
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "26px");

  // Expanding back to 460px returns to centered vertical lift above the scrollable toast stack.
  dialogMinHeight = "160px";
  innerHeight = 460;
  for (const listener of resizeListeners) listener();
  assert.equal(attrs.get("data-vt-beside-stack"), undefined);
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "48px");
  assert.equal(elementStyle.getPropertyValue("--vt-lift"), "108px");

  cleanup();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "");
  assert.equal(elementStyle.getPropertyValue("--vt-inbox-max-height"), "");
  assert.equal(attrs.get("data-vt-beside-stack"), undefined);
  assert.equal(stackAttrs.get("data-compact"), undefined);
});

test("bindVoiceStackDialogLayout reserves dialog clearance without a transcript, yields while a transcript is active, and takes over when speech ends", () => {
  let innerHeight = 460;
  let scrollHeight = 320;
  let hasTranscript = true;
  let visibleCardCount = 3;
  let resizeListeners: Array<() => void> = [];
  const hostMutationCallbacks: Array<() => void> = [];
  const stackMutationCallbacks: Array<() => void> = [];
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 1;

  const backdropStyle = new FakeStyle();
  const stackStyle = new FakeStyle();
  const host = {
    parentElement: { style: backdropStyle },
    querySelector: (selector: string) => (selector === ".voice-transcript" && hasTranscript ? {} : null),
  } as unknown as HTMLElement;

  const stack = {
    ownerDocument: {},
    style: stackStyle,
    get scrollHeight() { return scrollHeight; },
    getBoundingClientRect: () => ({
      left: 588,
      right: 888,
      top: innerHeight - Math.min(scrollHeight, 260),
      bottom: innerHeight,
      width: 300,
      height: Math.min(scrollHeight, 260),
    }),
    querySelectorAll: () => Array.from({ length: visibleCardCount }, () => ({
      getBoundingClientRect: () => ({ left: 600, right: 876, top: innerHeight - 100, bottom: innerHeight - 12, width: 276, height: 88 }),
    })),
  } as unknown as HTMLElement;

  const view: TranscriptLayoutView = {
    innerWidth: 900,
    get innerHeight() { return innerHeight; },
    getComputedStyle: (target) => ({
      paddingTop: "12px",
      paddingBottom: "12px",
      getPropertyValue: (prop: string) => (target === host && prop === "--vt-dialog-min-height" ? "160px" : ""),
    }) as unknown as CSSStyleDeclaration,
    requestAnimationFrame: (cb) => {
      const id = nextFrame++;
      frames.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => { frames.delete(id); },
    addEventListener: (_type, listener) => { resizeListeners.push(listener); },
    removeEventListener: (_type, listener) => { resizeListeners = resizeListeners.filter((l) => l !== listener); },
  };

  class FakeResizeObserver {
    observe(): void {}
    disconnect(): void {}
  }
  class FakeMutationObserver {
    private readonly cb: () => void;
    constructor(cb: () => void) { this.cb = cb; }
    observe(target: unknown): void {
      if (target === host) hostMutationCallbacks.push(this.cb);
      else stackMutationCallbacks.push(this.cb);
    }
    disconnect(): void {}
  }

  // While live transcription is active inside the dialog, stack layout yields to transcript layout.
  backdropStyle.setProperty("--vt-inbox-clearance", "180px");
  const cleanup = bindVoiceStackDialogLayout({
    stack,
    transcriptHost: host,
    view,
    ResizeObserverCtor: FakeResizeObserver as unknown as typeof ResizeObserver,
    MutationObserverCtor: FakeMutationObserver as unknown as typeof MutationObserver,
  });
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "180px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "");

  // When transcription ends while 3 confirmations remain pending, bindVoiceStackDialogLayout
  // immediately takes over, capping the stack to the 460px gutter budget (202px) and reserving clearance.
  hasTranscript = false;
  backdropStyle.removeProperty("--vt-inbox-clearance");
  for (const cb of hostMutationCallbacks) cb();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "48px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "202px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "202px");

  // At 250px viewport height with no transcript, reserving the stack minimum (56px scrollport +
  // 24px padding = 80px) leaves 160px for the Inbox dialog and 10px top inset so both fit.
  innerHeight = 250;
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "10px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "80px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "80px");

  // At 240px viewport height with no transcript, top inset hits the 8px floor while the stack
  // keeps its 80px minimum cap (56px scrollport + 24px padding).
  innerHeight = 240;
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "8px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "80px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "80px");

  // A single short confirmation at 460px reserves only its natural height without capping the stack.
  innerHeight = 460;
  scrollHeight = 120;
  visibleCardCount = 1;
  for (const listener of resizeListeners) listener();
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "48px");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "120px");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "");

  // When the last confirmation closes, backdrop clearance and stack overrides are cleared cleanly.
  visibleCardCount = 0;
  for (const cb of stackMutationCallbacks) cb();
  for (const cb of frames.values()) cb(0);
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-top-inset"), "");
  assert.equal(backdropStyle.getPropertyValue("--vt-inbox-clearance"), "");
  assert.equal(stackStyle.getPropertyValue("--voice-stack-max"), "");

  cleanup();
});

test("computeSideBySidePlacement keeps natural card width when 120px fits beside the stack and compacts otherwise", () => {
  // Exact boundary: stackLeft = 140, edge = 12, gap = 8 -> availableBesideNatural = 120 (fits without compacting).
  const naturalBoundary = computeSideBySidePlacement({
    innerWidth: 460,
    edge: 12,
    cards: [{ left: 140, right: 448, width: 308 }],
  });
  assert.equal(naturalBoundary.compactCardMax, null);
  assert.deepEqual(naturalBoundary.beside, { right: 328, maxWidth: 120 });

  // 1px narrower: availableBesideNatural = 119 -> compacts both card stack and transcript within totalHorizontal.
  const compactBoundary = computeSideBySidePlacement({
    innerWidth: 459,
    edge: 12,
    cards: [{ left: 139, right: 447, width: 308 }],
  });
  assert.equal(compactBoundary.compactCardMax, 230);
  assert.deepEqual(compactBoundary.beside, { right: 250, maxWidth: 197 });

  // Ultra-narrow viewport (280px) with mixed-width cards uses the widest card and outermost edges.
  const ultraNarrow = computeSideBySidePlacement({
    innerWidth: 280,
    edge: 12,
    cards: [
      { left: 20, right: 268, width: 248 },
      { left: 40, right: 268, width: 228 },
    ],
  });
  assert.equal(ultraNarrow.compactCardMax, 133);
  assert.deepEqual(ultraNarrow.beside, { right: 153, maxWidth: 115 });
});

test("bindTranscriptLayout caps lifted transcript max-height below top-zone stacks and ignores its own style writes while observing external zoned-stack moves", () => {
  const elementStyle = new FakeStyle();
  const topStackStyle = new FakeStyle();
  const bottomStackStyle = new FakeStyle();
  const mutationCbs: Array<(records: MutationRecord[]) => void> = [];
  let scheduledFrames = 0;

  const topStack = {
    getAttribute: (name: string) => (name === "data-zone" ? "top-center" : null),
    hasAttribute: (name: string) => name === "data-zone",
    style: topStackStyle,
    getBoundingClientRect: () => ({ left: 200, right: 556, top: 56, bottom: 140, width: 356, height: 84 }),
    querySelectorAll: () => [{
      getBoundingClientRect: () => ({ left: 200, right: 556, top: 56, bottom: 140, width: 356, height: 84 }),
    }],
  } as unknown as HTMLElement;

  const bottomStack = {
    getAttribute: (name: string) => (name === "data-zone" ? "bottom-right" : null),
    hasAttribute: (name: string) => name === "data-zone",
    style: bottomStackStyle,
    getBoundingClientRect: () => ({ left: 300, right: 600, top: 230, bottom: 380, width: 300, height: 150 }),
    querySelectorAll: () => [{
      getBoundingClientRect: () => ({ left: 300, right: 600, top: 230, bottom: 380, width: 300, height: 150 }),
    }],
  } as unknown as HTMLElement;

  const doc = {
    body: {},
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === ".voice-card-stack[data-zone]" ? [topStack, bottomStack] : []),
  };

  const element = {
    ownerDocument: doc,
    style: elementStyle,
    getAttribute: () => null,
    setAttribute: () => {},
    removeAttribute: () => {},
    getBoundingClientRect: () => {
      const liftVal = parseFloat(elementStyle.getPropertyValue("--vt-lift")) || 0;
      const bottom = 360 - liftVal;
      return { left: 260, right: 510, top: bottom - 100, bottom, width: 250, height: 100 };
    },
  } as unknown as HTMLElement;

  const view: TranscriptLayoutView = {
    innerWidth: 640,
    innerHeight: 408,
    getComputedStyle: () => ({ getPropertyValue: () => "" }) as unknown as CSSStyleDeclaration,
    requestAnimationFrame: () => ++scheduledFrames,
    cancelAnimationFrame: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  class TestRO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class TestMO {
    constructor(cb: (records: MutationRecord[]) => void) { mutationCbs.push(cb); }
    observe() {}
    disconnect() {}
  }

  const cleanup = bindTranscriptLayout({
    element,
    transcriptHost: null,
    view,
    ResizeObserverCtor: TestRO as unknown as typeof ResizeObserver,
    MutationObserverCtor: TestMO as unknown as typeof MutationObserver,
  });

  // Lifts 138px (360 + 8 - 230 = 138) and bounds --vt-max-height to remaining room below topStack (360 - 138 - 148 = 74px)
  assert.equal(elementStyle.getPropertyValue("--vt-lift"), "138px");
  assert.equal(elementStyle.getPropertyValue("--vt-max-height"), "74px");

  // Own style write on transcript element must not schedule another layout frame
  assert.equal(mutationCbs.length, 1);
  mutationCbs[0]!([{ type: "attributes", attributeName: "style", target: element } as unknown as MutationRecord]);
  assert.equal(scheduledFrames, 0, "transcript's own style mutations must not re-schedule layout");

  // External collision style write on a zoned stack must still schedule a layout pass
  mutationCbs[0]!([{ type: "attributes", attributeName: "style", target: bottomStack } as unknown as MutationRecord]);
  assert.equal(scheduledFrames, 1, "external style mutations on zoned stacks must still schedule layout");

  cleanup();
  assert.equal(elementStyle.getPropertyValue("--vt-max-height"), "");

  // Even without a bottom stack (lift = 0), a top-zone stack overlapping the transcript bounds --vt-max-height
  const noBottomDoc = {
    body: {},
    querySelector: () => null,
    querySelectorAll: (selector: string) => (selector === ".voice-card-stack[data-zone]" ? [{
      getAttribute: (name: string) => (name === "data-zone" ? "top-center" : null),
      hasAttribute: (name: string) => name === "data-zone",
      style: topStackStyle,
      getBoundingClientRect: () => ({ left: 200, right: 556, top: 56, bottom: 280, width: 356, height: 224 }),
      querySelectorAll: () => [{
        getBoundingClientRect: () => ({ left: 200, right: 556, top: 56, bottom: 280, width: 356, height: 224 }),
      }],
    }] : []),
  };
  const noBottomEl = {
    ownerDocument: noBottomDoc,
    style: elementStyle,
    getAttribute: () => null,
    setAttribute: () => {},
    removeAttribute: () => {},
    getBoundingClientRect: () => ({ left: 260, right: 510, top: 260, bottom: 360, width: 250, height: 100 }),
  } as unknown as HTMLElement;
  const cleanupNoBottom = bindTranscriptLayout({
    element: noBottomEl,
    transcriptHost: null,
    view,
    ResizeObserverCtor: TestRO as unknown as typeof ResizeObserver,
    MutationObserverCtor: TestMO as unknown as typeof MutationObserver,
  });
  assert.equal(elementStyle.getPropertyValue("--vt-lift"), "");
  assert.equal(elementStyle.getPropertyValue("--vt-max-height"), "72px");
  cleanupNoBottom();
  assert.equal(elementStyle.getPropertyValue("--vt-max-height"), "");
});
