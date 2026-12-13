import { checkoutLinkTarget } from "../lib/workspaceLinks.ts";
import { useCheckoutLinks, type OpenCheckoutPath } from "../lib/checkoutLinks.ts";
import { Markdown } from "./Markdown.tsx";

/**
 * The checkout file an href names, or null.
 *
 * A path the agent typed is marked up with its own text as the href (`rehypeWorkspacePaths`),
 * so `docs/plan.md:12` arrives here whole. A link the agent wrote as Markdown arrives the same
 * way. Both resolve through `checkoutLinkTarget`, and only when the WHOLE href is that path
 * (give or take `./`, `:line`, `#fragment`): `matchCheckoutPaths` alone would find a file inside
 * a longer URL.
 */
export function questionLinkPath(href: string, paths: ReadonlySet<string>): string | null {
  return checkoutLinkTarget(href, paths)?.path ?? null;
}

/**
 * The body of an `input` review: the agent's question past the heading, then its context.
 *
 * It renders through the shared `Markdown` component, so the bullets, headings and code an agent
 * writes arrive as lists, headings and code rather than one block of text. Single newlines stay
 * line breaks (`breaks`), so a plain-text body reads as written. Checkout paths still open Files,
 * claimed by `useCheckoutLinks` - the rule plan and decisions bodies share. The caller's class
 * owns the box, so a surface keeps its own type size and spacing.
 */
export function QuestionBody({
  text,
  className,
  paths = null,
  onOpenPath,
}: {
  text: string;
  className: string;
  paths?: ReadonlySet<string> | null;
  onOpenPath?: OpenCheckoutPath;
}): React.JSX.Element {
  const { onLinkClick, filePaths } = useCheckoutLinks(paths, onOpenPath);
  return (
    <div className={`${className} markdown question-markdown`}>
      <Markdown breaks onLinkClick={onLinkClick} filePaths={filePaths}>
        {text}
      </Markdown>
    </div>
  );
}
