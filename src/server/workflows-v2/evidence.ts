import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { approvedPath } from "@shared/repository-policy.ts";
import type { SubmittedEvidenceItem, V2EvidenceItem } from "@shared/workflow-v2/requests.ts";
import { WORKFLOW_IMAGE_LIMITS, WORKFLOW_TEXT_EVIDENCE_LIMITS } from "@shared/workflow.ts";
import type { Checkout } from "./checkouts.ts";
import type { V2Files } from "./files.ts";
import {
  WorkflowImageEvidenceError, inspectCheckoutImage, inspectCheckoutTextArtifact, shortenEvidenceText,
} from "./library.ts";
import { planOfItem, type PlanText } from "./plans.ts";
import type { EvidenceRow, RunRow, V2Store } from "./store.ts";

// What a session attaches to its work (plan section 3.2). Copied when it is attached, so changing
// or deleting a file later has no effect. Nothing here refuses a submission: an item that can't be
// kept is reported in the reply, and the rest goes ahead.

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

type Attached = Pick<EvidenceRow, "itemKey" | "kind" | "repoSlot" | "path" | "sha256" | "bytes" | "mime" | "exitCode"> & {
  note: string | null;
};

export class V2Evidence {
  constructor(
    private readonly store: V2Store,
    private readonly files: V2Files,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Keep what a submission attached. `round` is the round it belongs to, or null when it joins the
   * next one. Items are copied first and written together, so a reader never sees half of them.
   */
  async attach(
    bindingId: string,
    items: readonly V2EvidenceItem[],
    checkouts: readonly Checkout[],
  ): Promise<{ reply: SubmittedEvidenceItem[]; write: (round: { runId: string; round: number } | null) => void }> {
    const reply: SubmittedEvidenceItem[] = [];
    const kept: EvidenceRow[] = [];
    for (const item of items) {
      const label = item.command ?? item.path ?? "(no path or command)";
      try {
        const attached = item.command !== undefined ? this.command(item) : await this.file(item, checkouts);
        const caption = (item.caption ?? "").trim();
        const long = caption.length > WORKFLOW_IMAGE_LIMITS.captionChars;
        const { note, ...stored } = attached;
        const at = this.now();
        kept.push({
          ...stored, id: randomUUID(), bindingId, runId: null, round: null,
          caption: caption.slice(0, WORKFLOW_IMAGE_LIMITS.captionChars),
          replacedBy: null, droppedReason: null, createdAt: at, updatedAt: at,
        });
        const notes = [note, long ? "The caption was cut." : null].filter(Boolean).join(" ");
        reply.push({ item: label, attached: true, ...(notes ? { note: notes } : {}) });
      } catch (error) {
        reply.push({ item: label, attached: false, note: reasonOf(error) });
      }
    }
    return {
      reply,
      write: (round) => {
        for (const row of kept) this.insert({ ...row, runId: round?.runId ?? null, round: round?.round ?? null });
        if (round && kept.length > 0) this.fit(bindingId, round.runId);
      },
    };
  }

  /** A saved plan, for the round that is about to start. It is newer than anything else, so it is left out last. */
  attachPlan(bindingId: string, texts: readonly PlanText[]): void {
    const at = this.now();
    for (const { itemKey, label, caption, text } of texts) {
      const data = Buffer.from(text);
      this.insert({
        id: randomUUID(), bindingId, runId: null, round: null, itemKey, kind: "text", caption, repoSlot: null, path: label,
        sha256: this.files.write(data), bytes: data.byteLength, mime: "text/plain", exitCode: null,
        replacedBy: null, droppedReason: null, createdAt: at, updatedAt: at,
      });
    }
  }

  private insert(row: EvidenceRow): void {
    this.store.db.prepare(
      "UPDATE workflow2_evidence SET replaced_by = ?, updated_at = ? WHERE binding_id = ? AND item_key = ? AND replaced_by IS NULL",
    ).run(row.id, row.updatedAt, row.bindingId, row.itemKey);
    this.store.evidence.insert(row);
  }

  /** Everything attached since the last round started belongs to this one. */
  join(bindingId: string, runId: string, round: number): void {
    this.store.db.prepare(
      "UPDATE workflow2_evidence SET run_id = ?, round = ? WHERE binding_id = ? AND run_id IS NULL",
    ).run(runId, round, bindingId);
    this.fit(bindingId, runId);
  }

  /** What judges of a round get: the newest of each item up to that round, earlier runs included. */
  forRound(run: Pick<RunRow, "id" | "bindingId" | "createdAt">, round: number): EvidenceRow[] {
    return this.latest(run, round).filter((row) => row.sha256 !== null && row.droppedReason === null);
  }

  /** The newest of each item, the ones that were left out included. */
  latest(run: Pick<RunRow, "id" | "bindingId" | "createdAt">, round: number): EvidenceRow[] {
    const newest = new Map<string, EvidenceRow>();
    for (const row of this.upTo(run, round)) {
      // Deleted first, so an item attached again moves to the end, where the newest are.
      newest.delete(row.itemKey);
      newest.set(row.itemKey, row);
      // A plan's older revision is over as a whole, also a file the newer one doesn't have.
      const plan = planOfItem(row.itemKey);
      if (plan) for (const key of newest.keys()) if (key.startsWith(plan.plan) && !key.startsWith(plan.revision)) newest.delete(key);
    }
    return [...newest.values()];
  }

  /** The first round of the run whose saved plan is the one this round has. Every round, when there is none. */
  samePlanSince(run: Pick<RunRow, "id" | "bindingId" | "createdAt">, round: number): number {
    const planIn = (at: number): string => this.latest(run, at).map((row) => row.itemKey).filter((key) => planOfItem(key)).sort().join("\n");
    const plan = planIn(round);
    if (!plan) return 1;
    let since = round;
    while (since > 1 && planIn(since - 1) === plan) since -= 1;
    return since;
  }

  private upTo(run: Pick<RunRow, "id" | "bindingId" | "createdAt">, round: number): EvidenceRow[] {
    const runs = new Map(this.store.runs.all("binding_id = ?", run.bindingId).map((row) => [row.id, row]));
    return this.store.evidenceOf(run.bindingId).filter((row) => {
      if (row.runId === null || row.round === null) return false;
      if (row.runId === run.id) return row.round <= round;
      const other = runs.get(row.runId);
      return other !== undefined && other.createdAt < run.createdAt;
    });
  }

  /** Leave out the oldest items once there are too many, or too many bytes, for a judge to get. */
  private fit(bindingId: string, runId: string): void {
    const run = this.store.runs.get(runId);
    if (!run) return;
    const left = { image: { ...budget(WORKFLOW_IMAGE_LIMITS) }, text: { ...budget(WORKFLOW_TEXT_EVIDENCE_LIMITS) } };
    for (const row of this.forRound({ ...run, bindingId }, run.round).reverse()) {
      const room = row.kind === "image" ? left.image : left.text;
      if (room.count > 0 && room.bytes >= row.bytes) {
        room.count -= 1;
        room.bytes -= row.bytes;
        continue;
      }
      this.store.evidence.update(row.id, {
        droppedReason: "Left out to stay within the evidence limit. Newer items went first.", updatedAt: this.now(),
      });
    }
  }

  private command(item: V2EvidenceItem): Attached {
    const command = item.command!.trim();
    if (!command) throw new Refused("The command is empty.");
    const data = Buffer.from(item.output?.trimEnd() || "(no output)");
    const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact;
    const long = data.byteLength > max;
    const text = long ? Buffer.from(shortenEvidenceText(data, data, data.byteLength, max)) : data;
    return {
      itemKey: `command:${command}`, kind: "command", repoSlot: null, path: command,
      sha256: this.files.write(text), bytes: text.byteLength, mime: "text/plain", exitCode: item.exitCode ?? null,
      note: long ? SHORTENED : null,
    };
  }

  private async file(item: V2EvidenceItem, checkouts: readonly Checkout[]): Promise<Attached> {
    if (!item.path) throw new Refused("Give a path, or a command with its output.");
    const { checkout, path } = locate(item.path, item.repo, checkouts);
    if (!approvedPath(path)) throw new Refused("This file is on the secrets deny list.");
    const place = { itemKey: `file:${checkout.slot}:${path}`, repoSlot: checkout.slot, path, exitCode: null };
    if (IMAGE.test(path)) {
      const image = await inspectCheckoutImage(checkout.root, path);
      return { ...place, kind: "image", sha256: this.files.write(image.data), bytes: image.bytes, mime: image.mimeType, note: null };
    }
    const text = await inspectCheckoutTextArtifact(checkout.root, path, { shorten: true });
    const data = Buffer.from(text.content);
    return {
      ...place, kind: "text", sha256: this.files.write(data), bytes: data.byteLength, mime: "text/plain",
      note: text.shortened ? SHORTENED : null,
    };
  }
}

const SHORTENED = `Longer than ${WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact / 1_024} KB, so its middle was left out.`;

/** A reason to leave one item out, written for the session. */
class Refused extends Error {}

function reasonOf(error: unknown): string {
  if (error instanceof Refused || error instanceof WorkflowImageEvidenceError) return error.message;
  return "It couldn't be read.";
}

const budget = (limits: { maxCount: number; maxAggregateBytes: number }) =>
  ({ count: limits.maxCount, bytes: limits.maxAggregateBytes });

function locate(path: string, repo: string | undefined, checkouts: readonly Checkout[]): { checkout: Checkout; path: string } {
  if (!isAbsolute(path)) {
    const checkout = repo ? checkouts.find((item) => item.slot === repo || item.name === repo) : checkouts[0];
    if (!checkout) throw new Refused(`There is no repository ${repo ?? ""} here. Use ${checkouts.map((item) => item.slot).join(" or ")}.`);
    return { checkout, path: inside(resolve(checkout.root, path), checkout.root) ?? outside() };
  }
  for (const checkout of checkouts) {
    const found = inside(path, checkout.root) ?? inside(real(path), real(checkout.root));
    if (found) return { checkout, path: found };
  }
  return outside();
}

function outside(): never {
  throw new Refused("The file is outside this task's checkouts. Copy it into one first.");
}

function inside(path: string, root: string): string | null {
  const found = relative(root, path);
  return !found || found === ".." || found.startsWith(`..${sep}`) || isAbsolute(found) ? null : found.split(sep).join("/");
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
