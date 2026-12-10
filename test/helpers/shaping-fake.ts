// The task shaping routes of the fake daemon (`createFakeDaemon`), as far as `mctl setup` and
// `mctl doctor` use them: the config read, the upsert, settings and enable intents, and the dry
// run. Like the real routes they answer 404 while `task-shaping` is off, an upsert stores the
// shaper off with a fresh revision, and an intent whose `expect` is not the current revision is
// refused with 409 `shaper_changed`.

export interface FakeShapingOutcome {
  outcome: "ok" | "degraded" | "failed" | "timed_out" | "invalid" | "unavailable";
  reason?: string;
  entries?: number;
}

export interface FakeShapingState {
  caller: string;
  shapers: Array<Record<string, unknown> & { id: string }>;
  overrides: Record<string, boolean>;
  revisions: Record<string, string>;
}

export interface FakeShaping {
  state: FakeShapingState;
  /** What the next dry runs answer for a shaper id; default `ok` with one entry. */
  setDryRun: (answer: (id: string) => FakeShapingOutcome) => void;
  /** Ids in the order they were dry-run, and the bodies the dry runs were sent. */
  dryRuns: Array<{ id: string; repository: string; expect?: string; prompt?: string }>;
  handle: (method: string, path: string, body: unknown, flagOn: boolean) => { status: number; body: unknown } | null;
}

export function createFakeShaping(): FakeShaping {
  const state: FakeShapingState = { caller: "", shapers: [], overrides: {}, revisions: {} };
  let generation = 0;
  let dryRun: (id: string) => FakeShapingOutcome = () => ({ outcome: "ok", entries: 1 });
  const dryRuns: FakeShaping["dryRuns"] = [];
  const view = () => ({
    config: {
      caller: { user: state.caller }, limits: {}, shapers: state.shapers, overrides: { ...state.overrides },
      order: [], revisions: { ...state.revisions },
    },
  });
  const changed = (expect: unknown, id: string) => expect !== undefined && expect !== state.revisions[id];

  return {
    state,
    dryRuns,
    setDryRun: (answer) => { dryRun = answer; },
    handle: (method, path, body, flagOn) => {
      if (path !== "/api/shaping" && path !== "/api/shaping/test") return null;
      if (!flagOn) return { status: 404, body: { error: "This feature is disabled.", feature: "task-shaping" } };
      if (method === "GET" && path === "/api/shaping") return { status: 200, body: view() };
      const intent = (body ?? {}) as Record<string, unknown>;
      if (method === "POST" && path === "/api/shaping/test") {
        const id = String(intent.id);
        if (!state.shapers.some((shaper) => shaper.id === id)) return { status: 404, body: { error: "unknown_shaper" } };
        if (changed(intent.expect, id)) return { status: 409, body: { error: "shaper_changed", reason: "changed" } };
        dryRuns.push({ id, repository: String(intent.repository), ...(typeof intent.expect === "string" ? { expect: intent.expect } : {}), ...(typeof intent.prompt === "string" ? { prompt: intent.prompt } : {}) });
        const answer = dryRun(id);
        const summary = { id, label: id, stage: "select", origin: "registered", sha256: null, outcome: answer.outcome, reason: answer.reason ?? null, durationMs: 1, entries: answer.entries ?? 0, bytes: 0, truncated: false, redacted: false, version: null };
        return { status: 200, body: { summary: { state: answer.outcome === "ok" ? "ok" : "degraded", at: 0, durationMs: 1, entries: summary.entries, bytes: 0, truncated: false, shapers: [summary] }, section: "", entries: [] } };
      }
      if (method !== "PUT") return { status: 405, body: { error: "method" } };
      switch (intent.kind) {
        case "upsert": {
          const shaper = intent.shaper as FakeShapingState["shapers"][number];
          state.shapers = [...state.shapers.filter((entry) => entry.id !== shaper.id), shaper];
          state.overrides[shaper.id] = false;
          state.revisions[shaper.id] = `rev-${++generation}`;
          return { status: 200, body: view() };
        }
        case "settings": {
          const caller = intent.caller as { user?: string } | undefined;
          if (caller?.user !== undefined) state.caller = caller.user;
          return { status: 200, body: view() };
        }
        case "enable": {
          const id = String(intent.id);
          if (changed(intent.expect, id)) return { status: 409, body: { error: "shaper_changed", reason: "changed" } };
          state.overrides[id] = intent.enabled === true;
          return { status: 200, body: view() };
        }
        default:
          return { status: 400, body: { error: "invalid_intent" } };
      }
    },
  };
}
