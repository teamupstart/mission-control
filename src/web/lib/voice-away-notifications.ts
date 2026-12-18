import { useEffect, useRef } from "react";
import {
  resolveEffectivePlacement,
  voiceCardSurfaceCategory,
  type VoiceSurfacePlacements,
} from "@shared/voice.ts";
import { spokenNameLabel } from "@shared/voice-names.ts";
import type { VoiceCardNotice, VoiceCardNoticeResult } from "@shared/voice-routing.ts";
import { api } from "./api.ts";
import { playChime } from "./chime.ts";
import { newRequestId } from "./request-id.ts";
import { voiceCardDeadline, voiceCardRetryDelay, type DashboardVoiceCard } from "./voice-card-clock.ts";
import type { VoiceCardOperationsStore } from "./voice-card-operations.ts";

export interface VoiceAwayNotificationEnv {
  hasFocus(): boolean;
  notificationPermission(): NotificationPermission | "unsupported";
  showDesktopNotice?: (input: VoiceCardNotice) => Promise<VoiceCardNoticeResult>;
  dismissDesktopNotice?: (id: string) => void;
  showBrowserNotice?: (title: string, body: string, tag: string, remainingMs: number) => (() => void) | null;
  playInfoChime: () => "played" | "rate-limited" | "unavailable" | void;
  now: () => number;
  newId: () => string;
  runCardAction: (
    card: DashboardVoiceCard,
    choice: "cancel" | "send-now",
    deadline: number,
  ) => void;
}

export interface VoiceAwaySyncInput {
  enabled: boolean;
  independentPlacement: boolean;
  desktopVoice: boolean;
  desktopFloating: boolean;
  legacyInWindow: boolean;
  placements: VoiceSurfacePlacements;
  cards: ReadonlyMap<string, DashboardVoiceCard>;
  sound: boolean;
  notifications: boolean;
}

interface ActiveNoticeEntry {
  kind: "countdown" | "picker";
  noticeId: string;
  wireDeadline?: number;
  close: () => void;
}

function isCornerPickerOrHeldEligible(
  card: DashboardVoiceCard,
  placements: VoiceSurfacePlacements,
  desktopVoice: boolean,
  desktopFloating: boolean,
): boolean {
  if (!desktopVoice) return false;
  const isPickerOrHeld = card.state === "unsure"
    || card.state === "held"
    || card.parts.some((part) => part.outcome === "held");
  if (!isPickerOrHeld) return false;
  const category = voiceCardSurfaceCategory(card);
  const effective = resolveEffectivePlacement(placements[category], desktopFloating);
  return effective.kind === "in-window" && effective.zone !== "top-center";
}

function isCountdownInWindowEligible(
  card: DashboardVoiceCard,
  independentPlacement: boolean,
  legacyInWindow: boolean,
  placements: VoiceSurfacePlacements,
  desktopFloating: boolean,
): boolean {
  if (card.state !== "pending") return false;
  const waiting = card.parts.filter((part) => !part.immediateStop);
  if (!waiting.length) return false;
  if (!independentPlacement) return legacyInWindow;
  const category = voiceCardSurfaceCategory(card);
  const effective = resolveEffectivePlacement(placements[category], desktopFloating);
  return effective.kind === "in-window";
}

function buildCountdownPayload(card: DashboardVoiceCard, remainingMs: number, id: string): VoiceCardNotice {
  const waiting = card.parts.filter((part) => !part.immediateStop);
  const stops = card.parts.filter((part) => part.immediateStop);
  const scope = waiting.length > 1 ? "both" : stops.length ? "remaining" : "single";
  const recipient = waiting.length > 1
    ? "Two messages"
    : "To " + (waiting[0]?.target ? spokenNameLabel(waiting[0].target) : "agent");
  const title = recipient + (card.reason === "voice-answer" ? " · voice answer pending" : " · voice message pending");
  const body = [
    ...waiting.map((part) => waiting.length > 1
      ? (part.target ? spokenNameLabel(part.target) : "agent") + ": " + part.text
      : part.text),
    ...stops.map((part) => "Stop requested for " + (part.target ? spokenNameLabel(part.target) : "agent") + " separately."),
  ].join("\n");
  return {
    kind: "countdown",
    id,
    title,
    body,
    remainingMs: Math.max(1, Math.floor(remainingMs)),
    scope,
  };
}

function buildPickerPayload(card: DashboardVoiceCard, id: string): VoiceCardNotice {
  if (card.state === "unsure") {
    const title = card.candidates[0]?.kind === "question"
      ? "Which question?"
      : card.reason === "focus-unsure"
        ? "Focus which?"
        : "Who is this for?";
    const body = card.parts[0]?.text || card.detail || "Choose a recipient in Mission Control.";
    return { kind: "picker", id, title, body };
  }
  const heldPart = card.parts.find((part) => part.outcome === "held") ?? card.parts[0];
  const name = heldPart?.target
    ? spokenNameLabel(heldPart.target)
    : heldPart?.restoredSession?.name ?? "agent";
  const title = `Held for ${name}`;
  const body = heldPart?.text || card.questionTitle || "A blocking question is holding this message.";
  return { kind: "picker", id, title, body };
}

/**
 * Card-keyed coordinator managing both countdown and corner picker/held away notifications
 * plus chime deduplication above all partitioned `<VoiceCardHost>` instances.
 *
 * Consolidation into `[data-compact-lane="true"]` and restoration to `[data-zone]` do not
 * alter logical `placements`, `card.id`, or `originZone`, so live notifications are neither
 * dismissed nor duplicated across host transitions.
 */
export class VoiceAwayNotificationController {
  private readonly activeNotices = new Map<string, ActiveNoticeEntry>();
  private readonly announcedChimes = new Map<string, number>();
  private readonly dismissedPickerCards = new Set<string>();
  private readonly dismissedCountdownCards = new Map<string, number>();
  private latestInput: VoiceAwaySyncInput | null = null;
  private blurCount = 0;
  private disposed = false;

  constructor(private readonly env: VoiceAwayNotificationEnv) {}

  sync(input: VoiceAwaySyncInput): void {
    if (this.disposed) return;
    this.latestInput = input;

    // 1. Prune chimes and dismissed-picker markers for evicted cards.
    for (const cardId of this.announcedChimes.keys()) {
      if (!input.cards.has(cardId)) this.announcedChimes.delete(cardId);
    }
    for (const cardId of this.dismissedPickerCards) {
      if (!input.cards.has(cardId)) this.dismissedPickerCards.delete(cardId);
    }
    for (const [cardId, wireDeadline] of this.dismissedCountdownCards) {
      const current = input.cards.get(cardId);
      if (!current || current.state !== "pending" || current.deadline !== wireDeadline) {
        this.dismissedCountdownCards.delete(cardId);
      }
    }

    if (!input.enabled) {
      this.dismissAll();
      return;
    }

    // 2. Deduplicated pending chime across host transitions.
    if (input.sound) {
      const now = this.env.now();
      for (const card of input.cards.values()) {
        const deadline = voiceCardDeadline(card);
        const wireDeadline = card.deadline;
        if (
          !isCountdownInWindowEligible(
            card,
            input.independentPlacement,
            input.legacyInWindow,
            input.placements,
            input.desktopFloating,
          )
          || deadline === null
          || deadline <= now
        ) {
          continue;
        }
        if (wireDeadline !== null && this.announcedChimes.get(card.id) === wireDeadline) continue;
        const chimeResult = this.env.playInfoChime();
        if (chimeResult !== "unavailable" && wireDeadline !== null) {
          this.announcedChimes.set(card.id, wireDeadline);
        }
      }
    }

    // 3. Dismiss any active notices that are no longer eligible.
    const focused = this.env.hasFocus();
    for (const [cardId, active] of this.activeNotices) {
      const card = input.cards.get(cardId);
      if (!card || !input.notifications || this.env.notificationPermission() !== "granted") {
        this.dismissOne(cardId);
        continue;
      }
      if (active.kind === "countdown") {
        const deadline = voiceCardDeadline(card);
        const stillEligible = isCountdownInWindowEligible(
          card,
          input.independentPlacement,
          input.legacyInWindow,
          input.placements,
          input.desktopFloating,
        ) && deadline !== null && deadline > this.env.now() && card.deadline === active.wireDeadline;
        if (!stillEligible) this.dismissOne(cardId);
      } else {
        const stillEligible = input.independentPlacement
          && !focused
          && isCornerPickerOrHeldEligible(card, input.placements, input.desktopVoice, input.desktopFloating);
        if (!stillEligible) this.dismissOne(cardId);
      }
    }

    // 4. Emit notifications for newly eligible cards when unfocused.
    this.emitEligibleWhenAway();
  }

  onBlur(): void {
    if (this.disposed) return;
    this.blurCount++;
    this.emitEligibleWhenAway();
  }

  onFocus(): void {
    if (this.disposed) return;
    this.dismissedPickerCards.clear();
    this.dismissedCountdownCards.clear();
    for (const [cardId, active] of this.activeNotices) {
      if (active.kind === "picker") this.dismissOne(cardId);
    }
  }

  onVisibilityChange(): void {
    if (this.disposed) return;
    if (this.env.hasFocus()) {
      this.onFocus();
    } else {
      this.emitEligibleWhenAway();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.dismissAll();
    this.announcedChimes.clear();
    this.dismissedPickerCards.clear();
    this.dismissedCountdownCards.clear();
  }

  getActiveNoticeIds(): ReadonlyMap<string, { kind: "countdown" | "picker"; noticeId: string }> {
    const out = new Map<string, { kind: "countdown" | "picker"; noticeId: string }>();
    for (const [cardId, entry] of this.activeNotices) {
      out.set(cardId, { kind: entry.kind, noticeId: entry.noticeId });
    }
    return out;
  }

  private dismissOne(cardId: string): void {
    const active = this.activeNotices.get(cardId);
    if (!active) return;
    this.activeNotices.delete(cardId);
    active.close();
  }

  private dismissAll(): void {
    for (const cardId of this.activeNotices.keys()) {
      this.dismissOne(cardId);
    }
  }

  private emitEligibleWhenAway(): void {
    const input = this.latestInput;
    if (!input || !input.enabled || !input.notifications) return;
    if (this.env.hasFocus() || this.env.notificationPermission() !== "granted") return;

    const now = this.env.now();
    for (const card of input.cards.values()) {
      if (this.activeNotices.has(card.id)) continue;

      if (
        isCountdownInWindowEligible(
          card,
          input.independentPlacement,
          input.legacyInWindow,
          input.placements,
          input.desktopFloating,
        )
      ) {
        const deadline = voiceCardDeadline(card);
        const wireDeadline = card.deadline;
        if (deadline === null || wireDeadline === null) continue;
        if (this.dismissedCountdownCards.get(card.id) === wireDeadline) continue;
        const remaining = Math.max(0, deadline - now);
        if (!remaining) continue;
        this.emitCountdown(card, deadline, wireDeadline, remaining);
        continue;
      }

      if (
        input.independentPlacement
        && !this.dismissedPickerCards.has(card.id)
        && isCornerPickerOrHeldEligible(card, input.placements, input.desktopVoice, input.desktopFloating)
      ) {
        this.emitPicker(card);
      }
    }
  }

  private emitCountdown(
    card: DashboardVoiceCard,
    deadline: number,
    wireDeadline: number,
    remainingMs: number,
  ): void {
    const cardId = card.id;
    const noticeId = this.env.newId();
    const payload = buildCountdownPayload(card, remainingMs, noticeId);
    const attempt = this.blurCount;
    let active = true;

    if (this.env.showDesktopNotice) {
      const close = () => {
        if (!active) return;
        active = false;
        this.env.dismissDesktopNotice?.(noticeId);
      };
      this.activeNotices.set(cardId, { kind: "countdown", noticeId, wireDeadline, close });
      void this.env.showDesktopNotice(payload).then((choice) => {
        if (!active) return;
        active = false;
        if (this.activeNotices.get(cardId)?.noticeId === noticeId) {
          this.activeNotices.delete(cardId);
        }
        if (choice === "window-focused") {
          if (this.blurCount !== attempt) this.emitEligibleWhenAway();
          return;
        }
        if (!choice) {
          this.dismissedCountdownCards.set(cardId, wireDeadline);
          return;
        }
        this.dismissedCountdownCards.set(cardId, wireDeadline);
        const latestCard = this.latestInput?.cards.get(cardId);
        const latestDeadline = latestCard ? voiceCardDeadline(latestCard) : null;
        if (!latestCard || latestCard.state !== "pending" || latestCard.deadline !== wireDeadline || latestDeadline === null) {
          return;
        }
        this.env.runCardAction(latestCard, choice, latestDeadline);
      }, () => {
        if (!active) return;
        active = false;
        if (this.activeNotices.get(cardId)?.noticeId === noticeId) {
          this.activeNotices.delete(cardId);
        }
        if (this.blurCount !== attempt) this.emitEligibleWhenAway();
      });
      return;
    }

    if (this.env.showBrowserNotice) {
      const closeBrowser = this.env.showBrowserNotice(payload.title, payload.body, "voice-" + cardId, remainingMs);
      if (!closeBrowser) return;
      const close = () => {
        if (!active) return;
        active = false;
        closeBrowser();
      };
      this.activeNotices.set(cardId, { kind: "countdown", noticeId, wireDeadline, close });
    }
  }

  private emitPicker(card: DashboardVoiceCard): void {
    if (!this.env.showDesktopNotice) return;
    const cardId = card.id;
    const noticeId = this.env.newId();
    const payload = buildPickerPayload(card, noticeId);
    const attempt = this.blurCount;
    let active = true;
    const close = () => {
      if (!active) return;
      active = false;
      this.env.dismissDesktopNotice?.(noticeId);
    };
    this.activeNotices.set(cardId, { kind: "picker", noticeId, close });
    void this.env.showDesktopNotice(payload).then((choice) => {
      if (!active) return;
      active = false;
      if (this.activeNotices.get(cardId)?.noticeId === noticeId) {
        this.activeNotices.delete(cardId);
      }
      if (choice === "window-focused") {
        if (this.blurCount !== attempt) this.emitEligibleWhenAway();
        return;
      }
      // User dismissed/clicked the native notification while still unfocused; avoid re-spamming until focus resets.
      this.dismissedPickerCards.add(cardId);
    }, () => {
      if (!active) return;
      active = false;
      if (this.activeNotices.get(cardId)?.noticeId === noticeId) {
        this.activeNotices.delete(cardId);
      }
      if (this.blurCount !== attempt) this.emitEligibleWhenAway();
    });
  }
}

function createAwayEnv(
  operationsRef: { readonly current: VoiceCardOperationsStore },
): VoiceAwayNotificationEnv {
  const showDesktopNotice = window.missionDesktop?.showVoiceCardNotice;
  const dismissDesktopNotice = window.missionDesktop?.dismissVoiceCardNotice;
  return {
    hasFocus: () => document.hasFocus(),
    notificationPermission: () => typeof Notification === "undefined" ? "unsupported" : Notification.permission,
    ...(showDesktopNotice
      ? {
          showDesktopNotice: (payload) => showDesktopNotice(payload),
          dismissDesktopNotice: (id) => dismissDesktopNotice?.(id),
        }
      : {}),
    showBrowserNotice: (title, body, tag, remainingMs) => {
      try {
        const note = new Notification(title, { body, tag, silent: true });
        let timer: number | undefined;
        const close = () => {
          if (timer === undefined) return;
          window.clearTimeout(timer);
          timer = undefined;
          note.onclick = null;
          note.close();
        };
        timer = window.setTimeout(close, Math.max(0, remainingMs));
        note.onclick = () => { window.focus(); close(); };
        return close;
      } catch (error) {
        console.warn("[voice] browser notification unavailable", error);
        return null;
      }
    },
    playInfoChime: () => playChime("info"),
    now: () => performance.now(),
    newId: newRequestId,
    runCardAction: (card, choice, deadline) => {
      const label = choice === "cancel" ? "Cancel" : "Send now";
      void operationsRef.current.getOperation(card).run(
        () => api.voiceCardAction(card.id, choice, {
          deadline,
          answerCompanion: card.reason === "voice-answer",
        }),
        "",
        `Desktop ${label} was not confirmed. `,
        voiceCardRetryDelay(deadline),
      );
    },
  };
}

export function useVoiceAwayNotifications(
  input: VoiceAwaySyncInput,
  operations: VoiceCardOperationsStore,
): void {
  const controllerRef = useRef<VoiceAwayNotificationController | null>(null);
  const operationsRef = useRef(operations);
  operationsRef.current = operations;

  useEffect(() => {
    const controller = new VoiceAwayNotificationController(createAwayEnv(operationsRef));
    controllerRef.current = controller;
    const onBlur = () => controller.onBlur();
    const onFocus = () => controller.onFocus();
    const onVisibility = () => controller.onVisibilityChange();
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const {
    enabled,
    independentPlacement,
    desktopVoice,
    desktopFloating,
    legacyInWindow,
    placements,
    cards,
    sound,
    notifications,
  } = input;

  useEffect(() => {
    controllerRef.current?.sync({
      enabled,
      independentPlacement,
      desktopVoice,
      desktopFloating,
      legacyInWindow,
      placements,
      cards,
      sound,
      notifications,
    });
  }, [
    enabled,
    independentPlacement,
    desktopVoice,
    desktopFloating,
    legacyInWindow,
    placements,
    cards,
    sound,
    notifications,
  ]);
}
