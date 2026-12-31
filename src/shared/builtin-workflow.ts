/**
 * Durable identities for Workflows that ship with Mission Control.
 *
 * This module is browser-safe because the default dispatch config is shared by the daemon
 * and dashboard. Slugs and the ids derived from them are append-only: workflow version ids
 * are persisted by bindings and runs.
 */
export const BUILTIN_WORKFLOW_ID_PREFIX = "builtin-workflow:";

export function builtinWorkflowId(slug: string): string {
  return `${BUILTIN_WORKFLOW_ID_PREFIX}${slug}`;
}

/**
 * The same six workflows for the second engine (`docs/workflows-v2.md`). The prefix alone says
 * which engine runs one, so an id never needs a catalog to be routed.
 */
export const BUILTIN_WORKFLOW_V2_ID_PREFIX = "builtin-workflow-v2:";

export function builtinWorkflowV2Id(slug: string): string {
  return `${BUILTIN_WORKFLOW_V2_ID_PREFIX}${slug}`;
}

/** Whether an id names a workflow that ships with Mission Control, for either engine. */
export function isBuiltinWorkflowId(workflowId: string): boolean {
  return workflowId.startsWith(BUILTIN_WORKFLOW_ID_PREFIX) || workflowId.startsWith(BUILTIN_WORKFLOW_V2_ID_PREFIX);
}

/** The V2 built-in with the same name as a V1 one, or null for any other id. */
export function v2TwinOf(workflowId: string): string | null {
  return workflowId.startsWith(BUILTIN_WORKFLOW_ID_PREFIX)
    ? builtinWorkflowV2Id(workflowId.slice(BUILTIN_WORKFLOW_ID_PREFIX.length)) : null;
}

/** The V1 built-in with the same name as a V2 one, or null for any other id. */
export function v1TwinOf(workflowId: string): string | null {
  return workflowId.startsWith(BUILTIN_WORKFLOW_V2_ID_PREFIX)
    ? builtinWorkflowId(workflowId.slice(BUILTIN_WORKFLOW_V2_ID_PREFIX.length)) : null;
}

/** The synthetic version id a binding or run stores. Append-only, per version. */
export function builtinWorkflowVersionId(slug: string, version: number): string {
  return `${builtinWorkflowId(slug)}@${version}`;
}

/**
 * The workflow and version number inside a built-in version id, or null for any other id.
 *
 * The inverse of `builtinWorkflowVersionId`, and it lives beside it so the two cannot drift.
 * Surfaces that hold only a version id - a binding, a run, a conflict notice - need to SAY
 * which workflow that is, and a built-in's rows exist nowhere to join against. Parsing the id
 * this module already defines is the one honest answer available without a catalog lookup.
 *
 * `lastIndexOf` rather than a split: the slug is append-only but not guaranteed `@`-free, and
 * the version is always the final segment. An operator workflow's id is a UUID with no
 * prefix, so it returns null and callers fall back to naming it from the catalog.
 */
export function parseBuiltinWorkflowVersionId(
  versionId: string,
): { workflowId: string; version: number } | null {
  const prefix = [BUILTIN_WORKFLOW_ID_PREFIX, BUILTIN_WORKFLOW_V2_ID_PREFIX].find((known) => versionId.startsWith(known));
  if (!prefix) return null;
  const at = versionId.lastIndexOf("@");
  if (at <= prefix.length) return null;
  const version = Number(versionId.slice(at + 1));
  if (!Number.isInteger(version) || version < 1) return null;
  return { workflowId: versionId.slice(0, at), version };
}

export const NO_MISTAKES_REVIEW_WORKFLOW_SLUG = "no-mistakes-review";
export const NO_MISTAKES_REVIEW_WORKFLOW_ID =
  builtinWorkflowId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG);

export const GENERAL_REVIEW_WORKFLOW_SLUG = "general-review";
export const BUG_FIX_REVIEW_WORKFLOW_SLUG = "bug-fix-review";
export const PLAN_VALIDATION_WORKFLOW_SLUG = "plan-validation";
export const BUG_FIX_REVIEW_WORKFLOW_ID = builtinWorkflowId(BUG_FIX_REVIEW_WORKFLOW_SLUG);
export const PLAN_VALIDATION_WORKFLOW_ID = builtinWorkflowId(PLAN_VALIDATION_WORKFLOW_SLUG);

export const LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG = "local-plan-validation";
export const LOCAL_PLAN_VALIDATION_WORKFLOW_ID = builtinWorkflowId(LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG);

export const DOCUMENTATION_REVIEW_WORKFLOW_SLUG = "documentation-review";
export const DOCUMENTATION_REVIEW_WORKFLOW_ID = builtinWorkflowId(DOCUMENTATION_REVIEW_WORKFLOW_SLUG);
