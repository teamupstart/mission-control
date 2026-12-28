import { realpath } from "node:fs/promises";
import path from "node:path";
import {
  applyGuidanceDecisionChanges, diffGuidanceReleases, GUIDANCE_CHOICES_NOT_APPLIED_NOTICE, GUIDANCE_DECISIONS_PATH,
  GUIDANCE_NOT_CONFIGURED_MESSAGE, GUIDANCE_SETUP_PAGE_NODES, guidanceEvidenceBytes, reviewableRows,
  type GuidanceCatalogRelease, type GuidanceEvidence,
  type GuidanceReleaseDiff, type GuidanceSetupNode, type GuidanceSetupReadInput, type GuidanceSetupReadReply,
  type GuidanceSetupSaveInput, type GuidanceSetupSaveReply,
} from "@shared/guidance-matching.ts";
import { SHAPING_PROTOCOL, type ShapingRequest } from "@shared/shaping.ts";
import { SHIP_TASK_KIND } from "@shared/types.ts";
import { getShapingConfig } from "../index.ts";
import { runScope } from "../engine.ts";
import { callMcpTool } from "../transports/mcp.ts";
import type { TransportContext } from "../transports/types.ts";
import { collectGuidanceEvidence } from "../guidance-evidence/collector.ts";
import { discoverCatalog, readCatalogRelease, type CatalogFailure, type CatalogToolCall } from "./catalog.ts";
import { readDecisions, writeDecisions, type DecisionsRead } from "./decisions-store.ts";
import { optedInSelector, type OptedInSelector } from "./selector.ts";

/**
 * The two entry points setup reaches the catalog through: a read-only one, and a save. Both take
 * the checkout the session was issued, never a path. The skill never calls a catalog server, and
 * never writes the decisions file itself.
 *
 * Gate order, so that with the feature off nothing else happens: the two switches and the
 * selector's opt-in are read first. Without an opted-in selector the answer is one plain sentence
 * and carries nothing else: no inventory, no connection, no file read.
 */

/** The whole read, or the save's catalog read, must end within this. */
export const GUIDANCE_SETUP_DEADLINE_MS = 30_000;

export interface SetupCheckout {
  /** The checkout the session was issued. */
  checkout: string;
  /** The repository's name, as shapers name it. */
  repository: string;
  /** The session's agent and task, which a header reference such as `{caller.agent}` resolves to, as at dispatch. */
  caller?: { agent: string | null; conversation: string | null };
}

export interface SetupEntryDeps {
  /** Replaces the opted-in lookup, for tests. */
  selector?: OptedInSelector;
  /** Replaces the catalog connection, for tests. */
  call?: CatalogToolCall;
  /** Replaces the evidence collector, for tests. */
  collect?: typeof collectGuidanceEvidence;
  /** Aborts the whole call. */
  signal?: AbortSignal;
}

/** Why a read or save failed unexpectedly, in the daemon's log only. Never the package, the decisions or any repository text. */
export function logFailure(what: string, error: unknown): void {
  console.warn(`[guidance-setup] ${what} failed unexpectedly: ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "not an error"}`);
}

const NOT_CONFIGURED: GuidanceSetupReadReply = { configured: false, message: GUIDANCE_NOT_CONFIGURED_MESSAGE };

function ambiguousMessage(ids: readonly string[]): string {
  return `More than one task shaper has opted in to guidance matching (${ids.join(", ")}), so none is used. Switch all but one off. ${GUIDANCE_NOT_CONFIGURED_MESSAGE}`;
}

/** A connection to the opted-in selector's server that reads a catalog and nothing else. */
function catalogConnection(selector: Extract<OptedInSelector, { kind: "one" }>, target: SetupCheckout, signal: AbortSignal): { call: CatalogToolCall; close(): void } {
  const config = getShapingConfig();
  const scope = runScope();
  const started = Date.now();
  const deadline = started + GUIDANCE_SETUP_DEADLINE_MS;
  const shaper = selector.resolved.shaper;
  const request: ShapingRequest = {
    protocol: SHAPING_PROTOCOL, stage: "select", task: "", repo: { name: target.repository },
    context: {
      taskId: null, title: "", kind: SHIP_TASK_KIND, harness: null, runtime: null, afterWork: null, labels: [], priority: null,
      repositories: [], target: "repo-01", caller: { user: config.caller.user || null, agent: target.caller?.agent ?? null, conversation: target.caller?.conversation ?? null },
    },
    limits: { maxBytes: 1, deadlineMs: GUIDANCE_SETUP_DEADLINE_MS },
  };
  const call: CatalogToolCall = (tool, args) => {
    const remaining = deadline - Date.now();
    const timeoutMs = Math.max(1, Math.min(shaper.timeoutMs ?? config.limits.timeoutMs, remaining));
    const ctx: TransportContext = { deadline, timeoutMs, signal, scope, root: selector.resolved.root, trace: null, workUnitId: null };
    return callMcpTool(request, shaper, ctx, tool, args);
  };
  return { call, close: () => scope.close() };
}

function unavailableReply(repository: string, failure: CatalogFailure): GuidanceSetupReadReply {
  return { configured: true, available: false, repository, kind: failure.kind, reason: failure.reason };
}

/** What `evidence.leaves` says. It is the same sentence whatever the package holds. */
const EVIDENCE_LEAVES = "This package is what Mission Control would send to the configured guidance server so it can score this repository. Nothing in it is sent during setup. It holds no file contents beyond a short AGENTS.md excerpt and the reviewed description, and no URLs, contacts, secrets or absolute paths.";

export async function guidanceSetupRead(checkout: SetupCheckout, input: GuidanceSetupReadInput, deps: SetupEntryDeps = {}): Promise<GuidanceSetupReadReply> {
  const selector = deps.selector ?? await optedInSelector(checkout.repository);
  if (selector.kind === "ambiguous") return { configured: false, message: ambiguousMessage(selector.ids) };
  if (selector.kind !== "one") return NOT_CONFIGURED;

  const signal = AbortSignal.any([...(deps.signal ? [deps.signal] : []), AbortSignal.timeout(GUIDANCE_SETUP_DEADLINE_MS)]);
  const connection = deps.call ? { call: deps.call, close() {} } : catalogConnection(selector, checkout, signal);
  try {
    // Every file read below is confined to the checkout's real path, so a link in the path itself is resolved once, here.
    const root = await realpath(checkout.checkout);
    if (input.page > 1 && input.release === undefined) {
      return { configured: true, available: false, repository: checkout.repository, kind: "invalid-input", reason: "A page after the first names the release that page 1 reported, so every page comes from one release." };
    }
    const discovered = await discoverCatalog(connection.call, selector.setting);
    if (!discovered.ok) return unavailableReply(checkout.repository, discovered);
    let decisions = await readDecisions(root, signal);
    // Another catalog's answers are never shown as this catalog's, and its description never reaches the evidence.
    if (decisions.state === "valid" && decisions.file.catalog !== discovered.discovery.catalog) {
      decisions = {
        state: "invalid", digest: decisions.digest, kind: "invalid",
        reason: `The decisions file belongs to catalog "${decisions.file.catalog}", not "${discovered.discovery.catalog}".`,
      };
    }
    const description = input.description ?? (decisions.state === "valid" ? decisions.file.description : undefined);
    // The package is collected beside the release reads: neither waits on the other.
    const evidencePending = input.page === 1
      ? (deps.collect ?? collectGuidanceEvidence)({
        root, repository: checkout.repository, policy: selector.policy, ...(description !== undefined ? { description } : {}), signal,
      }).catch(() => null)
      : Promise.resolve(null);

    const releaseName = input.release ?? discovered.discovery.default;
    if (releaseName === null) return unavailableReply(checkout.repository, { ok: false, kind: "unknown-release", reason: "The catalog has no default release to review." });
    const current = await readCatalogRelease(connection.call, selector.setting, discovered.discovery, releaseName, signal);
    if (!current.ok) return unavailableReply(checkout.repository, current);

    const reviewedRelease = decisions.state === "valid" ? decisions.file.reviewed_release : null;
    let previous: GuidanceCatalogRelease | null = null;
    let previousInfo: { release: string; compared: boolean; reason?: string } | null = null;
    if (reviewedRelease !== null && reviewedRelease !== releaseName) {
      const read = await readCatalogRelease(connection.call, selector.setting, discovered.discovery, reviewedRelease, signal);
      if (read.ok) { previous = read.release; previousInfo = { release: reviewedRelease, compared: true }; }
      else previousInfo = { release: reviewedRelease, compared: false, reason: read.reason };
    } else if (reviewedRelease !== null) previousInfo = { release: reviewedRelease, compared: true };

    const evidence = await evidencePending;
    return buildReply(checkout, input, current.release, previous, previousInfo, decisions, evidence);
  } catch (error) {
    logFailure("read", error);
    return { configured: true, available: false, repository: checkout.repository, kind: "unavailable", reason: "The review could not finish, so nothing was proposed or written." };
  } finally {
    connection.close();
  }
}

function buildReply(
  checkout: SetupCheckout,
  input: GuidanceSetupReadInput,
  release: GuidanceCatalogRelease,
  previous: GuidanceCatalogRelease | null,
  previousInfo: { release: string; compared: boolean; reason?: string } | null,
  decisions: DecisionsRead,
  evidence: GuidanceEvidence | null,
): GuidanceSetupReadReply {
  const rows = reviewableRows(release);
  const diff: GuidanceReleaseDiff | null = previous ? diffGuidanceReleases(previous, release) : null;
  const saved = decisions.state === "valid" ? decisions.file.decisions : {};
  const added = new Set(diff?.added ?? []);
  const changed = new Set(diff?.changed ?? []);
  const nodes: GuidanceSetupNode[] = rows.map((row) => ({
    id: row.id, name: row.display_name, parent: row.parent, criteria: row.repository_criteria,
    ...(Object.hasOwn(saved, row.id) ? { saved: saved[row.id]! } : {}),
    ...(added.has(row.id) ? { since: "new" as const } : changed.has(row.id) ? { since: "changed" as const } : {}),
  }));
  const pages = Math.max(1, Math.ceil(nodes.length / GUIDANCE_SETUP_PAGE_NODES));
  const page = Math.min(input.page, pages);
  const slice = nodes.slice((page - 1) * GUIDANCE_SETUP_PAGE_NODES, page * GUIDANCE_SETUP_PAGE_NODES);
  const reply: Extract<GuidanceSetupReadReply, { available: true }> = {
    configured: true, available: true, repository: checkout.repository,
    catalog: { name: release.catalog, release: release.release, indexSha256: release.indexSha256, reviewable: rows.length, page, pages },
    nodes: slice,
    notice: GUIDANCE_CHOICES_NOT_APPLIED_NOTICE,
  };
  if (input.page !== 1) return reply;
  const inRelease = new Set(release.rows.map((row) => row.id));
  // A gone ID keeps the name its last reviewed release gave it, when that release could be read.
  const names = new Map([...(previous?.rows ?? []), ...release.rows].map((row) => [row.id, row.display_name]));
  const standing = Object.keys(saved).sort().map((id) => ({
    id, answer: saved[id]!, state: inRelease.has(id) ? "current" as const : "gone" as const, ...(names.has(id) ? { name: names.get(id)! } : {}),
  }));
  reply.decisions = {
    state: decisions.state, digest: decisions.digest,
    ...(decisions.state === "invalid" ? { reason: decisions.reason } : {}),
    ...(decisions.state === "valid" ? { reviewedRelease: decisions.file.reviewed_release, ...(decisions.file.description !== undefined ? { description: decisions.file.description } : {}) } : {}),
    saved: standing,
  };
  const reviewed = new Set(Object.keys(saved));
  reply.review = {
    previousRelease: previousInfo,
    counts: {
      new: added.size, changed: changed.size, gone: standing.filter((entry) => entry.state === "gone").length,
      unreviewed: rows.filter((row) => !reviewed.has(row.id)).length,
    },
  };
  reply.evidence = evidence
    ? { package: evidence, bytes: guidanceEvidenceBytes(evidence), leaves: EVIDENCE_LEAVES }
    : { package: null, reason: "The evidence could not be collected, so proposals rest on the catalog and the repository's files alone.", bytes: 0, leaves: EVIDENCE_LEAVES };
  return reply;
}

export async function guidanceSetupSave(checkout: SetupCheckout, input: GuidanceSetupSaveInput, deps: SetupEntryDeps = {}): Promise<GuidanceSetupSaveReply> {
  const selector = deps.selector ?? await optedInSelector(checkout.repository);
  if (selector.kind !== "one") {
    return { saved: false, kind: "not-configured", reason: selector.kind === "ambiguous" ? ambiguousMessage(selector.ids) : GUIDANCE_NOT_CONFIGURED_MESSAGE };
  }
  const signal = AbortSignal.any([...(deps.signal ? [deps.signal] : []), AbortSignal.timeout(GUIDANCE_SETUP_DEADLINE_MS)]);
  const connection = deps.call ? { call: deps.call, close() {} } : catalogConnection(selector, checkout, signal);
  try {
    const root = await realpath(checkout.checkout);
    const decisions = await readDecisions(root, signal);
    if (decisions.state === "invalid") {
      return { saved: false, kind: "invalid", reason: `${decisions.reason} Fix or remove ${GUIDANCE_DECISIONS_PATH} first; nothing was written.` };
    }
    if (decisions.digest !== input.expectedDigest) {
      return { saved: false, kind: "conflict", reason: "The decisions file changed since it was read, so nothing was written. Read it again and review the differences." };
    }
    const discovered = await discoverCatalog(connection.call, selector.setting);
    if (!discovered.ok) return { saved: false, kind: "unavailable", reason: discovered.reason };
    if (discovered.discovery.catalog !== input.catalog) {
      return { saved: false, kind: "invalid", reason: `The configured catalog is "${discovered.discovery.catalog}", not "${input.catalog}", so nothing was written.` };
    }
    const read = await readCatalogRelease(connection.call, selector.setting, discovered.discovery, input.release, signal);
    if (!read.ok) return { saved: false, kind: "unavailable", reason: read.reason };
    const ids = new Set(read.release.rows.filter((row) => row.selection === "tree").map((row) => row.id));
    const current = decisions.state === "valid" ? decisions.file : null;
    const changes = { ...(input.set ? { set: input.set } : {}), ...(input.remove ? { remove: input.remove } : {}), ...(input.description !== undefined ? { description: input.description } : {}) };
    const review = { catalog: read.release.catalog, release: read.release.release, releaseIds: ids };
    let applied = applyGuidanceDecisionChanges(current, review, changes);
    if (applied.ok && current && current.reviewed_release !== read.release.release) {
      // The last reviewed release moves forward only when this save answers every node the release added or
      // changed since it. Otherwise those nodes must still show as new or changed on the next review.
      const previous = await readCatalogRelease(connection.call, selector.setting, discovered.discovery, current.reviewed_release, signal);
      let covered = false;
      if (previous.ok && applied.ok) {
        const diff = diffGuidanceReleases(previous.release, read.release);
        // A new node is answered when the file holds an answer for it, so partial saves accumulate. A changed
        // node already had an answer under its old criteria, so only an answer given in this save counts.
        const answers = applied.file.decisions;
        const answeredNew = diff.added.filter((id) => ids.has(id)).every((id) => Object.hasOwn(answers, id));
        const answeredChanged = diff.changed.filter((id) => ids.has(id)).every((id) => Object.hasOwn(input.set ?? {}, id));
        covered = answeredNew && answeredChanged;
      }
      if (!covered) applied = applyGuidanceDecisionChanges(current, { ...review, advanceRelease: false }, changes);
    }
    if (!applied.ok) return { saved: false, kind: "invalid", reason: applied.reason };
    if (!applied.changed) {
      // The catalog reads took time: an edit made meanwhile must not be reported as already saved.
      const latest = await readDecisions(root, signal);
      if (latest.digest !== input.expectedDigest) {
        return { saved: false, kind: "conflict", reason: "The decisions file changed since it was read, so nothing was written. Read it again and review the differences." };
      }
      return { saved: true, changed: false, digest: decisions.digest, path: GUIDANCE_DECISIONS_PATH, decisions: Object.keys(applied.file.decisions).length, notice: GUIDANCE_CHOICES_NOT_APPLIED_NOTICE };
    }
    const written = await writeDecisions(root, applied.text, input.expectedDigest, signal);
    if (!written.ok) return { saved: false, kind: written.kind === "io" ? "unavailable" : written.kind, reason: written.reason };
    return { saved: true, changed: true, digest: written.digest, path: GUIDANCE_DECISIONS_PATH, decisions: Object.keys(applied.file.decisions).length, notice: GUIDANCE_CHOICES_NOT_APPLIED_NOTICE };
  } catch (error) {
    logFailure("save", error);
    return { saved: false, kind: "unavailable", reason: "The save could not finish, so nothing was written." };
  } finally {
    connection.close();
  }
}

/** The repository's name for shapers: the folder name of its main checkout. */
export function setupRepositoryName(repoRoot: string): string {
  return path.basename(repoRoot);
}
