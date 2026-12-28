import { useCallback, useEffect, useRef, useState } from "react";
import { managedPlanPreview, type ManagedPlanRevision, type ManagedPlanCatalog } from "@shared/managed-plans.ts";
import type { ServerEvent } from "@shared/types.ts";
import { CheckoutDocument, LinkedArticle } from "./CheckoutDocument.tsx";
import { fetchFeatureFlags, fetchSessionFiles } from "../lib/api.ts";
import { HTML_PREVIEW_LINK_MESSAGE, HTML_PREVIEW_SANDBOX, htmlPreviewSource, inlinePreviewStyles } from "../lib/htmlPreview.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { CHECKOUT_FRAGMENT_PREFIX } from "@shared/checkout-links.ts";
import { checkoutLinkTarget, mayNameCheckoutFile, workspaceAssetPath } from "../lib/workspaceLinks.ts";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";

// Standalone readers have no dashboard provider. Elect one tab to hold the HTTP/1.1
// stream. Closing it releases the lock and the next tab gets a fresh snapshot.
function subscribeReaderFlags(update: (flags: FeatureFlagsConfig) => void): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  const key = "mission.plan-reader.flags";
  let channel: BroadcastChannel | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const poll = async () => {
    if (signal.aborted) return;
    try {
      const response = await fetchFeatureFlags();
      if (!signal.aborted && response) update(response.config);
    } catch { /* Retry after a daemon restart. */ }
    if (!signal.aborted) timer = setTimeout(poll, 5000);
  };

  async function subscribe() {
    const bus = new BroadcastChannel(key);
    channel = bus;
    let latest: FeatureFlagsConfig | undefined;
    bus.onmessage = ({ data }: MessageEvent<FeatureFlagsConfig | "snapshot">) => {
      if (data === "snapshot") {
        if (latest) bus.postMessage(latest);
      } else if (!latest) {
        update(data);
      }
    };
    bus.postMessage("snapshot");
    await navigator.locks.request(key, { signal }, () => new Promise<void>((release) => {
      const events = new EventSource("/events");
      events.onmessage = (event) => {
        let message: ServerEvent;
        try {
          message = JSON.parse(event.data) as ServerEvent;
        } catch {
          return;
        }
        if (message.type === "snapshot") latest = message.featureFlags ?? FEATURE_FLAGS_DEFAULTS;
        else if (message.type === "feature_flags") latest = message.config;
        else return;
        update(latest);
        bus.postMessage(latest);
      };
      signal.addEventListener("abort", () => {
        events.close();
        release();
      }, { once: true });
    }));
  }

  // Without cross-tab coordination, use short requests instead of a stream per tab.
  void subscribe().catch(() => {
    channel?.close();
    void poll();
  });
  return () => {
    controller.abort();
    channel?.close();
    clearTimeout(timer);
  };
}

/** A reader URL carrying the session it was opened from, when there is one. */
export function withReaderSession(href: string, session: string | null | undefined): string {
  return session ? `${href}&session=${encodeURIComponent(session)}` : href;
}

/** The bundle file a relative link inside the plan names, or null. */
function bundleFileFor(href: string, plan: ManagedPlanRevision | null): string | null {
  if (!href || /^[a-z]+:|^\/\//i.test(href) || href.startsWith("#")) return null;
  const name = new URL(href, "https://plan.invalid/").pathname.slice(1);
  return plan?.manifest.files.some((f) => f.name === name) ? name : null;
}

/** The session's checkout listing, which decides what a checkout link opens. */
type CheckoutListing =
  | { state: "loading" }
  | { state: "failed"; error: string }
  | { state: "ready"; paths: ReadonlySet<string> };

/**
 * Same sandbox as Files and Archives, with exact bundle membership for navigation.
 *
 * Opened from a session's Files tab, the reader also knows that session (`session`), and a
 * plan's link to a file in its checkout - a mock-up above all - previews that file here, in the
 * same sandbox, by the rule review cards use (`checkoutLinkTarget`: the whole href must name a
 * listed file). The plan's Markdown links a file by its path; its HTML, which save and archives
 * hold to bundle-only relative links, uses the `#checkout:<path>` fragment form. The plan's own bundle files win over a checkout file of the same name. Without a
 * session, only bundle links navigate, as before.
 */
export function ManagedPlanReader({
  id,
  revision,
  session = null,
}: {
  id: string;
  revision: number;
  session?: string | null;
}): React.JSX.Element {
  const [plan, setPlan] = useState<ManagedPlanRevision | null>(null);
  const [file, setFile] = useState("plan.html");
  const [refresh, setRefresh] = useState(0);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flags, setFlags] = useState<FeatureFlagsConfig>(FEATURE_FLAGS_DEFAULTS);
  useEffect(() => subscribeReaderFlags(setFlags), []);
  const [listing, setListing] = useState<CheckoutListing | null>(session ? { state: "loading" } : null);
  const [listingAttempt, setListingAttempt] = useState(0);
  // A checkout link clicked before the listing arrived, followed once it does.
  const [pendingLink, setPendingLink] = useState<string | null>(null);
  // A `#checkout:` link the listing does not hold. Its click is already cancelled by the preview
  // bridge, so without this it would do nothing and say nothing.
  const [missingLink, setMissingLink] = useState<string | null>(null);
  const [checkoutPath, setCheckout] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const base = `/api/plans/${encodeURIComponent(id)}/${revision}`;
  const checkoutPaths = listing?.state === "ready" ? listing.paths : null;
  useEffect(() => {
    if (!session) return;
    let live = true;
    setListing({ state: "loading" });
    void fetchSessionFiles(session).then((result) => {
      if (!live) return;
      setListing(result.ok
        ? { state: "ready", paths: new Set(result.files.map((entry) => entry.path)) }
        : { state: "failed", error: result.error });
    }).catch((e: Error) => { if (live) setListing({ state: "failed", error: e.message }); });
    return () => { live = false; };
  }, [listingAttempt, session]);
  // Choosing a plan file always shows it, so it also closes any checkout preview open over it.
  const openFile = useCallback((name: string) => {
    // A newer choice than any link still waiting for the listing, so that link is dropped.
    setPendingLink(null);
    setMissingLink(null);
    setCheckout(null);
    setFile(name);
  }, []);
  /**
   * Follow one link from what the reader is showing, or report that it is not ours.
   *
   * From the plan: a bundle file first, then a checkout file. From a previewed checkout file:
   * a sibling it links relative to itself, such as another variant of the same mock-up.
   */
  const follow = useCallback((href: string): boolean => {
    setMissingLink(null);
    if (!checkoutPath) {
      const name = bundleFileFor(href, plan);
      if (name) {
        openFile(name);
        return true;
      }
    }
    if (listing?.state === "loading" && mayNameCheckoutFile(href)) {
      setPendingLink(href);
      return true;
    }
    const fragment = href.startsWith(CHECKOUT_FRAGMENT_PREFIX);
    const target = !checkoutPaths ? null
      : checkoutPath && !fragment
        ? workspaceAssetPath(href, checkoutPath)
        : checkoutLinkTarget(href, checkoutPaths)?.path ?? null;
    if (target && checkoutPaths?.has(target)) {
      if (target !== checkoutPath) setCheckout(target);
      return true;
    }
    // Only a listing that answered can say a file is absent; a failed one is reported on its own.
    if (fragment && (listing === null || listing.state === "ready")) setMissingLink(href.slice(CHECKOUT_FRAGMENT_PREFIX.length));
    return false;
  }, [checkoutPath, checkoutPaths, listing, openFile, plan]);
  useEffect(() => {
    if (!pendingLink || listing?.state === "loading") return;
    setPendingLink(null);
    follow(pendingLink);
  }, [follow, listing?.state, pendingLink]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(base, { signal: controller.signal }).then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      setPlan(body);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base, refresh]);
  useEffect(() => {
    if (!plan) return;
    const controller = new AbortController();
    setText(null); setError(null);
    const read = async (name: string): Promise<string> => {
      const response = await fetch(`${base}/files/${encodeURIComponent(name)}`, { signal: controller.signal });
      if (!response.ok) throw new Error((await response.json()).error);
      return response.text();
    };
    void read(file).then(async (body) => {
      if (file.endsWith(".html")) {
        body = await inlinePreviewStyles(body, file, async (name) => plan.manifest.files.some((f) => f.name === name) ? read(name) : null);
      }
      if (!controller.signal.aborted) setText(body);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base, file, plan]);
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== HTML_PREVIEW_LINK_MESSAGE || typeof event.data.href !== "string") return;
      follow(event.data.href as string);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [follow]);
  const source = plan?.manifest.files.find((f) => f.name === file)?.source;
  return <FeatureFlagsContext.Provider value={flags}><main className="managed-plan-reader">
    <header>
      <Tooltip label="Return to the Mission Control dashboard"><a href="/">Mission Control</a></Tooltip>
      <h1>{plan?.manifest.slug ?? "Managed plan"}</h1>
      <p>Revision {revision} · {plan?.manifest.policy.storage === "local" ? "Complete bundle retained locally; no plan files in Git" : plan?.manifest.policy.commitPlanHtml ? "Markdown and HTML included in Git" : "Markdown in Git; HTML retained locally"}</p>
      {plan && revision > 1 && <nav aria-label="Plan revision history"><Tooltip label={`Open the retained plan at revision ${revision - 1}`}><a href={withReaderSession(managedPlanPreview(id, revision - 1), session)}>Previous revision</a></Tooltip></nav>}
      <p role="status">{plan?.manifest.policy.storage === "local" ? plan.readiness?.reason ?? "Saved locally. Waiting for final approval and applicable validation." : "Saved for review. Publication still requires the planning pull request to merge."}</p>
      {plan?.manifest.policy.storage === "local" && <Tooltip label="Read the current approval and publication receipt for this exact revision"><button className="btn" onClick={() => setRefresh((n) => n + 1)}>Refresh publication status</button></Tooltip>}
      {source && <p>Rendering of <Tooltip label="Read the source Markdown saved with this rendering"><button className="btn" onClick={() => openFile(source)}>{source}</button></Tooltip> at this exact revision.</p>}
      <nav aria-label="Plan revision files">{plan?.manifest.files.map((entry) => <Tooltip key={entry.name} label={`Read ${entry.name} from revision ${revision}`}><button className="btn" aria-current={file === entry.name ? "page" : undefined} onClick={() => openFile(entry.name)}>{entry.name}</button></Tooltip>)}</nav>
    </header>
    {listing?.state === "failed" && <p role="alert">
      Could not list this session's checkout files, so links to them cannot open here: {listing.error}{" "}
      <Tooltip label="Ask for the session's checkout file list again"><button className="btn" onClick={() => { setMissingLink(null); setListingAttempt((n) => n + 1); }}>Retry</button></Tooltip>
    </p>}
    {missingLink !== null && <p role="status">{session
      ? `${decodeLinkText(missingLink)} is not in this session's checkout.`
      : `${decodeLinkText(missingLink)} is a checkout file. Open this plan from its session's Files tab to preview it.`}</p>}
    {checkoutPath && session ? <section className="managed-plan-checkout" aria-label={`Checkout file ${checkoutPath}`}>
      <p>
        <Tooltip label="Return to the plan document this link came from"><button className="btn" onClick={() => setCheckout(null)}>Back to the plan</button></Tooltip>
        {" "}Previewing <code>{checkoutPath}</code> from the session's checkout. Open it in the session's Files tab to edit or comment.
      </p>
      <CheckoutDocument session={session} path={checkoutPath} frame={frame} onLink={follow} />
    </section> : <>
      {error && <p role="alert">{error}</p>}
      {text !== null && !error && (file.endsWith(".html") ? <iframe ref={frame} title={`Plan preview: ${file}`} sandbox={HTML_PREVIEW_SANDBOX} srcDoc={htmlPreviewSource(text)} /> : file.endsWith(".md") ? (
        <LinkedArticle onLink={follow}><Markdown copyButton>{text}</Markdown></LinkedArticle>
      ) : <pre>{text}</pre>)}
    </>}
  </main></FeatureFlagsContext.Provider>;
}

/** A link's path for display, decoded when it decodes. */
function decodeLinkText(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Explicit refresh avoids a new browser poll or another session-file namespace. */
export function ManagedPlanLinks({ sessionId }: { sessionId: string }): React.JSX.Element {
  const [plans, setPlans] = useState<ManagedPlanRevision[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [cursor, setCursor] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(null);
    if (!cursor) { setPlans([]); setNextCursor(null); }
    void fetch(`/api/sessions/${encodeURIComponent(sessionId)}/plans${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { signal: controller.signal }).then(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      if (controller.signal.aborted) return;
      const page = body as ManagedPlanCatalog;
      setPlans((previous) => cursor ? [...new Map([...previous, ...page.plans].map((plan) => [plan.manifest.planId, plan])).values()] : page.plans);
      setNextCursor(page.nextCursor);
    }).catch((e: Error) => { if (!controller.signal.aborted) setError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [sessionId, refresh, cursor]);
  return <section aria-label="Managed plans" aria-busy={loading}>
    <Tooltip label="Load the latest saved plan revisions for this session's repositories"><button className="btn" onClick={() => { setCursor(null); setRefresh((n) => n + 1); }}>Refresh managed plans</button></Tooltip>
    <p role="status">{loading ? "Loading saved plans…" : `${plans.length} saved plans loaded.${nextCursor ? " More available." : ""}`}</p>
    {nextCursor && <Tooltip label="Load the next page of saved plans"><button className="btn" disabled={loading} onClick={() => { setCursor(nextCursor); setRefresh((n) => n + 1); }}>Load more managed plans</button></Tooltip>}
    {error && <p role="alert">{error}</p>}
    {plans.map((plan) => <p key={plan.manifest.planId}><Tooltip label="Open this exact saved plan revision in a new tab"><a href={withReaderSession(plan.preview, sessionId)} target="_blank" rel="noreferrer">{plan.manifest.slug} · revision {plan.manifest.revision}</a></Tooltip></p>)}
  </section>;
}
