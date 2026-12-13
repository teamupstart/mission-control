import { useCallback } from "react";
import type { WorkspaceLinkHandler, WorkspacePaths } from "../components/Markdown.tsx";
import { checkoutLinkTarget } from "./workspaceLinks.ts";

/** Open one checkout file in the session's Files viewer, at a line when the link named one. */
export type OpenCheckoutPath = (path: string, line?: number | null) => void;

/**
 * The `Markdown` props that make an agent's text open checkout files in Files.
 *
 * Shared by every review surface that shows an agent's Markdown with a session behind it - a
 * question's context (`QuestionBody`) and a plan or decisions body (`PlanView`) - so a link is
 * claimed by one rule wherever the operator reads it: `checkoutLinkTarget`, which takes an href
 * only when the whole of it names a file in the session's listing. Bare paths in the prose are
 * linked too (`filePaths`), by the same membership test.
 *
 * Both props are absent until the caller has a listing AND somewhere to open a file, so a
 * surface without a session renders exactly the inert Markdown it always did.
 *
 * The handler is stable across renders while its inputs are, because `Markdown`'s memo
 * compares it by identity.
 */
export function useCheckoutLinks(
  paths: ReadonlySet<string> | null | undefined,
  onOpenPath: OpenCheckoutPath | undefined,
): { onLinkClick: WorkspaceLinkHandler | undefined; filePaths: WorkspacePaths } {
  const onLink = useCallback<WorkspaceLinkHandler>((href, probe) => {
    const target = paths && onOpenPath ? checkoutLinkTarget(href, paths) : null;
    if (!target) return false;
    if (!probe) onOpenPath!(target.path, target.line);
    return true;
  }, [onOpenPath, paths]);
  const linked = Boolean(paths && onOpenPath);
  return { onLinkClick: linked ? onLink : undefined, filePaths: linked ? paths! : null };
}
