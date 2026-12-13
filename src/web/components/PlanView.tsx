import { useCheckoutLinks, type OpenCheckoutPath } from "../lib/checkoutLinks.ts";
import { Markdown } from "./Markdown.tsx";

/**
 * Render an agent-shared plan as GitHub-flavored markdown.
 *
 * Given the session's checkout listing and somewhere to open a file, a link or bare path that
 * names a checkout file - a plan's mock-ups above all - opens it in that session's Files viewer,
 * by the rule a question's context uses (`useCheckoutLinks`). Without them (reports, revision
 * history) the plan renders exactly as before.
 */
export function PlanView({
  markdown,
  paths = null,
  onOpenPath,
}: {
  markdown: string;
  paths?: ReadonlySet<string> | null;
  onOpenPath?: OpenCheckoutPath;
}): React.JSX.Element {
  const { onLinkClick, filePaths } = useCheckoutLinks(paths, onOpenPath);
  return (
    <div className="markdown">
      <Markdown copyButton onLinkClick={onLinkClick} filePaths={filePaths}>{markdown}</Markdown>
    </div>
  );
}
