/**
 * The `#checkout:<path>` link form, shared by the daemon that writes it and the dashboard that
 * opens it.
 *
 * A managed plan's HTML may link only its own bundle files as relative links, because plan save
 * and archives check its page against the files the bundle holds. A plan still points at files in
 * its checkout - a mock-up under `docs/mockups/` above all - so save stores each such link as this
 * fragment (`checkoutLinksAsFragments` in `src/server/archives/html.ts`), which both checks admit
 * unchanged. The preview bridge posts it to the parent (`htmlPreview.ts`), and the dashboard
 * resolves it against the session's listing (`checkoutFragmentPath` in `workspaceLinks.ts`).
 *
 * The encoding is per path segment, so `/` stays a separator and every other reserved character
 * (`#`, `?`, `%`, `:` and spaces) survives a round trip through an `href` attribute.
 */
export const CHECKOUT_FRAGMENT_PREFIX = "#checkout:";

/** A checkout-relative path as an href path: each segment percent-encoded, `/` kept. */
export function checkoutPathHref(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** The `#checkout:` link naming one checkout-relative path. */
export function checkoutFragmentHref(path: string): string {
  return `${CHECKOUT_FRAGMENT_PREFIX}${checkoutPathHref(path)}`;
}

/**
 * The decoded text a `#checkout:` link carries, or null when the href is not one or does not
 * decode. Shape only: the caller normalizes it and asks its listing whether the file exists.
 */
export function checkoutFragmentText(href: string): string | null {
  if (!href.startsWith(CHECKOUT_FRAGMENT_PREFIX)) return null;
  try {
    return decodeURIComponent(href.slice(CHECKOUT_FRAGMENT_PREFIX.length));
  } catch {
    return null;
  }
}
