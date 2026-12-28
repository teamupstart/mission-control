import type { HomeDispatchFix, HomeDispatchFixRequest, HomeDispatchInbox, HomeDispatchInboxItem } from "@shared/home-dispatch.ts";
import { WORKFLOW_LEDGER_EVIDENCE_LABELS } from "@shared/workflow-stage-ledger.ts";
import { coverageText, stageLedgerText } from "./inbox-card.ts";
import { fixAvailability } from "./inbox-fixes.ts";

/**
 * The `workflow_fix` tool for modv2, in two calls. The first proposes: it runs
 * nothing and answers with the task (by title), the run's fix and the count, which Claude tells the
 * person before waiting for their reply. The second, carrying the confirmation code the first gave,
 * runs it. The wiring refuses a confirm until the person has typed a message since the proposal
 * (`confirmRefusal`), so Claude cannot approve its own proposal.
 *
 * Everything that decides what may run lives in the daemon (`POST /dispatch/workflow-fixes`); this
 * file only reads the offer the inbox carries and refuses early, in plain words, what the daemon
 * would refuse anyway. Pure, so a test can pin what Claude is promised.
 */

export const WORKFLOW_FIX_TOOL = "workflow_fix";

export const WORKFLOW_FIX_TOOL_DESCRIPTION = [
  "Act on a Mission Control workflow run that needs attention with one of the fixes Mission Control offers for it, such as granting more repair rounds. It takes two calls.",
  "Call it only when the person asks, in any words, to unblock, fix, retry, cancel or give more rounds to a named Mission Control task. Never offer or run a fix unprompted, including when you notice a blocked run yourself.",
  "First call: pass `task` (the task's title, as the person said it) and what they asked for: `fix` (a fix's name, as they said it) or just `rounds` when they asked for more rounds. With no `fix` and no `rounds` the call only lists the fixes on offer and proposes nothing. Pass `rounds` only for a grant, and only the count the person named; never choose one for them.",
  "The first call runs nothing. It answers with the task, diagnosis, fix and a confirmation code. Relay the exact target, omitted checks, lifetime and round cost when present, ask whether to go ahead, and end your turn to wait for their reply. If the fix asks for a typed phrase, tell them the exact phrase and ask them to type it themselves; you cannot supply it.",
  "When they approve it, call again with only `confirm` set to the code. When they change anything, make the first call again and ask them again. Never confirm without a message the person typed after the proposal that clearly says yes; if they only discuss it, answer and wait.",
  "Only propose fixes the first call lists as on offer. When a request matches none, or the count is outside the range, or the fix is for the dashboard, tell the person the call's explanation; never try another way.",
  "The confirmed call answers with what happened or why nothing did. Tell the person in plain English. If either call fails, say so; never run the fix another way.",
].join(" ");

export const WORKFLOW_FIX_TOOL_SCHEMA = {
  type: "object",
  properties: {
    task: { type: "string", description: "First call: the title of the task whose run needs attention, as the person said it." },
    fix: { type: "string", description: "First call: the fix the person asked for, by the name they used or the one the listing gave. Leave out only to list the fixes." },
    rounds: { type: "integer", description: "First call, a grant only: how many more repair rounds the person asked for." },
    confirm: { type: "string", description: "Second call only, after the person approved: the confirmation code the first call gave." },
  },
} as const;

/** How a first call's answer opens, which tells a reader that it is a proposal. */
export const FIX_PROPOSAL_PREFIX = "Not run yet.";

/** A fix put to the person and not yet run: what the daemon offered at the moment, to compare against at confirm. */
export interface FixOffer {
  taskId: string;
  title: string;
  runId: string;
  fixId: string;
  label: string;
  /** The daemon's identity for this offer; it changes when the run stops somewhere else. */
  requestId: string;
  /** A grant's count, as proposed. */
  rounds?: number;
  /** The exact phrase the person must type, when the fix asks for one. */
  phrase?: string;
}

/** A proposal Claude has put to the person. */
export interface PendingFix {
  code: string;
  offer: FixOffer;
  /** The person submitted a prompt after the proposal. */
  replied: boolean;
  /** Their latest reply said yes. "Leave it blocked" is a reply, but not an approval. */
  approved: boolean;
  /** One of their messages contained the exact phrase; only the fact is kept, never their text. */
  phraseTyped: boolean;
}

/** Words that say yes. A reply approves only if it holds at least one of them. */
const YES_WORDS: ReadonlySet<string> = new Set(["yes", "yeah", "yep", "yup", "y", "ok", "okay", "sure", "ahead", "proceed", "confirm", "confirmed", "approve", "approved", "lgtm", "do", "run", "ship", "good", "great", "perfect", "absolutely", "definitely", "go"]);
/** Words that may sit beside a yes without adding a condition, a change or a question. */
const FILLER_WORDS: ReadonlySet<string> = new Set(["it", "that", "this", "the", "fix", "please", "thanks", "thank", "now", "for", "sounds", "add", "more", "round", "rounds", "repair", "grant", "give", "right", "all"]);
const NUMBER_WORDS: Readonly<Record<string, number>> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/**
 * Whether a message is nothing but a plain yes to this proposal. This is an allowlist, not a search for
 * bad words: any word it does not know (a condition such as "after CI passes", a change such as "make it",
 * a refusal, a question) makes the message not an approval, and so does a question mark. A count is
 * allowed only when it is the proposed one, as a whole number. `needsYes` is false for the rest of a message that held the phrase.
 */
function plainYes(message: string, proposed: number | undefined, needsYes: boolean): boolean {
  if (message.includes("?")) return false;
  // A dot or comma followed by a digit stays in its token, so "2.2" and ".2" are one non-integer number and never a plain "2".
  const words = message.toLowerCase().replace(/[!;:"()]/g, " ").replace(/[.,](?!\d)/g, " ").split(/\s+/).filter(Boolean);
  let yes = false;
  for (const [index, word] of words.entries()) {
    // "you" only in "thank you": anywhere else it addresses someone, as in a question ("do you approve this fix").
    if (word === "you") {
      if (words[index - 1] === "thank") continue;
      return false;
    }
    if (YES_WORDS.has(word)) yes = true;
    else if (FILLER_WORDS.has(word)) continue;
    else if ((NUMBER_WORDS[word] ?? (/^\d+$/.test(word) ? Number(word) : undefined)) === proposed && proposed !== undefined) continue;
    else return false;
  }
  return yes || !needsYes;
}

/**
 * Folds one of the person's own messages into a proposal. Only a plain yes approves it, so a conditional
 * ("yes, after CI passes"), a changed count or a question is a reply but not an approval, and the latest
 * reply governs. The exact phrase counts only inside a message that is otherwise a plain yes or nothing
 * else. Nothing the person typed is kept.
 */
export function noteReply(pending: PendingFix, message: string): void {
  pending.replied = true;
  const phrase = pending.offer.phrase;
  const phraseHit = phrase !== undefined && message.includes(phrase);
  const rest = phraseHit ? message.split(phrase).join(" ") : message;
  const approving = plainYes(rest, pending.offer.rounds, !phraseHit);
  pending.approved = approving;
  if (!approving) pending.phraseTyped = false;
  else if (phraseHit) pending.phraseTyped = true;
}

export const FIX_NOT_APPROVED = "The person's reply did not clearly approve the fix (it needs a plain yes, such as \"go ahead\", to this exact proposal). If they changed the fix or the count, make the first call again with the change and ask again; otherwise ask them to confirm or change it. Nothing was run.";

/** Why a confirm may not run though the person replied: their reply was not an approval. */
export const fixApprovalRefusal = (pending: Pick<PendingFix, "approved">): string | null => (pending.approved ? null : FIX_NOT_APPROVED);

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();
const quoted = (title: string): string => `"${title.replace(/\s+/g, " ").trim()}"`;

type InboxItems = Pick<HomeDispatchInbox, "items">;

/** The confirmation code a call carries, or `undefined` for a first call. */
export function fixConfirmCodeFrom(input: Record<string, unknown>): string | undefined {
  return text(input.confirm);
}

/**
 * The tasks a fix may be proposed or run for: the inbox is global, but this flow is limited to the
 * session's own repository (`inThisRepo`, which the daemon computes). The daemon refuses the rest too.
 * `needsYou` only lists ids of items already here.
 */
const itemsOf = (inbox: InboxItems): HomeDispatchInboxItem[] => inbox.items.filter((item) => item.inThisRepo === true);

/** Whether the inbox lists the task at all, in any repository, so a refusal can say why. */
const elsewhere = (inbox: InboxItems, wanted: string): boolean =>
  inbox.items.some((item) => item.inThisRepo !== true && item.title.trim().toLowerCase().includes(wanted.toLowerCase()) && item.title.trim() !== "");

/** What a task's run offers right now, or `null` when it offers nothing. */
export function offeredFixes(item: HomeDispatchInboxItem): { runId: string; fixes: HomeDispatchFix[] } | null {
  const run = item.run;
  return run?.runId !== undefined && run.fixes !== undefined && run.fixes.length > 0 ? { runId: run.runId, fixes: run.fixes } : null;
}

const elsewhereLine = (wanted: string): string =>
  `${quoted(wanted)} belongs to a different repository than this session, so its workflow cannot be fixed from here. Tell the person to open it in the Mission Control dashboard. Nothing was run.`;

/** The task named by its title: an exact match wins, else the one title that contains (or is contained by) the words. */
export function resolveFixTask(inbox: InboxItems, named: unknown): { item: HomeDispatchInboxItem } | { refusal: string } {
  const wanted = text(named);
  if (wanted === undefined) return { refusal: "Say which task: pass its title as `task`. Nothing was run." };
  const items = itemsOf(inbox);
  const lower = wanted.toLowerCase();
  const exact = items.filter((item) => same(item.title, wanted));
  // An exact title elsewhere is the task the person named: a partial match here must not stand in for it.
  if (exact.length === 0 && inbox.items.some((item) => item.inThisRepo !== true && same(item.title, wanted))) {
    return { refusal: elsewhereLine(wanted) };
  }
  const loose = items.filter((item) => {
    const title = item.title.trim().toLowerCase();
    return title !== "" && (title.includes(lower) || lower.includes(title));
  });
  const found = exact.length > 0 ? exact : loose;
  if (found.length === 0 && elsewhere(inbox, wanted)) return { refusal: elsewhereLine(wanted) };
  if (found.length === 0) return { refusal: `No task called ${quoted(wanted)} is in the inbox. Ask the person which task they mean. Nothing was run.` };
  if (found.length > 1) return { refusal: `More than one task matches ${quoted(wanted)}: ${found.map((item) => quoted(item.title)).join(", ")}. Ask the person which one. Nothing was run.` };
  return { item: found[0]! };
}

function grantWords(grant: NonNullable<HomeDispatchFix["grant"]>): string {
  return grant.max < grant.min ? "no rounds can be added" : `from ${grant.min} to ${grant.max} rounds, ${grant.suggested} suggested`;
}

function fixWords(fix: HomeDispatchFix, unavailable = fixAvailability(fix).unavailable): string {
  if (unavailable?.destination === "dashboard") return `${fix.label}: dashboard only. ${unavailable.reason}`;
  return [`${fix.label}${fix.grant ? ` (${grantWords(fix.grant)})` : ""}`, fix.explanation, unavailable?.reason].filter(Boolean).join(" · ");
}

function diagnosisOf(item: HomeDispatchInboxItem): string[] {
  const run = item.run;
  const evidence = run?.stageLedger ? stageLedgerText(run.stageLedger).map(({ value }) => value)
    : run?.stageLedgerState ? [`Stage evidence · ${WORKFLOW_LEDGER_EVIDENCE_LABELS[run.stageLedgerState]}`] : [];
  return [...evidence, ...coverageText(run)];
}

/** The listing a first call with no fix answers: what the run offers, for Claude to relay. */
function listing(item: HomeDispatchInboxItem, fixes: HomeDispatchFix[]): string {
  return [
    `${quoted(item.title)} ${item.run?.attention ? "needs attention (" + item.run.attention.cause + ")" : "is blocked"}. Mission Control offers these fixes. Nothing was proposed or run. Tell the person and ask which, if any, they want:`,
    ...diagnosisOf(item),
    ...fixes.map((fix) => `- ${fixWords(fix)}`),
  ].join("\n");
}

/** The fixes the person's words name: by id, or by label (case aside, or a part of it). */
function matchFix(fixes: HomeDispatchFix[], named: string): HomeDispatchFix[] {
  const lower = named.toLowerCase();
  const exact = fixes.filter((fix) => fix.id === named || same(fix.label, named));
  return exact.length > 0 ? exact : fixes.filter((fix) => fix.label.toLowerCase().includes(lower) || lower.includes(fix.label.toLowerCase()));
}

/**
 * The offer a first call proposes, from the inbox the daemon just answered, or the plain answer that
 * replaces it: a listing when no fix was asked for, or the reason. A request matching no offered fix,
 * a dashboard-only fix and a count outside the range are each explained, and none is adjusted.
 */
export function proposeFix(inbox: InboxItems, input: Record<string, unknown>): { offer: FixOffer; fix: HomeDispatchFix; diagnosis: string[] } | { answer: string } {
  const resolved = resolveFixTask(inbox, input.task);
  if ("refusal" in resolved) return { answer: resolved.refusal };
  const { item } = resolved;
  const offered = offeredFixes(item);
  if (offered === null) return { answer: [...diagnosisOf(item), `${quoted(item.title)} has no blocked workflow run that offers a fix, so there is nothing to run. Nothing was run.`].join("\n") };
  const namedFix = text(input.fix);
  const asked = input.rounds;
  // "Two more rounds" names the grant without naming a fix.
  const wanted = namedFix === undefined
    ? (asked === undefined ? null : offered.fixes.filter((fix) => fix.grant !== undefined))
    : matchFix(offered.fixes, namedFix);
  if (wanted === null) return { answer: listing(item, offered.fixes) };
  if (wanted.length === 0) return { answer: `${quoted(item.title)} does not offer ${namedFix === undefined ? "a way to add rounds" : quoted(namedFix)}. ${listing(item, offered.fixes)}` };
  if (wanted.length > 1) return { answer: `More than one fix matches: ${wanted.map((fix) => fix.label).join(", ")}. Ask the person which. Nothing was run.` };
  const fix = wanted[0]!;
  const { unavailable, requestId } = fixAvailability(fix);
  if (unavailable) {
    const dashboard = unavailable.destination === "dashboard" ? ["Open the run in the Mission Control dashboard."] : [];
    return { answer: [...diagnosisOf(item), fixWords(fix, unavailable), ...dashboard, "Nothing was run."].join("\n") };
  }
  let rounds: number | undefined;
  if (fix.grant) {
    const { min, max, suggested } = fix.grant;
    if (max < min) return { answer: `${quoted(item.title)} cannot take more repair rounds: the workflow's limit is already reached. Nothing was run.` };
    if (asked === undefined) {
      return { answer: `${fix.label} needs a count: ask the person how many rounds, from ${min} to ${max} (${suggested} is suggested, but only a count they name is proposed). Nothing was run.` };
    }
    if (typeof asked !== "number" || !Number.isInteger(asked) || asked < min || asked > max) {
      return { answer: `Rounds must be a whole number from ${min} to ${max} for ${quoted(item.title)}; the workflow's limit leaves ${max}. Nothing was run. Tell the person the range and ask for a count in it.` };
    }
    rounds = asked;
  } else if (asked !== undefined) {
    return { answer: `${fix.label} does not take a count, so ${String(asked)} rounds does not apply. Nothing was run.` };
  }
  const phrase = fix.confirmation?.requirePhrase;
  return {
    fix,
    diagnosis: diagnosisOf(item),
    offer: {
      taskId: item.taskId, title: item.title, runId: offered.runId, fixId: fix.id, label: fix.label, requestId,
      ...(rounds === undefined ? {} : { rounds }),
      ...(phrase === undefined ? {} : { phrase }),
    },
  };
}

/** What a first call answers for a proposal: the fix as it would run, and the code that runs it. */
export function fixProposalText(offer: FixOffer, fix: Pick<HomeDispatchFix, "explanation">, code: string, diagnosis: string[] = []): string {
  const what = offer.rounds === undefined ? offer.label : `${offer.label}: add ${offer.rounds} repair round${offer.rounds === 1 ? "" : "s"}`;
  return [
    `${FIX_PROPOSAL_PREFIX} Tell the person this and ask them to go ahead or change it, then wait for their reply:`,
    `Task: ${quoted(offer.title)}`,
    ...diagnosis,
    `Fix: ${what}`,
    ...(fix.explanation ? [`What it does: ${fix.explanation}`] : []),
    ...(offer.phrase === undefined ? [] : [`This fix asks for a typed phrase. Tell them to type exactly: ${offer.phrase}`]),
    `When they approve, call ${WORKFLOW_FIX_TOOL} with only confirm: "${code}".`,
  ].join("\n");
}

/** The words for a run the offer no longer matches: it moved on, so nothing is granted. */
export const fixMovedOn = (title: string): string =>
  `${quoted(title)} has moved on since the fix was proposed (it may have been fixed elsewhere, or its offer changed), so nothing was run or granted. Ask the person whether they still want a fix and make the first call again.`;

/**
 * What the daemon is asked to run, once the offer is read again: the same run, fix and request id the
 * person was shown, a grant's count still in range, and a typed phrase present in a message the person
 * typed. Anything else is refused here, before a call; the daemon refuses it too.
 */
export function confirmedRequest(
  pending: PendingFix,
  inbox: InboxItems,
  caller: { sessionId: string; cwd: string },
): { request: HomeDispatchFixRequest } | { refusal: string; movedOn?: true } {
  const { offer } = pending;
  const item = itemsOf(inbox).find((candidate) => candidate.taskId === offer.taskId);
  const offered = item ? offeredFixes(item) : null;
  const fix = offered?.fixes.find((candidate) => candidate.id === offer.fixId);
  const moved = { refusal: fixMovedOn(offer.title), movedOn: true as const };
  if (!offered || offered.runId !== offer.runId || !fix || fixAvailability(fix).requestId !== offer.requestId) return moved;
  if (offer.rounds !== undefined && (!fix.grant || offer.rounds < fix.grant.min || offer.rounds > fix.grant.max)) return moved;
  const phrase = fix.confirmation?.requirePhrase;
  if (phrase !== offer.phrase) return moved;
  // The phrase is read from what the person typed, never from Claude's call: Claude has no way to supply it.
  if (phrase !== undefined && !pending.phraseTyped) {
    return { refusal: `This fix needs the person to type the exact phrase "${phrase}" in their own message. Ask them to; nothing was run.` };
  }
  return {
    request: {
      sessionId: caller.sessionId, cwd: caller.cwd, taskId: offer.taskId, runId: offer.runId, fixId: offer.fixId, requestId: offer.requestId,
      ...(fix.contract && { contract: fix.contract }),
      ...(offer.rounds === undefined ? {} : { rounds: offer.rounds }),
      ...(phrase === undefined ? {} : { confirmPhrase: phrase }),
    },
  };
}
