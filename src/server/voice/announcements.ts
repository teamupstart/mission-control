import type { FeatureFlagId } from "@shared/feature-flags.ts";
import type { ReportItem } from "@shared/reports.ts";
import { reportToRead } from "@shared/reports.ts";
import type { ResidentRunSummary } from "@shared/residents.ts";
import type { ReviewItem, Session } from "@shared/types.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import { VOICE_FLAG, type VoiceConfig } from "@shared/voice.ts";
import {
  ANNOUNCEMENT_FRESH_MS, announcementKey, inboxAnnouncementLine, residentSpeakerKey, sessionSpeakerKey,
  VOICE_SPOKEN_REPLIES_FLAG, type AnnouncementCategory, type InboxAnnouncementKind,
} from "@shared/voice-announcements.ts";
import type { AnnouncementClaims } from "./announcement-claims.ts";
import { DictationFreshness } from "./dictation-freshness.ts";
import type { AnnouncementJob, VoiceSpeechManager } from "./speech.ts";
import type { SpeakerStore } from "./speakers.ts";

// Inbox announcements (Phase 1 of the spoken replies plan): the daemon-side policy between the
// inbox's write owners and the speech manager. It decides whether a new question or report may
// be heard, by whom and in what words, and hands the manager a background job whose eligibility
// and wording it re-derives at every check. The manager claims the logical event and records its
// handoff through the shared owner (`announcement-claims.ts`). The words are never stored or logged.

export interface AnnouncerRegistry {
  getSession(id: string): Session | undefined;
  /** A run's task names the one session bound to it: only that session speaks as the resident. */
  getTask(id: string): { sessionId: string | null } | undefined;
  getReview(id: string): ReviewItem | undefined;
  listResidentRuns(): ResidentRunSummary[];
  reportsToRead(): ReportItem[];
  listReportMutes(): { authorKey: string }[];
}

export interface AnnouncerDeps {
  registry: AnnouncerRegistry;
  conversationQuestion?(review: ReviewItem, current: () => boolean, inboxFallback: boolean,
    inherit: (predecessorKey: string) => void): boolean;
  speakers: SpeakerStore;
  claims: Pick<AnnouncementClaims, "handedOff" | "inheritHandoff">;
  speech(): Pick<VoiceSpeechManager, "open" | "revalidate" | "withdrawUnplayed">;
  enabled(id: FeatureFlagId): boolean;
  config(): VoiceConfig;
  now(): number;
}

/** Who speaks for a session: its own identity, or the resident profile its run belongs to. */
export interface Speaker {
  /** The key its mute is read from: live for a resident profile, so it applies mid-run. */
  sourceKey: string;
  /** The exact built-in voice. A resident run's comes from its pinned revision. */
  voiceId: string;
  /** The name to show for it where no call sign is known: the resident's, else the task title or session name. */
  name?: string;
}

export function resolveSpeaker(
  registry: Pick<AnnouncerRegistry, "getSession" | "getTask" | "listResidentRuns">,
  speakers: SpeakerStore,
  from: { sessionId: string; taskId?: string | null },
): Speaker {
  const taskId = from.taskId ?? registry.getSession(from.sessionId)?.task?.id ?? null;
  // Sharing the run's task is not enough: another session attached to that task speaks as itself.
  const run = taskId && registry.getTask(taskId)?.sessionId === from.sessionId
    ? registry.listResidentRuns().find(candidate => candidate.taskId === taskId) : undefined;
  if (run) {
    const sourceKey = residentSpeakerKey(run.profileId);
    return { sourceKey, voiceId: run.settings.identity.voice ?? speakers.voice(sourceKey),
      name: run.settings.identity.name };
  }
  const sourceKey = sessionSpeakerKey(from.sessionId);
  const session = registry.getSession(from.sessionId);
  const name = session && (sessionCallSign(session) ?? session.task?.title ?? session.name);
  return { sourceKey, voiceId: speakers.voice(sourceKey), ...(name && { name }) };
}

interface Entry {
  category: AnnouncementCategory;
  kind: InboxAnnouncementKind;
  speaker: Speaker;
  expiresAt: number;
  freshness: DictationFreshness;
  /** The item it announces: a review id, or a report chain's root id. */
  itemId: string;
  /** The topic last rendered, frozen once handed off so a later edit cannot change the words. */
  handedTopic?: string | null;
}

/**
 * A resolved, withdrawn or read item needs no event subscription to fall silent: the speech
 * manager asks `valid()` before synthesis and again before handoff, and every voice state
 * publication (config, flags, mute, listener) revalidates what is playing.
 */
export class InboxAnnouncer {
  constructor(private readonly deps: AnnouncerDeps) {}

  private categoryOn(category: AnnouncementCategory): boolean {
    const { deps } = this;
    if (!deps.enabled(VOICE_FLAG) || !deps.enabled(VOICE_SPOKEN_REPLIES_FLAG)) return false;
    const config = deps.config();
    if (!config.speech.playback) return false;
    return category === "report" ? config.spokenReplies.reports : config.spokenReplies.inboxQuestions;
  }

  questionFiled(review: ReviewItem, replaced: readonly ReviewItem[]): void {
    if (review.status !== "pending") return;
    // A retry that replaced a card already heard is the same logical question. One whose line was
    // never delivered (still waiting, or handed off but its audio never fetched) is withdrawn
    // here, before any listener can play it, and the replacement is announced in its place.
    const heard = replaced.filter(older => {
      const key = announcementKey.question(older.id);
      return this.deps.claims.handedOff(key) && !this.deps.speech().withdrawUnplayed(key);
    });
    const eventKey = announcementKey.question(review.id);
    if (heard[0]) {
      this.deps.claims.inheritHandoff(eventKey, announcementKey.question(heard[0].id));
      return;
    }
    const { id, sessionId, createdAt } = review;
    const current = () => {
      const live = this.deps.registry.getReview(id);
      return live?.sessionId === sessionId && live.status === "pending" && live.createdAt === createdAt;
    };
    const inboxFallback = (review.kind === "input" || review.kind === "plan-decisions") && this.categoryOn("inbox-question");
    if (this.deps.now() - review.createdAt < ANNOUNCEMENT_FRESH_MS &&
        this.deps.conversationQuestion?.(review, current, inboxFallback,
          predecessor => this.deps.claims.inheritHandoff(eventKey, predecessor))) return;
    if (!inboxFallback) return;
    this.enqueue(eventKey, {
      category: "inbox-question", kind: review.kind === "plan-decisions" ? "decisions" : "question",
      speaker: resolveSpeaker(this.deps.registry, this.deps.speakers, { sessionId: review.sessionId }),
      expiresAt: review.createdAt + ANNOUNCEMENT_FRESH_MS, freshness: new DictationFreshness(), itemId: review.id,
    });
  }

  reportPosted(report: ReportItem): void {
    // Only a new chain is announced. A replacement refreshes a pending line through `render`,
    // which reads the chain's latest title, and an already announced chain stays quiet.
    if (report.version !== 1 || !this.categoryOn("report")) return;
    this.enqueue(announcementKey.report(report.rootId), {
      category: "report", kind: "report",
      speaker: resolveSpeaker(this.deps.registry, this.deps.speakers, { sessionId: report.sessionId, taskId: report.taskId }),
      expiresAt: report.createdAt + ANNOUNCEMENT_FRESH_MS, freshness: new DictationFreshness(), itemId: report.rootId,
    });
  }

  private enqueue(eventKey: string, entry: Entry): void {
    if (this.deps.speakers.muted(entry.speaker.sourceKey)) return;
    const job: AnnouncementJob = {
      eventKey,
      priority: "background",
      voice: { engine: "neural", id: entry.speaker.voiceId },
      speaker: entry.speaker.sourceKey,
      speakerName: entry.speaker.name,
      // A question or decision form waits on the operator; a report only tells them something.
      kind: entry.category === "report" ? "update" : "needs-you",
      freshness: entry.freshness,
      valid: () => this.valid(entry),
      render: () => this.render(entry),
      handedOff: () => { entry.handedTopic = this.topic(entry); },
    };
    // The manager claims the event: a second producer call for it is refused there.
    this.deps.speech().open("announcement", "", null, job);
  }

  private topic(entry: Entry): string | null {
    if (entry.handedTopic !== undefined) return entry.handedTopic;
    if (entry.category === "report") return this.latestReport(entry.itemId)?.title ?? null;
    return this.deps.registry.getReview(entry.itemId)?.title ?? null;
  }

  private latestReport(rootId: string): ReportItem | undefined {
    return this.deps.registry.reportsToRead().find(report => report.rootId === rootId && reportToRead(report));
  }

  private render(entry: Entry): string {
    return inboxAnnouncementLine(entry.kind, this.topic(entry), this.deps.config().spokenReplies.privateAnnouncements);
  }

  private valid(entry: Entry): boolean {
    if (!this.categoryOn(entry.category) || this.deps.speakers.muted(entry.speaker.sourceKey)) return false;
    // A line already playing finishes; one still waiting must be fresh (pausing during active dictation).
    if (entry.handedTopic === undefined && !entry.freshness.isFresh(this.deps.now(), entry.expiresAt)) return false;
    if (entry.category === "inbox-question") return this.deps.registry.getReview(entry.itemId)?.status === "pending";
    const report = this.latestReport(entry.itemId);
    return !!report && !this.deps.registry.listReportMutes().some(mute => mute.authorKey === report.author.key);
  }
}
