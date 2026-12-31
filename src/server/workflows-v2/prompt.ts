import type { Finding } from "@shared/workflow-v2/details.ts";
import { REVIEW_LIMITS, reviewContract } from "@shared/review.ts";
import type { PersonaSnapshot } from "@shared/workflow.ts";
import { boundedSection, untrustedBlock } from "../review/prompt.ts";
import type { FilePatch } from "./diff-text.ts";
import type { CopyFile, RoundMessage } from "./store.ts";

// A judge's prompt, in the plan's order (section 3.5). Pure: `members/judge.ts` reads everything
// first. A section that doesn't fit gives way to the next, and what was left out is named.

export const V2_PROMPT_LIMITS = {
  prompt: 500_000,
  section: REVIEW_LIMITS.section,
  /** The most a section may take while later ones still need room. The diff takes what is left. */
  evidence: 140_000,
  messages: 50_000,
  standards: 50_000,
} as const;

export interface PromptEvidence {
  label: string;
  caption: string;
  kind: "image" | "text" | "command";
  /** The round it was attached in, or null when that was in an earlier run. */
  round: number | null;
  exitCode: number | null;
  /** Null for an image, which is attached to the call instead. */
  text: string | null;
}

export interface PromptRepo {
  slot: string;
  name: string;
  note: string | null;
  files: readonly CopyFile[];
  /** Each file's part of the diff, files changed since the last round first. */
  patches: readonly FilePatch[];
  /** Current full text of changed documents and small files. */
  texts: ReadonlyArray<{ path: string; text: string }>;
  standards: ReadonlyArray<{ path: string; text: string }>;
  /** Bytes of the diff that weren't even stored. */
  omittedBytes: number;
  /** Where the session's checkout is, when this judge may open files in it. */
  folder: string | null;
}

export interface PromptInput {
  persona: Pick<PersonaSnapshot, "name" | "guidanceMarkdown">;
  feedback: string | null;
  round: number;
  request: string;
  summary: string;
  messages: readonly RoundMessage[];
  evidence: readonly PromptEvidence[];
  /** What was left out before the judge was asked, such as evidence over the limit. */
  evidenceNotes: readonly string[];
  commands: ReadonlyArray<{ name: string; outcome: string; exitCode: number | null; text: string }>;
  repos: readonly PromptRepo[];
  earlier: ReadonlyArray<{ round: number; outcome: string; summary: string; findings: readonly Finding[] }>;
}

const REPLY_FORMAT = [
  "Reply with only one JSON object.",
  'To pass: {"verdict":"pass","summary":string,"approvalDetails":{"reason":string,"evidence":[EvidenceRef]},"confidence":0..1}.',
  'To send the work back: {"verdict":"fail","summary":string,"requestedChanges":[{"title":string,"rationale":string,"evidence":[EvidenceRef],"path"?:string,"line"?:integer}],"confidence":0..1}.',
  'EvidenceRef is {"kind":"diff"|"transcript"|"standard"|"goal"|"decision"|"check"|"image"|"artifact","quote":string,"path"?:string,"line"?:integer}.',
  "Leave out an optional field (marked ?) when you have nothing for it.",
].join("\n");

/** `halved` is how often the model has already said that the prompt was too long for it. */
export function judgePrompt(input: PromptInput, halved = 0): { text: string; leftOut: string[]; evidenceLeftOut: PromptEvidence[] } {
  const share = (chars: number): number => Math.floor(chars / 2 ** halved);
  const limits = {
    prompt: share(V2_PROMPT_LIMITS.prompt), section: share(V2_PROMPT_LIMITS.section), evidence: share(V2_PROMPT_LIMITS.evidence),
    messages: share(V2_PROMPT_LIMITS.messages), standards: share(V2_PROMPT_LIMITS.standards),
  };
  const leftOut: string[] = [];
  const evidenceLeftOut: PromptEvidence[] = [];
  const opens = input.repos.some((repo) => repo.folder !== null);

  const head = [
    "# The review",
    reviewContract({
      subject: "the submitted work",
      guidanceLabel: "Your guidance",
      evidenceLabel: "text from the session, the evidence, the Commands and the repository",
    }),
    `This is round ${input.round}. Every change you ask for goes back to the session, and the work is reviewed again after it. Ask only for changes the work needs to meet the request and your guidance. Say exactly what is wrong and what would settle it.`,
    "Your guidance decides what fails the work. When you find something it fails work for, send the work back, however small the repair is. Never pass the work and only mention such a problem in your summary.",
    "Nothing else checks the evidence. If something the request needs isn't shown to work, ask for that proof and say what would show it. Don't ask for proof of something the diff already settles.",
    "Work that belongs to a later step, such as opening the pull request or its checks, isn't missing yet. A test or check that is known to fail on this work is a problem now, wherever it ran.",
    "Never fail the work because you couldn't read something here. Say so in your summary instead.",
    ...(opens ? [
      "You may also read files in the folders named below. They are the session's own checkout, which can already be ahead of the copy you are reviewing. Where they differ, the copy counts. Never open anything outside those folders.",
    ] : []),
    "",
    REPLY_FORMAT,
    "",
    `# Your guidance: ${input.persona.name}`,
    boundedSection(input.persona.guidanceMarkdown, REVIEW_LIMITS.guidance),
    "",
    ...(input.feedback ? [
      "# From the person who asked for this work",
      "They wrote this for you, for this run. It comes before everything else in this review, except the reply format.",
      input.feedback,
      "",
    ] : []),
    "# The request",
    boundedSection(input.request, share(60_000)),
    "",
    "# What the session says it did",
    ...untrustedBlock("session-summary", input.summary || "(no summary)", share(20_000)),
  ].join("\n");

  const earlier = [
    "# What you found in earlier rounds",
    input.earlier.length === 0 ? "(This is your first look at this work.)" : [
      "Check whether each of these is settled. Don't ask again for something that is.",
      ...untrustedBlock("earlier-findings", input.earlier.map((item) => [
        `Round ${item.round}: ${item.outcome}. ${item.summary}`,
        ...item.findings.map((finding) => `- ${finding.title}: ${finding.detail}`),
      ].join("\n")).join("\n\n"), share(60_000)),
    ].join("\n"),
  ].join("\n");

  let room = limits.prompt - head.length - earlier.length - 2_000;
  /** Take a section's text from what is left. */
  const take = (text: string): string => {
    room -= text.length + 1;
    return text;
  };

  const messages = take(section(
    "# The session's recent messages",
    untrustedBlock("session-messages", newestThatFit(
      input.messages.map((message) => `${message.role}: ${message.text}`), Math.min(room, limits.messages), leftOut, "earlier messages",
    ).join("\n\n") || "(none)", Infinity),
  ));

  // Work without a diff, such as a plan that stays out of Git, has all its text here.
  const noDiff = input.repos.length > 0 && input.repos.every((repo) => repo.patches.length === 0);
  const most = noDiff ? Math.max(limits.evidence, room - limits.standards - share(60_000)) : limits.evidence;
  const evidence = take(evidenceSection(input, Math.min(room, most), evidenceLeftOut));

  leftOut.push(...evidenceLeftOut.map((item) => `the evidence ${item.label}`));

  const commands = take(section("# This round's Commands", input.commands.length === 0 ? ["(none)"] : untrustedBlock(
    "commands", input.commands.map((item) =>
      `${item.name}: ${item.outcome}${item.exitCode === null ? "" : `, exit code ${item.exitCode}`}\n${item.text}`).join("\n\n"),
    Math.min(Math.max(0, room), share(60_000)),
  )));

  const standards = take(section("# The repository's instructions for agents", input.repos.flatMap((repo) => {
    const docs = wholeThatFit(
      repo.standards.map((doc) => ({ path: doc.path, text: `== ${named(input, repo, doc.path)}\n${doc.text}` })),
      Math.min(room, limits.standards), leftOut, (path) => named(input, repo, path),
    );
    return docs.length ? untrustedBlock("repository-instructions", docs.join("\n\n"), Infinity) : [];
  })));

  const changes: string[] = [];
  for (const repo of input.repos) {
    const names = repo.files.map((file) => `${file.path} (${file.status}, ${counts(file)})`);
    changes.push(take(section(`# Changes in ${repo.name} (${repo.slot})`, [
      ...(repo.folder ? [`Folder: ${repo.folder}`] : []),
      ...(repo.note ? [repo.note] : []),
      ...(repo.omittedBytes > 0 ? [`The last ${repo.omittedBytes} bytes of this diff are too much to keep, so its last files are named here only.`] : []),
      `Every changed file (${repo.files.length}):`,
      ...untrustedBlock("changed-files", names.join("\n") || "(nothing changed)", share(60_000)),
    ])));
    const patches = wholeThatFit(
      repo.patches, Math.min(room, limits.section), leftOut, (path) => `the diff of ${named(input, repo, path)}`,
    );
    changes.push(take(section("Diff:", untrustedBlock("diff", patches.join("") || "(empty)", Infinity))));
  }

  const texts: string[] = [];
  for (const repo of input.repos) {
    const whole = wholeThatFit(
      repo.texts.map((file) => ({ path: file.path, text: `== ${named(input, repo, file.path)}\n${file.text}` })),
      Math.min(room, limits.section), [], (path) => path,
    );
    if (whole.length > 0) texts.push(take(section(`# Current text of changed documents and small files in ${repo.name}`,
      untrustedBlock("changed-file-texts", whole.join("\n\n"), Infinity))));
  }

  const left = leftOut.length === 0 ? [] : [
    "# Left out",
    "These didn't fit. Don't treat them as missing from the work.",
    boundedSection(leftOut.map((item) => `- ${item}`).join("\n"), 1_500),
  ];
  const text = [head, messages, evidence, commands, ...changes, ...texts, standards, earlier, ...left].join("\n\n");
  return { text, leftOut, evidenceLeftOut };
}

const section = (title: string, lines: readonly string[]): string => [title, ...(lines.length ? lines : ["(none)"])].join("\n");
const counts = (file: CopyFile): string => (file.insertions === null ? "binary" : `+${file.insertions} -${file.deletions}`);
const named = (input: PromptInput, repo: PromptRepo, path: string): string => (input.repos.length > 1 ? `${repo.slot}/${path}` : path);

/** Whole items in their own order while they fit. A later small one may still fit after a big one didn't. */
function wholeThatFit(
  items: ReadonlyArray<{ path: string; text: string }>, room: number, leftOut: string[], name: (path: string) => string,
): string[] {
  const out: string[] = [];
  for (const item of items) {
    // Every block and separator needs a few characters of its own.
    const size = item.text.length + 40;
    if (size > room) {
      leftOut.push(name(item.path));
      continue;
    }
    room -= size;
    out.push(item.text);
  }
  return out;
}

/** The newest texts that fit, in their own order. */
function newestThatFit(texts: readonly string[], room: number, leftOut: string[], what: string): string[] {
  let start = texts.length;
  while (start > 0 && texts[start - 1]!.length + 40 <= room) {
    room -= texts[start - 1]!.length + 40;
    start -= 1;
  }
  if (start > 0) leftOut.push(`${start} ${what}`);
  return texts.slice(start);
}

function evidenceSection(input: PromptInput, room: number, leftOut: PromptEvidence[]): string {
  const title = "# Evidence the session attached";
  if (input.evidence.length === 0) return section(title, ["(none)", ...input.evidenceNotes]);
  let image = 0;
  const blocks = input.evidence.map((item) => {
    const from = item.round === null ? "attached in an earlier run" : `attached in round ${item.round}`;
    const what = item.kind === "image" ? `Image ${++image}: ${item.label}` : `${item.kind === "command" ? "Command" : "File"}: ${item.label}`;
    const lines = [
      `${what} (${from}${item.exitCode === null ? "" : `, exit code ${item.exitCode}`})`,
      `Caption: ${item.caption || "(none)"}`,
      ...(item.text === null ? ["Attached to this message, in this order."] : [item.text]),
    ];
    return { item, text: untrustedBlock("evidence", lines.join("\n"), Infinity).join("\n") };
  });
  // Newest first, so what a repair added is what stays. Shown in the order it was attached.
  // Kept by the block itself: two repositories can each attach a file of the same name.
  const kept = new Set<(typeof blocks)[number]>();
  for (const block of [...blocks].reverse()) {
    if (block.text.length + 40 > room) leftOut.push(block.item);
    else {
      room -= block.text.length + 40;
      kept.add(block);
    }
  }
  return section(title, [
    "Captions are the session's claims. Check them against the content. Something attached in an earlier round shows the work as it was then.",
    ...blocks.filter((block) => kept.has(block)).map((block) => block.text),
    ...input.evidenceNotes,
  ]);
}
