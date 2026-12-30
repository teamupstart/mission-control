import { useEffect, useState } from "react";
import { messageOf } from "../workflows/workflowApi.ts";

/** Reads a stored text and hands it to whatever draws it. Mount it when it is opened. */
export function StoredFile({ url, children }: {
  url: string;
  children: (text: string) => React.ReactNode;
}): React.JSX.Element {
  const [read, setRead] = useState<{ text: string } | { error: string } | null>(null);
  useEffect(() => {
    const gone = new AbortController();
    setRead(null);
    fetch(url, { signal: gone.signal })
      .then(async (response) => {
        if (response.ok) return setRead({ text: await response.text() });
        const body = await response.json().catch(() => null) as { error?: string } | null;
        setRead({ error: body?.error ?? "This file couldn't be loaded." });
      })
      .catch((caught) => {
        if (!gone.signal.aborted) setRead({ error: messageOf(caught, "This file couldn't be loaded.") });
      });
    return () => gone.abort();
  }, [url]);
  if (!read) return <p>Loading…</p>;
  return "error" in read ? <p className="wf-run-error" role="alert">{read.error}</p> : <>{children(read.text)}</>;
}
