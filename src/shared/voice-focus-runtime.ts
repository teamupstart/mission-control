export const VOICE_MUTE_FAILURE_CARD_ID = "__voice-mute-failure__";

export const VOICE_FOCUS_HOSTS = ["floating-pill", "floating-popover", "dashboard"] as const;
export type VoiceFocusHostId = (typeof VOICE_FOCUS_HOSTS)[number];

export const VOICE_FOCUS_ZONES = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-right",
  "compact-lane",
] as const;
export type VoiceFocusZone = (typeof VOICE_FOCUS_ZONES)[number];

export type VoiceFocusCardKind = "pending" | "unsure" | "held" | "settled";

export const VOICE_FOCUS_PRIORITIES: Record<VoiceFocusCardKind, number> = {
  pending: 4,
  unsure: 3,
  held: 2,
  settled: 1,
} as const;

const VOICE_FOCUS_SELECTORS: Record<VoiceFocusCardKind, readonly string[]> = {
  pending: ["button.vc-cancel:enabled", "button:enabled"],
  unsure: ["button.vc-roster:enabled", "button.vc-cancel:enabled", "button:enabled"],
  held: ["button:enabled"],
  settled: ["button.vc-dismiss", "button:enabled"],
};

/**
 * Single kind classifier shared by priority reporting (`voiceCardFocusPriority`) and DOM focus
 * resolution (`inferVoiceCardKindFromElement` / `findBestRenderedVoiceCard`).
 */
export function voiceCardFocusKind(card: {
  state?: string | null;
  parts?: ReadonlyArray<{ outcome?: string | null }>;
}): VoiceFocusCardKind {
  if (card.state === "pending") return "pending";
  if (card.state === "unsure") return "unsure";
  if (card.state === "held" || card.state === "resolving" || card.parts?.some((part) => part.outcome === "held")) {
    return "held";
  }
  return "settled";
}

/**
 * Priority rank for cross-window Cmd+Opt+V focus:
 * 4: active pending countdown
 * 3: open unsure recipient picker
 * 2: active held card (or resolving card)
 * 1: settled status notice (including stopped-agent notices offering Relaunch / Start a follow-up task)
 */
export function voiceCardFocusPriority(card: {
  state?: string | null;
  parts?: ReadonlyArray<{ outcome?: string | null }>;
}): number {
  return VOICE_FOCUS_PRIORITIES[voiceCardFocusKind(card)];
}

export interface VoiceFocusTargetReport {
  host: VoiceFocusHostId;
  cardId: string;
  priority: number;
  zone?: VoiceFocusZone;
}

export interface VoiceFocusCandidate {
  host: VoiceFocusHostId;
  cardId: string;
  priority: number;
  zone?: VoiceFocusZone;
  order?: number;
}

const HOST_TIE_ORDER: Record<VoiceFocusHostId, number> = {
  "floating-pill": 0,
  "floating-popover": 1,
  dashboard: 2,
};

/** Select the single winning card across floating-pill, floating-popover, and dashboard in-window zones. */
export function selectVoiceFocusTarget(
  candidates: readonly VoiceFocusCandidate[],
): VoiceFocusTargetReport | null {
  if (!candidates.length) return null;
  let best = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (
      candidate.priority > best.priority
      || (candidate.priority === best.priority && HOST_TIE_ORDER[candidate.host] < HOST_TIE_ORDER[best.host])
      || (
        candidate.priority === best.priority
        && HOST_TIE_ORDER[candidate.host] === HOST_TIE_ORDER[best.host]
        && (candidate.order ?? i) < (best.order ?? 0)
      )
    ) {
      best = candidate;
    }
  }
  return {
    host: best.host,
    cardId: best.cardId,
    priority: best.priority,
    ...(best.zone ? { zone: best.zone } : {}),
  };
}

/**
 * Ordered CSS selectors for initial Cmd+Opt+V focus inside a card:
 * 1. pending countdown -> button.vc-cancel:enabled
 * 2. unsure picker -> button.vc-roster:enabled, then button.vc-cancel:enabled
 * 3. held card -> button:enabled (Open question / Cancel message)
 * 4. settled status notice (including Relaunch / Start a follow-up task offers) -> button.vc-dismiss first, then button:enabled
 */
export function voiceCardFocusSelectors(
  cardKind: VoiceFocusCardKind,
): readonly string[] {
  return VOICE_FOCUS_SELECTORS[cardKind];
}

export function inferVoiceCardKindFromElement(card: {
  getAttribute?(name: string): string | null;
}): VoiceFocusCardKind {
  return voiceCardFocusKind({ state: card.getAttribute?.("data-card-state") });
}

export interface QueryableFocusCard {
  getAttribute?(name: string): string | null;
  querySelector<T = HTMLElement>(selector: string): T | null;
  scrollIntoView?(options?: ScrollIntoViewOptions): void;
  focus?(options?: FocusOptions): void;
}

/** Resolve the winning focus control within a rendered Voice card element. */
export function resolveVoiceCardFocusControl<T extends { focus?(): void; scrollIntoView?(options?: ScrollIntoViewOptions): void }>(
  card: QueryableFocusCard | null,
  explicitKind?: VoiceFocusCardKind,
): (T | QueryableFocusCard) | null {
  if (!card) return null;
  const kind = explicitKind ?? inferVoiceCardKindFromElement(card);
  for (const selector of voiceCardFocusSelectors(kind)) {
    const found = card.querySelector<T>(selector);
    if (found) return found;
  }
  return card;
}

/** Pick the highest-priority rendered `.voice-card` in a document, preferring `cardId` when present. */
export function findBestRenderedVoiceCard(
  root: { querySelectorAll<T = HTMLElement>(selector: string): ArrayLike<T> },
  cardId?: string,
): (HTMLElement & QueryableFocusCard) | null {
  const cards = Array.from(root.querySelectorAll<HTMLElement>(".voice-card"));
  if (!cards.length) return null;
  if (cardId) {
    const exact = cards.find((card) => card.getAttribute("data-card-id") === cardId);
    if (exact) return exact;
  }
  const rank = (card: HTMLElement): number => VOICE_FOCUS_PRIORITIES[inferVoiceCardKindFromElement(card)];
  let best = cards[0]!;
  let bestRank = rank(best);
  for (let i = 1; i < cards.length; i++) {
    const candidate = cards[i]!;
    const candidateRank = rank(candidate);
    if (candidateRank > bestRank) {
      best = candidate;
      bestRank = candidateRank;
    }
  }
  return best;
}

/** Focus the winning control on the target card, scrolling it into view inside scrollable stacks/lanes. */
export function focusVoiceCardInDocument(
  root: { querySelectorAll<T = HTMLElement>(selector: string): ArrayLike<T> },
  cardId?: string,
): HTMLElement | null {
  const card = findBestRenderedVoiceCard(root, cardId);
  if (!card) return null;
  const control = resolveVoiceCardFocusControl<HTMLElement>(card) as HTMLElement | null;
  if (!control) return null;
  card.scrollIntoView?.({ block: "nearest" });
  control.scrollIntoView?.({ block: "nearest" });
  control.focus?.();
  return control;
}

export type VoiceFocusHandler = (cardId?: string) => void;

/**
 * Main-process-safe coordinator choosing which window (`floating-pill`, `floating-popover`, or
 * `dashboard`) receives `Cmd+Opt+V` (**View > Focus Voice Confirmation**).
 *
 * Supports both renderer-reported cross-window priorities (Phase 3 independent placement, covering
 * all five dashboard in-window zones including `in-window:top-center` and the compact lane) and
 * legacy floating-window visibility fallback (flag-off or standalone Electron window fixtures).
 */
export class VoiceFocusCoordinator {
  private readonly handlers = new Map<VoiceFocusHostId, VoiceFocusHandler>();
  private readonly visibleFloating = new Set<VoiceFocusHostId>();
  private reported: VoiceFocusTargetReport | null = null;
  private legacyHandler: VoiceFocusHandler | null = null;

  registerHost(host: VoiceFocusHostId, handler: VoiceFocusHandler): () => void {
    this.handlers.set(host, handler);
    return () => {
      if (this.handlers.get(host) === handler) {
        this.handlers.delete(host);
        this.visibleFloating.delete(host);
      }
    };
  }

  setHostVisible(host: VoiceFocusHostId, visible: boolean): void {
    if (visible) this.visibleFloating.add(host);
    else this.visibleFloating.delete(host);
  }

  setLegacyFocus(handler: VoiceFocusHandler, visible: boolean): void {
    if (!visible) {
      if (this.legacyHandler === handler) this.legacyHandler = null;
      return;
    }
    this.legacyHandler = handler;
  }

  setReportedTarget(target: VoiceFocusTargetReport | null): void {
    this.reported = target;
  }

  hasTarget(): boolean {
    return this.resolveAction() !== null;
  }

  focusBest(): boolean {
    const action = this.resolveAction();
    if (!action) return false;
    action.handler(action.cardId);
    return true;
  }

  private resolveAction(): { handler: VoiceFocusHandler; cardId?: string } | null {
    if (this.reported) {
      const { host, cardId } = this.reported;
      const handler = this.handlers.get(host);
      const ready = host === "dashboard" ? Boolean(handler) : Boolean(handler) && this.visibleFloating.has(host);
      if (ready && handler) return { handler, cardId };
    }
    for (const host of ["floating-pill", "floating-popover"] as const) {
      if (this.visibleFloating.has(host)) {
        const handler = this.handlers.get(host);
        if (handler) return { handler };
      }
    }
    if (this.legacyHandler) return { handler: this.legacyHandler };
    return null;
  }
}
