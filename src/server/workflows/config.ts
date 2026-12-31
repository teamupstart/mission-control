import type { TaskKind } from "@shared/types.ts";
import { BUILTIN_WORKFLOW_DEFAULTS, taskDefaultWorkflowId, type BuiltinWorkflowDefaults, type KindWorkflowDefaults } from "@shared/task.ts";
import type { WorkflowPolicyInput, WorkflowPolicyPatch } from "@shared/protocol.ts";
import { storedWorkflowPolicySchema, WorkflowPolicySchema, workflowRetentionSchema, WorkflowPolicyPatchSchema } from "@shared/protocol.ts";
import type { WorkflowCheckSlot, WorkflowDefinition, WorkflowPolicy } from "@shared/workflow.ts";
import { workflowOffered } from "@shared/workflow-v2/doors.ts";
import { DEFAULT_WORKFLOW_POLICY, WORKFLOW_CHECK_SLOTS } from "@shared/workflow.ts";
import { WorkflowCheckCommandSchema } from "@shared/protocol.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { getAppConfig, hasAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";

import { InvalidSettingValue } from "../settings-dispatcher.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { WORKFLOW_HISTORY_RETENTION_FLAG, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { WorkflowRetentionPolicy } from "./retention.ts";

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.workflows;
const LIVE_SET_ENTRY = APP_CONFIG_ENTRIES.liveDeliverySet;

/**
 * Whether the operator has ever set Live delivery. Only a stored `false` means never: an absent or
 * unreadable marker reads as set, so no path can change an operator's choice by mistake.
 */
export function liveDeliverySet(): boolean {
  return getAppConfig(LIVE_SET_ENTRY) !== false;
}

/**
 * Runs a policy write and the marker write as one commit, so a crash between them cannot leave a
 * changed Live delivery switch that reads as never set. A caller already inside a transaction (the
 * legacy PUT route's command catalog save) is covered by its own commit.
 */
function commitPolicyAndMarker(write: () => void, recordChoice: boolean): void {
  if (!recordChoice || openDb().isTransaction) {
    write();
    if (recordChoice) markLiveDeliverySet();
    return;
  }
  inTransaction(() => {
    write();
    markLiveDeliverySet();
  });
}

/** Records that the operator has set Live delivery, on or off. Idempotent. */
function markLiveDeliverySet(): void {
  if (getAppConfig(LIVE_SET_ENTRY) !== true) setAppConfig(LIVE_SET_ENTRY, true);
}

export function workflowHistoryMode() {
  return featureEnabled(WORKFLOW_HISTORY_RETENTION_FLAG) ? "age-only" : "legacy";
}

function policySchemas(historyDays: number) {
  const retention = workflowRetentionSchema(historyDays);
  return { retention, write: WorkflowPolicySchema.extend({ retention }), read: storedWorkflowPolicySchema(retention) };
}

const schemasByMode = {
  "age-only": policySchemas(DEFAULT_WORKFLOW_POLICY.retention.completedRunDays),
  legacy: policySchemas(180),
};

type StoredWorkflowPolicy = ReturnType<typeof getAppConfig<typeof CONFIG_ENTRY>>;

function unreadableStoredPolicy(stored: StoredWorkflowPolicy): boolean {
  if (stored === undefined) return hasAppConfig(CONFIG_ENTRY); // An existing row failed JSON parsing.
  return !stored || typeof stored !== "object" || Array.isArray(stored);
}

// Undefined uses the active mode's defaults. Null suspends destructive cleanup.
function storedRetention(stored: StoredWorkflowPolicy) {
  if (unreadableStoredPolicy(stored)) return null;
  const limits = stored?.retention;
  if (limits === undefined) return undefined;
  return limits && typeof limits === "object" && !Array.isArray(limits) ? limits : null;
}

export function getWorkflowRetentionForSweep(): WorkflowRetentionPolicy | null {
  const mode = workflowHistoryMode();
  const read = schemasByMode[mode].retention.safeParse(storedRetention(getAppConfig(CONFIG_ENTRY)));
  return read.success ? { mode, limits: read.data } : null;
}

const retentionOverridesSchema = WorkflowPolicyPatchSchema.shape.retention.unwrap().strip();
const completeRetentionOverrides = retentionOverridesSchema.required();

function validateRetentionEdit(input: WorkflowPolicyPatch["retention"], base: ReturnType<typeof storedRetention>) {
  const merged = base === null
    ? completeRetentionOverrides.safeParse(input)
    : retentionOverridesSchema.safeParse({ ...base, ...input });
  if (!merged.success) throw new InvalidSettingValue("Correct the unreadable Workflow retention limits before saving.");
  return merged.data;
}

/** The compatibility PUT replaces raw evidence and count limits. An omitted history duration keeps its stored override. */
export function legacyWorkflowRetention(input: WorkflowPolicyPatch["retention"]) {
  const prior = storedRetention(getAppConfig(CONFIG_ENTRY));
  // An unrelated replacement may reset healthy limits, but resuming paused cleanup
  // requires an explicit retention edit. Validate the saved limits before replacing them.
  if (!input || Object.keys(input).length === 0) validateRetentionEdit(input, prior);
  return validateRetentionEdit(input, prior === null ? null : {
    rawEvidenceDays: DEFAULT_WORKFLOW_POLICY.retention.rawEvidenceDays,
    maxCompletedRuns: DEFAULT_WORKFLOW_POLICY.retention.maxCompletedRuns,
    ...(prior?.completedRunDays !== undefined && { completedRunDays: prior.completedRunDays }),
  });
}

/**
 * Machine-wide consent for workflow prompt delivery and for running Commands, plus the
 * dispatch default and retention. POLICY only: the commands themselves moved to their own
 * catalog, and this blob is no longer a place one can be stored.
 *
 * Reads through the TOLERANT schema, which the write below deliberately does not: this
 * function is called on every binding gate, every delivery decision and every check. An unreadable authorization
 * field falls back to the shipped consent and empty repository list. `setWorkflowPolicy` still refuses a bad
 * write, so the only way to reach the fallback is a blob some other build wrote.
 */
export function getWorkflowPolicy(): WorkflowPolicy {
  return schemasByMode[workflowHistoryMode()].read.parse(keepPreFieldCommandConsent(getAppConfig(CONFIG_ENTRY)));
}

export function getWorkflowPolicyForBackup() {
  const stored = getAppConfig(CONFIG_ENTRY);
  return CONFIG_ENTRY.schema.parse(unreadableStoredPolicy(stored) ? null : keepPreFieldCommandConsent(stored));
}

/**
 * Hold `checksEnabled` at off for a config written before the field existed.
 *
 * The default now ships ON, and that is a decision about a FRESH install: it arrives with an
 * empty `repoAllowlist`, so it can run nothing until a human grants a repository through
 * Trust - and Trust's Workflows cell says in full that the grant covers Commands running
 * against branch code. The person who arms it is told what they are arming.
 *
 * An older stored blob is the case that reasoning does not cover. It can already carry
 * grants, made against a build where this switch was off and where the grant therefore could
 * not run anything on its own. Letting `.default()` fill the missing key would arm command
 * execution in those repositories on upgrade, with no interaction at all - which is the one
 * thing every gate around this feature exists to prevent. So the absence of the key is read
 * as what it actually is: a build that predates the switch, whose operator was never asked.
 *
 * Precise rather than heuristic. Every write goes through `setWorkflowPolicy`, which persists
 * the whole parsed policy, so any config saved since the field shipped OWNS the key - as
 * `false` if they left it off, which is preserved here by the same rule. A missing key means
 * pre-field, and nothing else. An operator who wants it on flips the switch, which is the
 * interaction this is protecting.
 *
 * Read-time and never written back. A migration that rewrites the row would have to do it
 * from a path called on every binding gate, delivery decision, check and retention sweep;
 * normalizing the value on the way past is idempotent and cannot damage a blob this build
 * only partly understands - the same restraint `dropLegacyCheckCommands` shows below.
 */
function keepPreFieldCommandConsent(blob: unknown): unknown {
  // No stored policy on a database that exists: the operator never saved one, so nothing says they
  // chose auto-trust. A fresh install records it on in its own row (`createAppConfig`).
  if (blob === null || blob === undefined) return { autoTrustRepos: false };
  if (typeof blob !== "object" || Array.isArray(blob)) return blob;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(blob, key);
  const held: Record<string, unknown> = {};
  if (!has("checksEnabled")) held.checksEnabled = false;
  // The same rule for auto-trust: a fresh install records it on when its database is created. A
  // stored policy without the key predates it, and its
  // allowlist was the trust boundary that operator set by hand; opening Claude Code in another
  // repository must not widen it until they turn the setting on, and Settings asks before it does.
  if (!has("autoTrustRepos")) held.autoTrustRepos = false;
  return Object.keys(held).length === 0 ? blob : { ...(blob as Record<string, unknown>), ...held };
}

/** What a list of workflows shows. V2's built-ins need the flag, unless a kind of task already uses one. */
export function offeredWorkflows<T extends Pick<WorkflowDefinition, "id" | "engine" | "builtin">>(workflows: readonly T[]): T[] {
  const chosen = Object.values(getWorkflowPolicy().kindWorkflowDefaults);
  const v2On = featureEnabled(WORKFLOWS_V2_FLAG_ID);
  return workflows.filter((workflow) => workflowOffered(workflow, v2On, chosen));
}

/** Whether new tasks use V2's built-ins: the flag is on, and V2 was chosen. Anything else is V1. */
export function v2ByDefault(): boolean {
  return featureEnabled(WORKFLOWS_V2_FLAG_ID) && getWorkflowPolicy().useV2ByDefault === true;
}

/** Why V2 can't be made the default right now, or null. The flag is the first step, this the second. */
export function v2DefaultRefusal(useV2ByDefault: boolean | undefined): string | null {
  return useV2ByDefault === true && getWorkflowPolicy().useV2ByDefault !== true && !featureEnabled(WORKFLOWS_V2_FLAG_ID)
    ? "Turn on the Workflows V2 preview in Settings > Feature flags before you make V2 the default" : null;
}

/** What a kind of task arms when it has no row of its own. */
export function builtinWorkflowDefaults(): BuiltinWorkflowDefaults {
  return BUILTIN_WORKFLOW_DEFAULTS[v2ByDefault() ? "v2" : "v1"];
}

/** Only a build from before per-kind defaults reads this back, and that one has no V2. */
const legacyShipDefault = (rows: KindWorkflowDefaults): string | null =>
  taskDefaultWorkflowId("ship", rows, BUILTIN_WORKFLOW_DEFAULTS.v1);

/** A creator's explicit choice (a workflow or `null`) wins; an omitted one takes the kind's row. */
export function resolveTaskWorkflowId(
  workflowId: string | null | undefined,
  kind: TaskKind = "ship",
  storage: "repository" | "local" = "repository",
): string | null {
  return workflowId === undefined
    ? taskDefaultWorkflowId(kind, getWorkflowPolicy().kindWorkflowDefaults, builtinWorkflowDefaults(), storage)
    : workflowId;
}

/**
 * Replace the complete small policy object so allowlist removals cannot be lost in a merge.
 *
 * Any legacy `checkCommands` on the input is validated by the caller's schema and then
 * dropped here rather than persisted: the catalog is the only durable command authority, and
 * writing a second copy under this key is exactly the drift this split exists to prevent.
 *
 * `checksEnabled` is the one field a full replace must not take from the schema, and
 * `keepStoredCommandConsent` explains why.
 *
 * The stored blob also carries `defaultWorkflowId`, the effective Ship row, so a build from
 * before per-kind defaults keeps the operator's Ship default after a rollback. This build
 * never reads it back: the stored read drops it whenever the map is present.
 */
export function setWorkflowPolicy(input: WorkflowPolicyInput): WorkflowPolicy {
  const priorLive = getWorkflowPolicy().liveEnabled;
  const next = schemasByMode[workflowHistoryMode()].write.parse(keepStoredCommandConsent(input));
  const value = {
    ...next,
    // Store only validated overrides the caller supplied. Reads resolve absent fields by mode.
    retention: retentionOverridesSchema.parse(input.retention ?? {}),
    defaultWorkflowId: legacyShipDefault(next.kindWorkflowDefaults),
  };
  // A full replace always carries the field, so only a change is the operator setting it.
  commitPolicyAndMarker(() => setAppConfig(CONFIG_ENTRY, value), next.liveEnabled !== priorLive);
  return next;
}

/** Merge a policy edit at commit time, leaving untouched fields and the command catalog alone. */
export function patchWorkflowPolicy(patch: WorkflowPolicyPatch): WorkflowPolicy {
  const stored = getAppConfig(CONFIG_ENTRY);
  const { retention, kindWorkflowDefaults, ...preferences } = patch;
  const value = {
    // Preserve fresh-install consent as well as the absence that marks a pre-field upgrade.
    ...(stored ?? { checksEnabled: getWorkflowPolicy().checksEnabled }),
    ...preferences,
    // Leave unrelated preferences editable when only the stored limits need repair.
    // A damaged policy container itself must be repaired before a write can replace it.
    ...(retention || unreadableStoredPolicy(stored)
      ? { retention: validateRetentionEdit(retention, storedRetention(stored)) } : {}),
    ...(kindWorkflowDefaults && {
      kindWorkflowDefaults,
      defaultWorkflowId: legacyShipDefault(kindWorkflowDefaults),
    }),
  };
  // Every path that changes Live delivery lands here, so it records the choice in one place.
  commitPolicyAndMarker(() => setAppConfig(CONFIG_ENTRY, value), preferences.liveEnabled !== undefined);
  return getWorkflowPolicy();
}

/**
 * Carry the stored command consent onto a write that did not mention it.
 *
 * The other half of `keepPreFieldCommandConsent`, and the same single idea: an absent
 * `checksEnabled` never GRANTS permission, it inherits whatever is already in force.
 *
 * `PUT /api/workflows/config` replaces the whole policy, and `WorkflowPolicySchema` fills an
 * omitted field with the shipped default - which is now `true`. Those two facts together
 * meant any write that left the field out armed Commands: a caller adjusting retention, an
 * older client that predates the field, a script setting a kind's default workflow. On a legacy
 * install that already holds grants, an unrelated preference change would have switched on
 * branch-authored execution in every one of them, and it would have quietly undone the read
 * guard above on the first save.
 *
 * The default is not wrong, it is just answering a different question. `.default()` speaks
 * for "no policy exists"; this speaks for "a policy exists and this request is silent about
 * one field of it". Resolving through `getWorkflowPolicy` gets both right at once: a fresh
 * install has nothing stored, so the read returns the shipped `true` and an omitting write
 * still lands on it.
 *
 * Only this field. Every other key still replaces wholesale, because that is what keeps an
 * allowlist removal from being lost in a merge - the reason this function replaces rather
 * than patches in the first place.
 */
function keepStoredCommandConsent(input: WorkflowPolicyInput): WorkflowPolicyInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const has = (key: string) => Object.prototype.hasOwnProperty.call(input, key);
  if (has("checksEnabled") && has("autoTrustRepos") && has("useV2ByDefault")) return input;
  // Both fields are consent a request that is silent about them must not grant: `.default()` would
  // answer "on" for a stored policy that reads them as off (an install from before they existed).
  const stored = getWorkflowPolicy();
  return {
    ...input,
    ...(has("checksEnabled") ? {} : { checksEnabled: stored.checksEnabled }),
    ...(has("autoTrustRepos") ? {} : { autoTrustRepos: stored.autoTrustRepos }),
    // Not consent, but a client that doesn't know the setting mustn't undo it, nor write down a
    // `false` nobody chose.
    ...(has("useV2ByDefault") || stored.useV2ByDefault === undefined ? {} : { useV2ByDefault: stored.useV2ByDefault }),
  };
}

/** One legacy `checkCommands` row that survived validation, ready to become an override. */
export interface LegacyCheckCommand {
  slot: WorkflowCheckSlot;
  repoRoot: string;
  command: string[];
}

/**
 * The valid legacy command rows in the stored config blob, for the one-time import.
 *
 * Deliberately NOT `getWorkflowPolicy`, and not the tolerant config schema either. Both
 * answer a whole-blob question - "is this readable?" - and both would report an otherwise
 * fine config with one bad row as having no commands at all, silently dropping every good
 * row beside it. This walks the array and keeps each entry that parses, which is the only
 * reading under which a partially invalid blob loses exactly the rows that were invalid.
 *
 * A blob that is not an object, or whose `checkCommands` is not an array, yields none. That
 * is a migration that fails closed: no commands are imported, nothing is destroyed, and the
 * operator's next save through Settings writes what they can see.
 */
export function legacyCheckCommandsToImport(
  blob: unknown = getAppConfig(CONFIG_ENTRY),
): LegacyCheckCommand[] {
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) return [];
  const raw = (blob as { checkCommands?: unknown }).checkCommands;
  if (!Array.isArray(raw)) return [];
  const out: LegacyCheckCommand[] = [];
  for (const entry of raw) {
    const parsed = WorkflowCheckCommandSchema.safeParse(entry);
    if (!parsed.success) continue;
    out.push({
      slot: parsed.data.slot,
      repoRoot: parsed.data.repoRoot,
      command: parsed.data.command,
    });
  }
  // Registry slot order, so an import is reproducible rather than dependent on how the old
  // array happened to be appended to.
  return out.sort((a, b) =>
    WORKFLOW_CHECK_SLOTS.indexOf(a.slot) - WORKFLOW_CHECK_SLOTS.indexOf(b.slot));
}

/**
 * Drop the legacy command list out of the stored blob once it has been imported.
 *
 * Not strictly required - the policy schema already ignores the field on read, and the next
 * policy write would drop it - but leaving it on disk keeps a second copy of executable
 * configuration lying around that a future reader could mistake for live. Skipped entirely
 * when the blob is not a plain object, because rewriting something this build cannot read is
 * how an operator's settings get destroyed by a migration.
 */
export function dropLegacyCheckCommands(): void {
  const blob = getAppConfig(CONFIG_ENTRY);
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) return;
  if (!("checkCommands" in blob)) return;
  const { checkCommands: _dropped, ...rest } = blob as Record<string, unknown>;
  // This compatibility rewrite intentionally preserves a partially unreadable older blob.
  // The descriptor still closes the key space; the value cast is local to this migration.
  setAppConfig(CONFIG_ENTRY, rest as never);
}
