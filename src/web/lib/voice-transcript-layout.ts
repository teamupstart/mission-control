export const TRANSCRIPT_TOAST_GAP = 8;
/** Lowest transcript height kept on screen when a tall toast stack leaves little room above it. */
export const TRANSCRIPT_MIN_HEIGHT = 56;
/** Lowest transcript height reserved inside a hosting dialog's bottom gutter so the phase heading and one full line of text stay unclipped. */
export const DIALOG_TRANSCRIPT_MIN_HEIGHT = 70;
/** Minimum visible scrollport height preserved for stacked voice confirmation cards so Cancel and Send now stay reachable. */
export const TOAST_STACK_MIN_VISIBLE = 56;
/** Minimum horizontal width for an uncompacted side-by-side transcript before compacting confirmation cards. */
const TRANSCRIPT_MIN_BESIDE_WIDTH = 120;
const DIALOG_DEFAULT_TOP_INSET = 48;
const DIALOG_MIN_TOP_INSET = 8;

export interface SideBySidePlacement {
  beside: { right: number; maxWidth: number };
  compactCardMax: number | null;
}

/**
 * Pure placement calculation when a short dialog cannot stack the live transcript above voice
 * confirmations without crushing the confirmation scrollport. Places the transcript beside the
 * natural confirmation stack when width permits, or compacts both within the shared horizontal span.
 */
export function computeSideBySidePlacement({
  innerWidth,
  edge,
  cards,
}: {
  innerWidth: number;
  edge: number;
  cards: readonly Pick<DOMRect, "left" | "right" | "width">[];
}): SideBySidePlacement {
  const stackLeft = Math.min(...cards.map((card) => card.left));
  const stackRight = Math.max(...cards.map((card) => card.right));
  const stackRightEdge = Math.max(0, innerWidth - stackRight);
  const naturalCardWidth = Math.max(...cards.map((card) => card.width));
  const availableBesideNatural = Math.floor(stackLeft - edge - TRANSCRIPT_TOAST_GAP);
  if (availableBesideNatural >= TRANSCRIPT_MIN_BESIDE_WIDTH) {
    return {
      beside: {
        right: Math.ceil(innerWidth - stackLeft + TRANSCRIPT_TOAST_GAP),
        maxWidth: availableBesideNatural,
      },
      compactCardMax: null,
    };
  }
  const totalHorizontal = Math.max(0, innerWidth - edge - stackRightEdge - TRANSCRIPT_TOAST_GAP);
  const compactCardWidth = Math.max(
    1,
    Math.min(Math.floor(naturalCardWidth), Math.floor(totalHorizontal * 0.54)),
  );
  const compactTranscriptMax = Math.max(1, Math.floor(totalHorizontal - compactCardWidth));
  return {
    beside: {
      right: Math.ceil(stackRightEdge + compactCardWidth + TRANSCRIPT_TOAST_GAP),
      maxWidth: compactTranscriptMax,
    },
    compactCardMax: compactCardWidth,
  };
}

function computeDialogGutter(
  view: TranscriptLayoutView,
  transcriptHost: HTMLElement | null,
  minGutter: number,
) {
  const hostedInDialog = transcriptHost !== null;
  const dialogMinHeight = transcriptHost
    ? Math.max(0, parseFloat(view.getComputedStyle(transcriptHost).getPropertyValue("--vt-dialog-min-height")) || 0)
    : 0;
  const nextTopInset = hostedInDialog
    ? Math.max(
      DIALOG_MIN_TOP_INSET,
      Math.min(DIALOG_DEFAULT_TOP_INSET, view.innerHeight - dialogMinHeight - minGutter),
    )
    : DIALOG_DEFAULT_TOP_INSET;
  const maxGutterForDialog = Math.max(minGutter, view.innerHeight - nextTopInset - dialogMinHeight);
  const gutterBudget = Math.max(
    minGutter,
    Math.min(Math.floor(view.innerHeight * 0.44), maxGutterForDialog),
  );
  return {
    nextTopInset,
    gutterBudget,
    gutterTop: view.innerHeight - gutterBudget,
  };
}

function visibleVoiceCards(stack: HTMLElement): DOMRect[] {
  return [...stack.querySelectorAll(".voice-card:not([hidden])")].map((card) => card.getBoundingClientRect());
}

export interface VoiceStackDialogLayoutOptions {
  stack: HTMLElement;
  transcriptHost: HTMLElement;
  view?: TranscriptLayoutView;
  ResizeObserverCtor?: typeof ResizeObserver;
  MutationObserverCtor?: typeof MutationObserver;
}

export interface TranscriptLayoutView {
  innerWidth: number;
  innerHeight: number;
  getComputedStyle(element: Element): CSSStyleDeclaration;
  requestAnimationFrame(cb: FrameRequestCallback): number;
  cancelAnimationFrame(handle: number): void;
  addEventListener(type: "resize", listener: () => void): void;
  removeEventListener(type: "resize", listener: () => void): void;
}

export interface TranscriptLayoutOptions {
  element: HTMLElement;
  transcriptHost: HTMLElement | null;
  view?: TranscriptLayoutView;
  ResizeObserverCtor?: typeof ResizeObserver;
  MutationObserverCtor?: typeof MutationObserver;
}

/**
 * Keep the live transcript clear of stacked voice toast cards and, when hosted inside a
 * participating dialog (`Overlay` with `showVoiceTranscript`), share one bottom-gutter budget
 * across toast lift, confirmation stack height, transcript height, and dialog bottom clearance.
 *
 * Each participating dialog owns its minimum usable height via `--vt-dialog-min-height` on the
 * host element, and the transcript owns its gutter edge margin via `--vt-dialog-edge`. Resulting
 * top inset and bottom clearance are scoped to the active dialog's backdrop so document-level
 * state stays untouched. All hosted overlay placement (vertical or side-by-side, including
 * compact ultra-narrow windows) resolves within that single gutter budget so neither the
 * transcript nor the confirmation stack can extend into the hosting dialog.
 */
export function bindTranscriptLayout({
  element,
  transcriptHost,
  view: injectedView,
  ResizeObserverCtor = ResizeObserver,
  MutationObserverCtor = MutationObserver,
}: TranscriptLayoutOptions): () => void {
  const doc = element.ownerDocument;
  const view = injectedView ?? doc.defaultView!;
  const hostedInDialog = transcriptHost !== null;
  const backdrop = transcriptHost?.parentElement ?? null;
  let disposed = false;
  let lift = 0;
  let zonedMaxHeight: number | null = null;
  let besideStack = false;
  let besideRight: number | null = null;
  let besideMaxWidth: number | null = null;
  let compactStack = false;
  let compactCardMax: number | null = null;
  let stackMax: number | null = null;
  let dialogTopInset: number | null = null;
  let dialogClearance: number | null = null;
  let dialogMaxHeight: number | null = null;
  let stack: HTMLElement | null = null;
  let observedZonedStacks = new Set<HTMLElement>();
  let scheduled = 0;

  const clearStackOverrides = () => {
    if (!stack) return;
    stack.style.removeProperty("--voice-stack-max");
    stack.style.removeProperty("--voice-stack-card-max");
    stack.removeAttribute("data-compact");
    compactStack = false;
    compactCardMax = null;
    stackMax = null;
  };
  const clearObservedZonedStacks = () => {
    for (const el of observedZonedStacks) observer.unobserve(el);
    observedZonedStacks.clear();
  };
  const clearBeside = () => {
    if (!besideStack) return;
    besideStack = false;
    besideRight = null;
    besideMaxWidth = null;
    element.removeAttribute("data-vt-beside-stack");
    element.style.removeProperty("--vt-beside-right");
    element.style.removeProperty("--vt-beside-max-width");
  };
  const cancelScheduled = () => {
    if (!scheduled) return;
    view.cancelAnimationFrame(scheduled);
    scheduled = 0;
  };

  const place = () => {
    if (disposed) return;
    // Cancel any queued frame before measuring synchronously so cleanup can never lose
    // track of an outstanding callback if the effect is replaced before the next paint.
    cancelScheduled();

    // Multi-zone independent placement mode: observe all `[data-zone]` stacks (ignoring
    // `[data-compact-lane="true"]` so consolidated lanes layer above the passive transcript).
    const zonedStacks = typeof doc.querySelectorAll === "function"
      ? [...doc.querySelectorAll<HTMLElement>(".voice-card-stack[data-zone]")]
      : [];
    if (zonedStacks.length > 0 && !hostedInDialog) {
      if (stack) {
        observer.unobserve(stack);
        clearStackOverrides();
        stack = null;
      }
      clearBeside();
      const nextObserved = new Set(zonedStacks);
      for (const prev of observedZonedStacks) {
        if (!nextObserved.has(prev)) observer.unobserve(prev);
      }
      for (const nextEl of nextObserved) {
        if (!observedZonedStacks.has(nextEl)) observer.observe(nextEl);
      }
      observedZonedStacks = nextObserved;

      const own = element.getBoundingClientRect();
      const bottom = own.bottom + lift;
      const minTranscriptHeight = TRANSCRIPT_MIN_HEIGHT;
      let topBandBottom = 0;
      for (const topStack of zonedStacks) {
        const zone = topStack.getAttribute("data-zone") ?? "";
        if (!zone.startsWith("top-")) continue;
        const cards = visibleVoiceCards(topStack);
        if (!cards.length) continue;
        const rect = topStack.getBoundingClientRect();
        if (rect.right > own.left && rect.left < own.right) {
          topBandBottom = Math.max(topBandBottom, rect.bottom);
        }
      }
      const ceilingTop = Math.max(2 * TRANSCRIPT_TOAST_GAP, topBandBottom > 0 ? topBandBottom + TRANSCRIPT_TOAST_GAP : 0);

      let minBottomStackTop = Infinity;
      for (const bottomStack of zonedStacks) {
        const zone = bottomStack.getAttribute("data-zone") ?? "";
        if (!zone.startsWith("bottom-")) continue;
        const cards = visibleVoiceCards(bottomStack);
        const overlapping = cards.filter((box) => box.right > own.left && box.left < own.right);
        if (!overlapping.length) continue;
        const stackRect = bottomStack.getBoundingClientRect();
        const stackTop = Math.min(stackRect.top, ...overlapping.map((c) => c.top));
        minBottomStackTop = Math.min(minBottomStackTop, stackTop);
      }

      let wanted = 0;
      let nextZonedMaxHeight: number | null = null;
      if (Number.isFinite(minBottomStackTop)) {
        wanted = Math.ceil(Math.max(0, bottom + TRANSCRIPT_TOAST_GAP - minBottomStackTop));
        const room = Math.floor(Math.max(0, bottom - ceilingTop - minTranscriptHeight));
        if (wanted > room) wanted = Math.max(0, room);
        if (wanted > 0) {
          nextZonedMaxHeight = Math.max(minTranscriptHeight, Math.floor(bottom - wanted - ceilingTop));
        }
      }
      if (nextZonedMaxHeight !== zonedMaxHeight) {
        zonedMaxHeight = nextZonedMaxHeight;
        if (zonedMaxHeight !== null) element.style.setProperty("--vt-max-height", zonedMaxHeight + "px");
        else element.style.removeProperty("--vt-max-height");
      }
      if (wanted === lift) return;
      lift = wanted;
      if (lift) element.style.setProperty("--vt-lift", lift + "px");
      else element.style.removeProperty("--vt-lift");
      return;
    }

    if (zonedMaxHeight !== null) {
      zonedMaxHeight = null;
      element.style.removeProperty("--vt-max-height");
    }
    if (observedZonedStacks.size > 0) clearObservedZonedStacks();

    const rawFound = doc.querySelector<HTMLElement>(".voice-card-stack");
    const found = rawFound?.getAttribute?.("data-compact-lane") === "true" ? null : rawFound;
    if (found !== stack) {
      if (stack) { observer.unobserve(stack); clearStackOverrides(); }
      stack = found;
      if (stack) observer.observe(stack);
    }

    // Temporarily lift side-by-side and compact overrides within the same JS task (before paint)
    // so horizontal overlap and stack sizing are measured directly from the browser's rendered
    // CSS placement rather than duplicating CSS rules here.
    if (besideStack) {
      element.removeAttribute("data-vt-beside-stack");
    }
    if (compactStack && stack) {
      stack.style.removeProperty("--voice-stack-card-max");
      stack.removeAttribute("data-compact");
      compactCardMax = null;
    }

    const own = element.getBoundingClientRect();
    // Where the transcript ends without a lift. Its horizontal extent never changes when unshifted.
    const bottom = own.bottom + lift;
    const edge = hostedInDialog
      ? Math.max(0, parseFloat(view.getComputedStyle(element).getPropertyValue("--vt-dialog-edge")) || 0)
      : 0;
    const minTranscriptHeight = hostedInDialog ? DIALOG_TRANSCRIPT_MIN_HEIGHT : TRANSCRIPT_MIN_HEIGHT;
    const { nextTopInset, gutterBudget, gutterTop } = computeDialogGutter(
      view,
      transcriptHost,
      minTranscriptHeight + 2 * edge,
    );
    const ceilingTop = hostedInDialog
      ? Math.max(2 * TRANSCRIPT_TOAST_GAP, gutterTop + edge)
      : 2 * TRANSCRIPT_TOAST_GAP;

    // Keep the full confirmation stack separate from the subset that overlaps the transcript:
    // collision detection uses `overlappingCards`, while stack sizing and dialog clearance use
    // `allCards` so wider cards or non-overlapping stacks can never intrude into the transcript
    // or the hosting dialog.
    const allCards = stack ? visibleVoiceCards(stack) : [];
    const overlappingCards = allCards.filter((box) => box.right > own.left && box.left < own.right);

    let wanted = 0;
    let squeeze: number | null = null;
    let nextBeside: { right: number; maxWidth: number } | null = null;
    let nextCompactCardMax: number | null = null;
    let stackClearance = 0;

    if (stack && allCards.length) {
      // Measure the stack's natural height, not the height a previous squeeze left it.
      const area = stack.getBoundingClientRect();
      const style = view.getComputedStyle(stack);
      const paddingTop = parseFloat(style.paddingTop);
      const paddingBottom = parseFloat(style.paddingBottom);
      const inset = paddingTop + paddingBottom;
      const cardsBottom = area.bottom - paddingBottom;
      const naturalTop = cardsBottom - (stack.scrollHeight - inset);
      const naturalStackClearance = Math.ceil(Math.max(0, view.innerHeight - (naturalTop - paddingTop)));
      const gutterStackCap = Math.max(0, Math.floor(area.bottom - gutterTop));

      if (overlappingCards.length) {
        wanted = Math.ceil(Math.max(0, bottom + TRANSCRIPT_TOAST_GAP - naturalTop));
        const room = Math.floor(Math.max(0, bottom - ceilingTop - minTranscriptHeight));
        if (wanted > room) {
          wanted = room;
          // Scrolled cards stay visible in the stack's padding, so its border box starts below the transcript.
          squeeze = Math.max(0, Math.floor(area.bottom - (bottom - room) - TRANSCRIPT_TOAST_GAP));
          // In a short hosting dialog where vertical stacking inside the gutter budget would crush
          // the confirmation scrollport below a reachable control row, place the transcript and
          // confirmation stack side-by-side within that same gutter budget (compacting cards when
          // horizontal space is tight) so dialog clearance, transcript, and confirmation controls
          // all share one consistent allocation.
          if (hostedInDialog && squeeze - inset < TOAST_STACK_MIN_VISIBLE) {
            wanted = 0;
            squeeze = gutterStackCap;
            const placement = computeSideBySidePlacement({
              innerWidth: view.innerWidth,
              edge,
              cards: allCards,
            });
            nextBeside = placement.beside;
            nextCompactCardMax = placement.compactCardMax;
          }
        }
        if (hostedInDialog) {
          stackClearance = squeeze !== null
            ? Math.ceil(Math.max(0, view.innerHeight - (area.bottom - squeeze)))
            : Math.min(gutterBudget, naturalStackClearance);
        }
      } else if (hostedInDialog) {
        // The stack clears the transcript horizontally (e.g. a short centered transcript or
        // opposite corner), but it can still intersect the hosting dialog vertically. Cap it to
        // the gutter budget and include its occupied height in the dialog's bottom clearance.
        if (naturalStackClearance > gutterStackCap) {
          squeeze = gutterStackCap;
          stackClearance = Math.ceil(Math.max(0, view.innerHeight - (area.bottom - squeeze)));
        } else {
          stackClearance = Math.min(gutterBudget, naturalStackClearance);
        }
      }
    }

    if (nextBeside) {
      besideStack = true;
      element.setAttribute("data-vt-beside-stack", "true");
      if (nextBeside.right !== besideRight) {
        besideRight = nextBeside.right;
        element.style.setProperty("--vt-beside-right", besideRight + "px");
      }
      if (nextBeside.maxWidth !== besideMaxWidth) {
        besideMaxWidth = nextBeside.maxWidth;
        element.style.setProperty("--vt-beside-max-width", besideMaxWidth + "px");
      }
    } else {
      besideStack = false;
      besideRight = null;
      besideMaxWidth = null;
      element.style.removeProperty("--vt-beside-right");
      element.style.removeProperty("--vt-beside-max-width");
    }

    if (stack && nextCompactCardMax !== null) {
      if (!compactStack || stack.getAttribute?.("data-compact") !== "true") {
        compactStack = true;
        stack.setAttribute("data-compact", "true");
      }
      if (compactCardMax !== nextCompactCardMax) {
        compactCardMax = nextCompactCardMax;
        stack.style.setProperty("--voice-stack-card-max", nextCompactCardMax + "px");
      }
    } else {
      if (compactStack) {
        compactStack = false;
        stack?.removeAttribute("data-compact");
      }
      if (compactCardMax !== null) {
        compactCardMax = null;
        stack?.style.removeProperty("--voice-stack-card-max");
      }
    }

    if (squeeze !== stackMax) {
      stackMax = squeeze;
      if (squeeze === null) stack?.style.removeProperty("--voice-stack-max");
      else stack!.style.setProperty("--voice-stack-max", squeeze + "px");
    }

    const renderedHeight = nextBeside ? element.getBoundingClientRect().height : own.height;

    if (hostedInDialog) {
      if (backdrop && nextTopInset !== dialogTopInset) {
        dialogTopInset = nextTopInset;
        backdrop.style.setProperty("--vt-inbox-top-inset", dialogTopInset + "px");
      }
      const nextMaxHeight = Math.max(
        minTranscriptHeight,
        Math.floor(Math.min(view.innerHeight * 0.3, bottom - wanted - ceilingTop)),
      );
      if (nextMaxHeight !== dialogMaxHeight) {
        dialogMaxHeight = nextMaxHeight;
        element.style.setProperty("--vt-inbox-max-height", dialogMaxHeight + "px");
      }
      const effectiveHeight = Math.min(renderedHeight, nextMaxHeight);
      const transcriptClearance = Math.ceil(effectiveHeight + wanted + 2 * edge);
      const nextClearance = Math.min(
        gutterBudget,
        Math.max(transcriptClearance, stackClearance),
      );
      if (backdrop && nextClearance !== dialogClearance) {
        dialogClearance = nextClearance;
        backdrop.style.setProperty("--vt-inbox-clearance", dialogClearance + "px");
      }
    }

    const next = wanted;
    if (next === lift) return;
    lift = next;
    if (lift) element.style.setProperty("--vt-lift", lift + "px");
    else element.style.removeProperty("--vt-lift");
  };

  const runScheduled = () => {
    scheduled = 0;
    if (disposed) return;
    place();
  };

  const schedule = () => {
    if (disposed || scheduled) return;
    scheduled = view.requestAnimationFrame(runScheduled);
  };

  const observer = new ResizeObserverCtor(place);
  observer.observe(element);
  const isOwnStyleMutation = (record: MutationRecord): boolean => {
    if (record.type !== "attributes" || record.attributeName !== "style") return false;
    if (record.target === element || record.target === backdrop) return true;
    return record.target === stack && stack !== null && !stack.hasAttribute?.("data-zone");
  };
  const mutations = new MutationObserverCtor((records?: MutationRecord[]) => {
    if (Array.isArray(records) && records.length > 0 && records.every(isOwnStyleMutation)) return;
    schedule();
  });
  if (doc.body) {
    mutations.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "data-zone", "data-compact-lane"],
    });
  }
  view.addEventListener("resize", place);
  place();

  return () => {
    disposed = true;
    cancelScheduled();
    mutations.disconnect();
    clearObservedZonedStacks();
    observer.disconnect();
    view.removeEventListener("resize", place);
    clearStackOverrides();
    clearBeside();
    element.style.removeProperty("--vt-lift");
    element.style.removeProperty("--vt-max-height");
    element.style.removeProperty("--vt-inbox-max-height");
    backdrop?.style.removeProperty("--vt-inbox-top-inset");
    backdrop?.style.removeProperty("--vt-inbox-clearance");
  };
}

/**
 * Reserve bottom-gutter clearance and cap the confirmation stack height when voice cards are
 * portaled into an open Inbox or Review dialog (`Overlay` with `showVoiceTranscript`) with NO
 * live transcript mounted (for example after speech ends while a countdown is still pending).
 *
 * Yields whenever a `.voice-transcript` is present in `transcriptHost`, because
 * `bindTranscriptLayout` owns the joint transcript + confirmation gutter budget while active.
 */
export function bindVoiceStackDialogLayout({
  stack,
  transcriptHost,
  view: injectedView,
  ResizeObserverCtor = ResizeObserver,
  MutationObserverCtor = MutationObserver,
}: VoiceStackDialogLayoutOptions): () => void {
  const view = injectedView ?? stack.ownerDocument.defaultView!;
  const backdrop = transcriptHost.parentElement;
  let disposed = false;
  let ownsClearance = false;
  let dialogTopInset: number | null = null;
  let dialogClearance: number | null = null;
  let stackCap: number | null = null;
  let scheduled = 0;

  const cancelScheduled = () => {
    if (!scheduled) return;
    view.cancelAnimationFrame(scheduled);
    scheduled = 0;
  };

  const clearOwned = () => {
    if (!ownsClearance) return;
    ownsClearance = false;
    dialogTopInset = null;
    dialogClearance = null;
    stackCap = null;
    if (!transcriptHost.querySelector(".voice-transcript")) {
      stack.style.removeProperty("--voice-stack-max");
      backdrop?.style.removeProperty("--vt-inbox-top-inset");
      backdrop?.style.removeProperty("--vt-inbox-clearance");
    }
  };

  const place = () => {
    if (disposed) return;
    cancelScheduled();
    if (transcriptHost.querySelector(".voice-transcript")) {
      // Joint layout is owned by `bindTranscriptLayout` while live transcription is mounted.
      ownsClearance = false;
      dialogTopInset = null;
      dialogClearance = null;
      stackCap = null;
      return;
    }

    const cards = visibleVoiceCards(stack);
    if (!cards.length) {
      clearOwned();
      return;
    }

    const area = stack.getBoundingClientRect();
    const style = view.getComputedStyle(stack);
    const paddingTop = parseFloat(style.paddingTop) || 0;
    const paddingBottom = parseFloat(style.paddingBottom) || 0;
    const inset = paddingTop + paddingBottom;
    // Reserve the confirmation scrollport minimum plus stack padding rather than an absent
    // transcript's minimum height, so short windows fit both the dialog and confirmation cards.
    const { nextTopInset, gutterBudget, gutterTop } = computeDialogGutter(
      view,
      transcriptHost,
      TOAST_STACK_MIN_VISIBLE + inset,
    );
    const cardsBottom = area.bottom - paddingBottom;
    const naturalTop = cardsBottom - (stack.scrollHeight - inset);
    const naturalStackClearance = Math.ceil(Math.max(0, view.innerHeight - (naturalTop - paddingTop)));
    const gutterStackCap = Math.max(0, Math.floor(area.bottom - gutterTop));

    let nextStackCap: number | null = null;
    let nextClearance: number;
    if (naturalStackClearance > gutterStackCap) {
      nextStackCap = gutterStackCap;
      nextClearance = Math.min(gutterBudget, Math.ceil(Math.max(0, view.innerHeight - (area.bottom - gutterStackCap))));
    } else {
      nextClearance = Math.min(gutterBudget, naturalStackClearance);
    }

    ownsClearance = true;
    if (nextStackCap !== stackCap) {
      stackCap = nextStackCap;
      if (stackCap === null) stack.style.removeProperty("--voice-stack-max");
      else stack.style.setProperty("--voice-stack-max", stackCap + "px");
    }
    if (backdrop && nextTopInset !== dialogTopInset) {
      dialogTopInset = nextTopInset;
      backdrop.style.setProperty("--vt-inbox-top-inset", dialogTopInset + "px");
    }
    if (backdrop && nextClearance !== dialogClearance) {
      dialogClearance = nextClearance;
      backdrop.style.setProperty("--vt-inbox-clearance", dialogClearance + "px");
    }
  };

  const runScheduled = () => {
    scheduled = 0;
    if (disposed) return;
    place();
  };

  const schedule = () => {
    if (disposed || scheduled) return;
    scheduled = view.requestAnimationFrame(runScheduled);
  };

  const observer = new ResizeObserverCtor(place);
  observer.observe(stack);
  // React immediately when `.voice-transcript` mounts/unmounts inside `transcriptHost` so there
  // is no frame where pending confirmation cards overlap dialog controls after speech ends.
  const hostMutations = new MutationObserverCtor(place);
  hostMutations.observe(transcriptHost, { childList: true });
  const stackMutations = new MutationObserverCtor(schedule);
  stackMutations.observe(stack, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  view.addEventListener("resize", place);
  place();

  return () => {
    disposed = true;
    cancelScheduled();
    hostMutations.disconnect();
    stackMutations.disconnect();
    observer.disconnect();
    view.removeEventListener("resize", place);
    clearOwned();
  };
}
