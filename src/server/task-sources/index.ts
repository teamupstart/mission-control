import type {
  DeleteCloseActionInput,
  DeleteCloseActionResult,
  DeleteCloseCommentInput,
  DeleteCloseOrder,
  DeleteClosePreflightResult,
  LinkedReadResult,
  ProviderDeleteCloseInspection,
  PushContext,
  PushDraft,
  PushResult,
  SweepContext,
  SweepResult,
  TaskSourceImpl,
  TaskSourceInstance,
  TaskSourceKind,
  TaskSourceRef,
  TaskSourceRepository,
  WritebackContext,
  WritebackNotice,
  WritebackResult,
} from "@shared/task-source.ts";
import { TASK_SOURCE_KINDS, TASK_SOURCE_KIND_INFO } from "@shared/task-source.ts";
import type { CheckoutRepository } from "@shared/github-repository.mjs";
import { githubIssues } from "./github-issues.ts";
import { jira } from "./jira.ts";

// The registry of implementations - the server half of the split
// `HARNESS_CAPABILITIES` / `HARNESSES` makes: `TASK_SOURCE_KIND_INFO`
// (@shared/task-source.ts) holds what the browser can answer, and each implementation
// spreads its own info in and adds the calls that leave the process.
//
// Reach an implementation through `sweepSource` / `preflightSource` / `pushToSource` /
// `annotateWith` / `resolveWith` below, never by testing `inst.kind` at a call site.

/**
 * A registered implementation with its config type ERASED - which is how the daemon
 * holds one, since the sweeper and the routes carry a `TaskSourceInstance` whose
 * `config` is `unknown` by construction.
 */
interface ErasedTaskSource {
  kind: TaskSourceKind;
  label: string;
  blurb: string;
  /** Mirrors the kind's `canPush`, so one object answers every question about a kind. */
  canPush: boolean;
  preflight(config: unknown, ctx: SweepContext): Promise<string | null>;
  sweep(config: unknown, ctx: SweepContext): Promise<SweepResult>;
  readLinked(config: unknown, refs: TaskSourceRef[], ctx: SweepContext): Promise<LinkedReadResult>;
  kindRefresh: ((config: unknown) => { revision: string | null } | null) | null;
  /**
   * Null when this kind cannot receive a pushed task.
   *
   * Null rather than absent, because "this slot exists and is empty" is checkable and
   * `undefined` on an optional property is not distinguishable from a typo in the key.
   */
  push: ((config: unknown, draft: PushDraft, ctx: PushContext) => Promise<PushResult>) | null;
  /** Mirrors the kind's `canAnnotate`, for the reason `canPush` is mirrored. */
  canAnnotate: boolean;
  /** Mirrors the kind's `canResolve`. */
  canResolve: boolean;
  /** Mirrors the kind's `deleteCloseOrder`. */
  deleteCloseOrder: DeleteCloseOrder | null;
  /** Mirrors the kind's `canRelate`. */
  canRelate: boolean;
  /** Null when this kind cannot write a note back. Null rather than absent, as above. */
  annotate:
    | ((config: unknown, notice: WritebackNotice, ctx: WritebackContext) => Promise<WritebackResult>)
    | null;
  /** Null when this kind cannot mark an item resolved. */
  resolve:
    | ((config: unknown, notice: WritebackNotice, ctx: WritebackContext) => Promise<WritebackResult>)
    | null;
  /** Interactive close-on-delete slots; present when this kind supports closing on backlog delete. */
  inspectDeleteClose:
    | ((
        config: unknown,
        ref: TaskSourceRef,
        ctx: WritebackContext,
        opts?: { localOnly?: boolean },
      ) => Promise<ProviderDeleteCloseInspection>)
    | null;
  preflightDeleteClose:
    | ((config: unknown, input: DeleteCloseActionInput, ctx: WritebackContext) => Promise<DeleteClosePreflightResult>)
    | null;
  commentDeleteClose:
    | ((config: unknown, input: DeleteCloseCommentInput, ctx: WritebackContext) => Promise<WritebackResult>)
    | null;
  closeDeleteItem:
    | ((config: unknown, input: DeleteCloseActionInput, ctx: WritebackContext) => Promise<DeleteCloseActionResult>)
    | null;
  /** Null when this kind has no repository field to resolve. */
  resolveRepository: ((config: unknown, repoRoot: string) => Promise<CheckoutRepository | null>) | null;
}

/**
 * Erase one implementation's config type by parsing at the boundary.
 *
 * The parse is not a formality: the stored blob was written by an older build, or by a
 * `PUT` against a schema that has since gained a field, and the implementation is
 * entitled to assume its own schema's output. Doing it here means it happens exactly
 * once, on every path, rather than at the top of each `sweep`.
 *
 * A config the schema rejects becomes a REFUSAL, never an empty success - the same rule
 * the implementations are held to, for the same reason: a broken source and a quiet one
 * must not look alike.
 */
function erase<C>(impl: TaskSourceImpl<C>): ErasedTaskSource {
  const reason = (err: { message: string }): string =>
    `this source's settings are not valid for ${impl.kind}: ${err.message}`;
  return {
    kind: impl.kind,
    label: impl.label,
    blurb: impl.blurb,
    canPush: TASK_SOURCE_KIND_INFO[impl.kind].canPush,
    canAnnotate: TASK_SOURCE_KIND_INFO[impl.kind].canAnnotate,
    canResolve: TASK_SOURCE_KIND_INFO[impl.kind].canResolve,
    deleteCloseOrder: TASK_SOURCE_KIND_INFO[impl.kind].deleteCloseOrder,
    canRelate: TASK_SOURCE_KIND_INFO[impl.kind].canRelate,
    async preflight(config, ctx) {
      const parsed = impl.configSchema.safeParse(config ?? {});
      if (!parsed.success) return reason(parsed.error);
      return impl.preflight(parsed.data, ctx);
    },
    async sweep(config, ctx) {
      const parsed = impl.configSchema.safeParse(config ?? {});
      if (!parsed.success) return { items: [], error: reason(parsed.error) };
      return impl.sweep(parsed.data, ctx);
    },
    async readLinked(config, refs, ctx) {
      const parsed = impl.configSchema.safeParse(config ?? {});
      if (!parsed.success) return { items: [], error: reason(parsed.error) };
      return impl.readLinked(parsed.data, refs, ctx);
    },
    kindRefresh: impl.kindRefresh
      ? (config) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          return parsed.success ? impl.kindRefresh!(parsed.data) : null;
        }
      : null,
    // Same boundary parse, and the same rule about what a rejected blob becomes - except
    // the stakes are higher here than for a sweep. `outcomeUnknown: false` is a FACT: the
    // config never reached an implementation, so no subprocess ran and nothing was
    // published. That is the one direction a caller may safely retry from.
    //
    // Called back through `impl` rather than through a captured reference, exactly as the
    // two above are, so an implementation written as a method keeps its receiver.
    push: impl.push
      ? async (config, draft, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return { ref: null, error: reason(parsed.error), outcomeUnknown: false };
          }
          return impl.push!(parsed.data, draft, ctx);
        }
      : null,
    // The same boundary parse, and the same reading of a rejected blob. `outcomeUnknown:
    // false` is a fact here too: the config never reached an implementation, so nothing
    // was said upstream and the ledger row may be retried once the config is fixed.
    annotate: impl.annotate
      ? async (config, notice, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return { error: reason(parsed.error), outcomeUnknown: false, detail: null };
          }
          return impl.annotate!(parsed.data, notice, ctx);
        }
      : null,
    resolve: impl.resolve
      ? async (config, notice, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return { error: reason(parsed.error), outcomeUnknown: false, detail: null };
          }
          return impl.resolve!(parsed.data, notice, ctx);
        }
      : null,
    inspectDeleteClose: impl.inspectDeleteClose
      ? async (config, ref, ctx, opts) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return {
              supported: false,
              reasonCode: "config_invalid",
              unsupportedReason: reason(parsed.error),
              destinationLabel: ref.externalId,
            };
          }
          return impl.inspectDeleteClose!(parsed.data, ref, ctx, opts);
        }
      : null,
    preflightDeleteClose: impl.preflightDeleteClose
      ? async (config, input, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) return { ok: false, error: reason(parsed.error) };
          return impl.preflightDeleteClose!(parsed.data, input, ctx);
        }
      : null,
    commentDeleteClose: impl.commentDeleteClose
      ? async (config, input, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return { error: reason(parsed.error), outcomeUnknown: false, detail: null };
          }
          return impl.commentDeleteClose!(parsed.data, input, ctx);
        }
      : null,
    closeDeleteItem: impl.closeDeleteItem
      ? async (config, input, ctx) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          if (!parsed.success) {
            return { error: reason(parsed.error), outcomeUnknown: false, detail: null, alreadyClosed: false };
          }
          return impl.closeDeleteItem!(parsed.data, input, ctx);
        }
      : null,
    // A config the schema rejects has no repository to show; the sweep reports why.
    resolveRepository: impl.resolveRepository
      ? async (config, repoRoot) => {
          const parsed = impl.configSchema.safeParse(config ?? {});
          return parsed.success ? impl.resolveRepository!(parsed.data, repoRoot) : null;
        }
      : null,
  };
}

/**
 * Every kind's implementation.
 *
 * `Record<TaskSourceKind, …>` is the enforcement: a kind appended to
 * `TASK_SOURCE_KINDS` does not compile until something here can actually sweep it. The
 * alternative - a lookup that returns undefined - is a source the panel offers, the
 * config accepts, and the sweeper skips in silence.
 */
export const TASK_SOURCES: Record<TaskSourceKind, ErasedTaskSource> = {
  "github-issues": erase(githubIssues),
  jira: erase(jira),
};

/** The kinds this build offers, for the panel's add control. Derived, never hand-kept. */
export function taskSourceKinds(): { kind: TaskSourceKind; label: string; blurb: string }[] {
  return TASK_SOURCE_KINDS.map((kind) => ({
    kind,
    label: TASK_SOURCES[kind].label,
    blurb: TASK_SOURCES[kind].blurb,
  }));
}

/**
 * What each source's blank repository field resolves to, for the editor's hint.
 *
 * A throw becomes the resolution's error rather than failing the whole read: this rides on
 * every panel view, and one unreadable checkout must not hide every other source.
 */
export async function sourceRepositories(sources: TaskSourceInstance[]): Promise<TaskSourceRepository[]> {
  const entries = await Promise.all(
    sources.map(async (inst): Promise<TaskSourceRepository | null> => {
      const resolve = TASK_SOURCES[inst.kind].resolveRepository;
      if (!resolve) return null;
      try {
        const resolution = await resolve(inst.config, inst.repoRoot);
        return resolution ? { sourceId: inst.id, resolution } : null;
      } catch (err) {
        return { sourceId: inst.id, resolution: { ok: false, error: err instanceof Error ? err.message : String(err) } };
      }
    }),
  );
  return entries.filter((e): e is TaskSourceRepository => e !== null);
}

/**
 * Sweep one configured source, reporting a thrown implementation as a failure.
 *
 * The catch is the loop's guarantee as much as this call's: one source that throws must
 * not take out the tick that was about to sweep the others, and must not read as "no
 * work" on the way down.
 */
export async function sweepSource(
  inst: TaskSourceInstance,
  ctx: SweepContext,
): Promise<SweepResult> {
  try {
    return await TASK_SOURCES[inst.kind].sweep(inst.config, ctx);
  } catch (err) {
    return { items: [], error: err instanceof Error ? err.message : String(err) };
  }
}

/** "Can this run at all?" - null when fine, else a sentence naming the fix. */
export async function preflightSource(
  inst: TaskSourceInstance,
  ctx: SweepContext,
): Promise<string | null> {
  try {
    return await TASK_SOURCES[inst.kind].preflight(inst.config, ctx);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Can this configured source receive a task pushed outward from the backlog?
 *
 * The call-site-safe spelling of the question, so nothing outside this file tests
 * `inst.kind` to decide - which is how a third kind ends up push-capable everywhere
 * except the one branch somebody forgot.
 */
export function canPushTo(inst: TaskSourceInstance): boolean {
  return TASK_SOURCES[inst.kind].canPush;
}

/**
 * Push one task to a configured source, reporting a thrown implementation as a refusal.
 *
 * The catch differs from `sweepSource`'s in what it is allowed to conclude, and the
 * difference is the whole safety property. A throw out of here is OUR code failing -
 * building an argv, reading a result - because `run()` never throws and reports its own
 * `outcomeUnknown` when a child dies. So a throw means the subprocess either never ran or
 * already told us what happened, and `outcomeUnknown: false` is a fact rather than an
 * optimistic default.
 *
 * A kind with no `push` is an ERROR, never a silent success: the caller asked for an item
 * to be published, and "nothing happened, all fine" would leave a task looking filed.
 */
export async function pushToSource(
  inst: TaskSourceInstance,
  draft: PushDraft,
  ctx: PushContext,
): Promise<PushResult> {
  const push = TASK_SOURCES[inst.kind].push;
  if (!push) {
    return {
      ref: null,
      error: `${inst.kind} cannot receive pushed tasks`,
      outcomeUnknown: false,
    };
  }
  try {
    return await push(inst.config, draft, ctx);
  } catch (err) {
    return {
      ref: null,
      error: err instanceof Error ? err.message : String(err),
      outcomeUnknown: false,
    };
  }
}

// ---- the write-back verbs ----
//
// Two more capability/verb pairs, reached the same way and for the same reason: a third
// kind must not end up write-back-capable everywhere except the one branch somebody
// forgot. The difference from `push` is who calls them - the worker, draining a ledger,
// never an operator's click - which is why both of these say what happened rather than
// what was created.

/** Can this configured source write a note back onto an item it swept? */
export function canAnnotateTo(inst: TaskSourceInstance): boolean {
  return TASK_SOURCES[inst.kind].canAnnotate;
}

/** Can this configured source mark an item resolved? */
export function canResolveTo(inst: TaskSourceInstance): boolean {
  return TASK_SOURCES[inst.kind].canResolve;
}

/**
 * Does this configured source report blocking links, and its items' states?
 *
 * Asked by ingest before it reads a candidate's `blockedBy`, and by the sweeper before it
 * re-checks `source` dependency edges, so neither branches on the kind.
 */
export function canRelateTo(inst: TaskSourceInstance): boolean {
  return TASK_SOURCES[inst.kind].canRelate;
}

/** Null when the provider has no kind refresh capability or its config is invalid. */
export function sourceKindRefresh(inst: TaskSourceInstance): { revision: string | null } | null {
  return TASK_SOURCES[inst.kind].kindRefresh?.(inst.config) ?? null;
}

/**
 * Write one note back, reporting a thrown implementation as a refusal.
 *
 * The catch concludes what `pushToSource`'s does, for the identical reason: `run()` never
 * throws and reports its own `outcomeUnknown`, so a throw out of here is OUR code failing
 * before or after the call that left the process. `outcomeUnknown: false` is therefore a
 * fact rather than an optimistic default, and the worker may safely back off and retry.
 *
 * A kind with no `annotate` is an ERROR, never a silent success. A silent success would
 * mark the ledger row `delivered`, which is this feature's version of a task that looks
 * filed upstream when no issue exists.
 */
export async function annotateWith(
  inst: TaskSourceInstance,
  notice: WritebackNotice,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const annotate = TASK_SOURCES[inst.kind].annotate;
  if (!annotate) {
    return {
      error: `${inst.kind} cannot write back to its items`,
      outcomeUnknown: false,
      detail: null,
    };
  }
  try {
    return await annotate(inst.config, notice, ctx);
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      outcomeUnknown: false,
      detail: null,
    };
  }
}

/** Mark one item resolved. Same contract as `annotateWith`, on the verb that changes state. */
export async function resolveWith(
  inst: TaskSourceInstance,
  notice: WritebackNotice,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const resolve = TASK_SOURCES[inst.kind].resolve;
  if (!resolve) {
    return {
      error: `${inst.kind} cannot resolve its items`,
      outcomeUnknown: false,
      detail: null,
    };
  }
  try {
    return await resolve(inst.config, notice, ctx);
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      outcomeUnknown: false,
      detail: null,
    };
  }
}

/** Can this configured source close/resolve an item interactively on backlog delete? */
export function canCloseOnDelete(inst: TaskSourceInstance): boolean {
  const entry = TASK_SOURCES[inst.kind];
  return Boolean(entry?.canResolve && entry.closeDeleteItem && entry.inspectDeleteClose && entry.deleteCloseOrder);
}

/** Provider execution order for close-on-delete, or null when unsupported. */
export function deleteCloseOrderOf(inst: TaskSourceInstance): DeleteCloseOrder | null {
  return TASK_SOURCES[inst.kind]?.deleteCloseOrder ?? null;
}

/** Inspect provider-native close options and current state before deleting a backlog task. */
export async function inspectDeleteCloseWith(
  inst: TaskSourceInstance,
  ref: TaskSourceRef,
  ctx: WritebackContext,
  opts?: { localOnly?: boolean },
): Promise<ProviderDeleteCloseInspection> {
  const entry = TASK_SOURCES[inst.kind];
  if (!entry?.canResolve || !entry.inspectDeleteClose || !entry.closeDeleteItem) {
    return {
      supported: false,
      reasonCode: "unsupported_provider",
      unsupportedReason: `${entry?.label ?? inst.kind} sources do not support closing upstream items from Mission Control. You can still delete the local backlog task.`,
      destinationLabel: ref.externalId,
    };
  }
  try {
    return await entry.inspectDeleteClose(inst.config, ref, ctx, opts);
  } catch (err) {
    return {
      supported: false,
      reasonCode: "upstream_error",
      unsupportedReason: err instanceof Error ? err.message : String(err),
      destinationLabel: ref.externalId,
    };
  }
}

/** Optional read-only preflight before commenting on comment-first providers. */
export async function preflightDeleteCloseWith(
  inst: TaskSourceInstance,
  input: DeleteCloseActionInput,
  ctx: WritebackContext,
): Promise<DeleteClosePreflightResult> {
  const preflight = TASK_SOURCES[inst.kind]?.preflightDeleteClose;
  if (!preflight) {
    return {
      ok: true,
      alreadyClosed: false,
      resolvedTargetName: input.jiraTargetStatus?.trim() || input.githubCloseReason || "",
      resolvedTransitionId: input.jiraTransitionId ?? null,
    };
  }
  try {
    return await preflight(inst.config, input, ctx);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Post an explicit operator-supplied closing reason comment for a backlog deletion. */
export async function commentDeleteCloseWith(
  inst: TaskSourceInstance,
  input: DeleteCloseCommentInput,
  ctx: WritebackContext,
): Promise<WritebackResult> {
  const comment = TASK_SOURCES[inst.kind]?.commentDeleteClose;
  if (!comment) {
    return {
      error: `${inst.kind} cannot post a closing comment`,
      outcomeUnknown: false,
      detail: null,
    };
  }
  try {
    return await comment(inst.config, input, ctx);
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      outcomeUnknown: false,
      detail: null,
    };
  }
}

/** Close/resolve one upstream item during operator-authorized backlog deletion. */
export async function closeDeleteItemWith(
  inst: TaskSourceInstance,
  input: DeleteCloseActionInput,
  ctx: WritebackContext,
): Promise<DeleteCloseActionResult> {
  const close = TASK_SOURCES[inst.kind]?.closeDeleteItem;
  if (!close) {
    return {
      error: `${inst.kind} cannot close its items`,
      outcomeUnknown: false,
      detail: null,
      alreadyClosed: false,
    };
  }
  try {
    return await close(inst.config, input, ctx);
  } catch (err) {
    return {
      error: err instanceof Error ? err.message : String(err),
      outcomeUnknown: false,
      detail: null,
      alreadyClosed: false,
    };
  }
}

/** Existing links use the same registry and configuration boundary as discovery. */
export async function readLinkedSource(inst: TaskSourceInstance, refs: TaskSourceRef[], ctx: SweepContext): Promise<LinkedReadResult> {
  if (refs.length > 25) return { items: [], error: "a linked refresh may read at most 25 items" };
  try { return await TASK_SOURCES[inst.kind].readLinked(inst.config, refs, ctx); }
  catch { return { items: [], error: "The linked source items could not be read. Check the source settings and sweep again." }; }
}
