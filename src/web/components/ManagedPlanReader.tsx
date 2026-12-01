import { useEffect, useRef, useState } from "react";
import { managedPlanPreview, type ManagedPlanRevision, type ManagedPlanCatalog } from "@shared/managed-plans.ts";
import { HTML_PREVIEW_LINK_MESSAGE, HTML_PREVIEW_SANDBOX, htmlPreviewSource, inlinePreviewStyles } from "../lib/htmlPreview.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "@shared/feature-flags.ts";
import { FeatureFlagsContext } from "../useFeatureFlag.ts";
import { Markdown } from "./Markdown.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** Same sandbox as Files and Archives, with exact bundle membership for navigation. */
export function ManagedPlanReader({ id, revision }: { id: string; revision: number }): React.JSX.Element {
  const [plan, setPlan] = useState<ManagedPlanRevision | null>(null);
  const [file, setFile] = useState("plan.html");
  const [refresh, setRefresh] = useState(0);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // This page is mounted instead of the dashboard, so no event stream feeds the flag provider.
  // Read the stored choices once instead; until they arrive, or if they cannot be read, every
  // preview is off, which is what a reader with no provider already gets.
  const [flags, setFlags] = useState<FeatureFlagsConfig>(FEATURE_FLAGS_DEFAULTS);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/feature-flags", { signal: controller.signal })
      .then(async (response) => response.ok ? (await response.json()) as { config: FeatureFlagsConfig } : null)
      .then((body) => { if (body?.config) setFlags(body.config); })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  const frame = useRef<HTMLIFrameElement>(null);
  const base = `/api/plans/${encodeURIComponent(id)}/${revision}`;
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
    const follow = (event: MessageEvent): void => {
      if (event.source !== frame.current?.contentWindow || event.data?.type !== HTML_PREVIEW_LINK_MESSAGE || typeof event.data.href !== "string") return;
      const href = event.data.href as string;
      if (/^[a-z]+:|^\/\//i.test(href) || href.startsWith("#")) return;
      const name = new URL(href, "https://plan.invalid/").pathname.slice(1);
      if (plan?.manifest.files.some((f) => f.name === name)) setFile(name);
    };
    window.addEventListener("message", follow);
    return () => window.removeEventListener("message", follow);
  }, [plan]);
  const source = plan?.manifest.files.find((f) => f.name === file)?.source;
  return <FeatureFlagsContext.Provider value={flags}><main className="managed-plan-reader">
    <header>
      <Tooltip label="Return to the Mission Control dashboard"><a href="/">Mission Control</a></Tooltip>
      <h1>{plan?.manifest.slug ?? "Managed plan"}</h1>
      <p>Revision {revision} · {plan?.manifest.policy.storage === "local" ? "Complete bundle retained locally; no plan files in Git" : plan?.manifest.policy.commitPlanHtml ? "Markdown and HTML included in Git" : "Markdown in Git; HTML retained locally"}</p>
      {plan && revision > 1 && <nav aria-label="Plan revision history"><Tooltip label={`Open the retained plan at revision ${revision - 1}`}><a href={managedPlanPreview(id, revision - 1)}>Previous revision</a></Tooltip></nav>}
      <p role="status">{plan?.manifest.policy.storage === "local" ? plan.readiness?.reason ?? "Saved locally. Waiting for final approval and applicable validation." : "Saved for review. Publication still requires the planning pull request to merge."}</p>
      {plan?.manifest.policy.storage === "local" && <Tooltip label="Read the current approval and publication receipt for this exact revision"><button className="btn" onClick={() => setRefresh((n) => n + 1)}>Refresh publication status</button></Tooltip>}
      {source && <p>Rendering of <Tooltip label="Read the source Markdown saved with this rendering"><button className="btn" onClick={() => setFile(source)}>{source}</button></Tooltip> at this exact revision.</p>}
      <nav aria-label="Plan revision files">{plan?.manifest.files.map((entry) => <Tooltip key={entry.name} label={`Read ${entry.name} from revision ${revision}`}><button className="btn" aria-current={file === entry.name ? "page" : undefined} onClick={() => setFile(entry.name)}>{entry.name}</button></Tooltip>)}</nav>
    </header>
    {error && <p role="alert">{error}</p>}
    {text !== null && !error && (file.endsWith(".html") ? <iframe ref={frame} title={`Plan preview: ${file}`} sandbox={HTML_PREVIEW_SANDBOX} srcDoc={htmlPreviewSource(text)} /> : file.endsWith(".md") ? (
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- Delegated link handling: Enter on a link fires the same click, and the document keeps its article role.
      <article className="markdown" onClick={(event) => {
      const href = (event.target as Element).closest("a")?.getAttribute("href");
      if (!href || /^[a-z]+:|^\/\//i.test(href) || href.startsWith("#")) return;
      const name = new URL(href, "https://plan.invalid/").pathname.slice(1);
      if (plan?.manifest.files.some((f) => f.name === name)) { event.preventDefault(); setFile(name); }
    }}><Markdown copyButton>{text}</Markdown></article>
    ) : <pre>{text}</pre>)}
  </main></FeatureFlagsContext.Provider>;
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
    {plans.map((plan) => <p key={plan.manifest.planId}><Tooltip label="Open this exact saved plan revision in a new tab"><a href={plan.preview} target="_blank" rel="noreferrer">{plan.manifest.slug} · revision {plan.manifest.revision}</a></Tooltip></p>)}
  </section>;
}
