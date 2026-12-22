import type { DatabaseSync } from "node:sqlite";
import { clearSourceSync, invalidateSourceKindReviews } from "./sync-store.ts";
import { sourceKindRefresh } from "./index.ts";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { TaskSourcesConfigSchema } from "@shared/task-source.ts";
import type { TaskSourcesConfigPatch } from "@shared/protocol.ts";
import type { TaskSourceInstance, TaskSourcesConfig } from "@shared/task-source.ts";
import type { WorkStreamReferenceDescriptor } from "@shared/work-stream.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { discardWritebacks, forgetTaskSourceSeen, getAppConfig, inTransaction, openDb, setAppConfig } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { validateExplicitWorkStreamSelection, WorkStreamReferenceCheckError } from "../work-streams/store.ts";

// Which task sources are configured, and how. A schema-validated blob over the
// `app_config` KV - the same pattern as `harnesses.ts` / `foreman/config.ts` /
// `inspector/config.ts` - so a new key needs no migration: zod's defaults are applied on
// every read, and a blob written by an older build gains new fields for free.

const CONFIG_ENTRY = APP_CONFIG_ENTRIES.taskSources;

export class TaskSourceWorkStreamError extends Error {
  readonly status: 400 | 409;
  constructor(message: string, status: 400 | 409 = 409) {
    super(message);
    this.name = "TaskSourceWorkStreamError";
    this.status = status;
  }
}

/** The configured sources, with schema defaults applied over whatever was stored. */
export function getTaskSourcesConfig(): TaskSourcesConfig {
  const parsed = TaskSourcesConfigSchema.parse(getAppConfig(CONFIG_ENTRY) ?? {});
  return {
    sources: parsed.sources.map((source) => ({
      ...source,
      defaults: { ...source.defaults, workStreamId: source.defaults.workStreamId ?? null },
    })),
  };
}

/** One configured source by id, or undefined. What the per-source routes resolve. */
export function taskSourceById(id: string): TaskSourceInstance | undefined {
  return getTaskSourcesConfig().sources.find((s) => s.id === id);
}

/**
 * Replace the configured set, persist, and return the result.
 *
 * A whole-list write rather than a merge (see `TaskSourcesConfigPatchSchema`), which
 * makes removal expressible at all - and removal is where the one non-obvious step is:
 * a removed source's SEEN ROWS are dropped with it, and so is its OWED WRITE-BACK QUEUE.
 *
 * That is the only reading that isn't a trap. Keeping the seen rows would mean re-adding a
 * source under the same id files nothing, ever, with no way to tell that from "there is no
 * new work" - and since the panel's own "Forget seen items" exists precisely to undo the
 * suppression, a delete that left it in force would be the one gesture with no undo.
 *
 * The write-back queue goes for both halves of that argument. Delivering against a
 * configuration nobody has any more is the obvious half; the second is that rows kept past
 * a removal are still there if the source comes back under the same id, and the ledger's
 * identity index would then swallow the new deliveries as duplicates of deliveries nobody
 * remembers owing.
 */
export function setTaskSourcesConfig(patch: TaskSourcesConfigPatch): TaskSourcesConfig {
  const parsed = TaskSourcesConfigSchema.parse(patch);
  let saved!: TaskSourcesConfig;
  inTransaction(() => {
    const d = openDb();
    const before = getTaskSourcesConfig().sources;
    const prevById = new Map(before.map((source) => [source.id, source]));
    const enabled = featureEnabled(WORK_STREAMS_FLAG_ID);
    const reconciledSources = parsed.sources.map((source) => {
      const prevStreamId = prevById.get(source.id)?.defaults.workStreamId ?? null;
      const rawNext = source.defaults.workStreamId;
      // Omitting `workStreamId` preserves the existing stored selection (old clients & flag-off edits).
      const nextStreamId = rawNext === undefined ? prevStreamId : rawNext;
      if (!enabled) {
        if (nextStreamId !== prevStreamId) {
          throw new TaskSourceWorkStreamError("Work streams is disabled.", 400);
        }
        return {
          ...source,
          defaults: { ...source.defaults, workStreamId: prevStreamId },
        };
      }
      // Enabled: unchanged stored selections (including archived streams) survive unrelated edits;
      // clearing to Default (`null`) is always valid; new or changed named streams require an open target
      // validated inside this transaction to close reciprocal save/delete races.
      if (nextStreamId !== prevStreamId && nextStreamId !== null) {
        const checked = validateExplicitWorkStreamSelection(nextStreamId, { db: d });
        if (!checked.ok) {
          throw new TaskSourceWorkStreamError(checked.error, checked.status);
        }
      }
      return {
        ...source,
        defaults: { ...source.defaults, workStreamId: nextStreamId },
      };
    });
    const next: TaskSourcesConfig = { sources: reconciledSources };
    const kept = new Map(next.sources.map((source) => [source.id, source]));
    setAppConfig(CONFIG_ENTRY, next);
    for (const source of before) {
      const replacement = kept.get(source.id);
      if (!replacement) {
        forgetTaskSourceSeen(source.id);
        clearSourceSync(source.id);
        discardWritebacks(source.id);
      } else if (sourceKindRefresh(source)?.revision !== sourceKindRefresh(replacement)?.revision) {
        invalidateSourceKindReviews(source.id);
      }
    }
    saved = next;
  });
  return saved;
}

/**
 * Inspect all configured task sources (enabled AND disabled) inside the work-stream delete
 * transaction. Fails closed if the persisted `taskSources` app_config blob is unreadable.
 */
export function listTaskSourceWorkStreamReferences(
  d: DatabaseSync,
  streamId: string,
): WorkStreamReferenceDescriptor[] {
  const row = d.prepare(`SELECT value FROM app_config WHERE key = ?`).get(CONFIG_ENTRY.key) as
    | { value: string }
    | undefined;
  if (!row) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(row.value);
  } catch {
    throw new WorkStreamReferenceCheckError(
      "Task sources configuration is unreadable; repair it before deleting this work stream.",
    );
  }
  const parsed = TaskSourcesConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new WorkStreamReferenceCheckError(
      "Task sources configuration is unreadable; repair it before deleting this work stream.",
    );
  }
  const refs: WorkStreamReferenceDescriptor[] = [];
  for (const source of parsed.data.sources) {
    if (source.defaults.workStreamId === streamId) {
      const provider = source.kind === "github-issues" ? "GitHub" : "Jira";
      const label = source.label.trim() || source.id;
      const name = new RegExp(`^${provider}\\b`, "i").test(label) ? label : `${provider}: ${label}`;
      refs.push({
        kind: "task_source",
        id: source.id,
        name,
        state: source.enabled ? "active" : "disabled",
      });
    }
  }
  return refs;
}
