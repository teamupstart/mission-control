import { useCallback, useEffect, useRef } from "react";
import type { WorkspaceLinkHandler, WorkspacePaths } from "../components/Markdown.tsx";
import { checkoutLinkTarget, couldBeCheckoutLink } from "./workspaceLinks.ts";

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
 * Both props are absent while the caller has nowhere to open a file, so a surface without a
 * session renders exactly the inert Markdown it always did. With an opener but no listing yet,
 * the handler answers a link with a check that settles when the listing arrives: a relative link
 * left without a handler is a plain anchor, and a click on it made the browser follow the href,
 * reloading the dashboard and closing whatever held the link. `Markdown` holds such a click and
 * opens the file once the check says it is one. Bare paths in the prose are linked only once the
 * listing is known.
 *
 * The handler is stable across renders while its inputs are, because `Markdown`'s memo
 * compares it by identity.
 */
export function useCheckoutLinks(
  paths: ReadonlySet<string> | null | undefined,
  onOpenPath: OpenCheckoutPath | undefined,
): { onLinkClick: WorkspaceLinkHandler | undefined; filePaths: WorkspacePaths } {
  // Checks asked before the listing arrived, settled by it, or declined if this surface goes away.
  const waiting = useRef<{ href: string; settle: (isFile: boolean) => void }[]>([]);
  useEffect(() => {
    if (!paths) return;
    for (const { href, settle } of waiting.current.splice(0)) settle(checkoutLinkTarget(href, paths) !== null);
  }, [paths]);
  useEffect(() => () => {
    for (const { settle } of waiting.current.splice(0)) settle(false);
  }, []);
  const onLink = useCallback<WorkspaceLinkHandler>((href, probe) => {
    if (!onOpenPath) return false;
    if (!paths) {
      // A web link or an in-page anchor is never a file, so it is declined now and keeps its own
      // behaviour (a new tab, a scroll) rather than waiting on a listing it does not need.
      if (!couldBeCheckoutLink(href)) return false;
      return new Promise<boolean>((settle) => { waiting.current.push({ href, settle }); });
    }
    const target = checkoutLinkTarget(href, paths);
    if (!target) return false;
    if (!probe) onOpenPath(target.path, target.line);
    return true;
  }, [onOpenPath, paths]);
  return {
    onLinkClick: onOpenPath ? onLink : undefined,
    filePaths: paths && onOpenPath ? paths : null,
  };
}
