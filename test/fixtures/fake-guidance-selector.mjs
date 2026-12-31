// A stand-in for a version 1 `get_guidance` selector with coverage, saved choices, continuation and
// per-call limits, after the contract in shared-agentic-context-mcp's `docs/get-guidance.md`. Pure:
// no network, no model. Unit tests call `handle(args)` through a fake transport; the e2e server in
// `fake-guidance-mcp.mjs` (mode `selector`) serves the same object over MCP.
//
// Every repository question and task question it "asks" is counted, so a test can prove which
// launches reached it and what they cost. It keeps no state about a client: everything it knows
// about earlier work arrives in the continuation, as with the real server.
import { createHash } from "node:crypto";

const SNAPSHOT_MS = 72 * 60 * 60 * 1000;
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const second = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");

export class SelectorError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/**
 * `releases`: release tag to its nodes, `{ id, kind?: "global", body?, task_criteria?, task_threshold? }`.
 * `judge(node, args)`: the repository answer for a node, true or false. `taskJudge(node, args)`: the
 * task answer. `perCall`: repository questions one request may ask. `coverage: false` answers like a
 * server that never returns coverage (it then ignores saved choices, as such a server would).
 */
export function createFakeSelector(options = {}) {
  const catalog = options.catalog ?? "fixture-catalog";
  const releases = options.releases ?? { "v1.0.0": [{ id: "global", kind: "global" }] };
  const state = {
    default: options.default ?? Object.keys(releases)[0],
    served: new Set(Object.keys(releases)),
    perCall: options.perCall ?? Infinity,
    coverage: options.coverage ?? true,
    now: options.now ?? (() => Date.now()),
    judge: options.judge ?? (() => true),
    taskJudge: options.taskJudge ?? (() => true),
  };
  const stats = { calls: 0, repository: 0, task: 0, requests: [] };

  const nodesOf = (release) => [...releases[release]].sort((a, b) => (a.id < b.id ? -1 : 1));
  const bodyOf = (node, release) => node.body ?? `Instructions for ${node.id} (${release}).\n`;
  const digestOf = (release) => sha(`${catalog}:${release}:${JSON.stringify(nodesOf(release))}`);
  const scopeOf = (repo) => sha(`${catalog}:${repo}`);
  const cursorOf = (pin) => sha(JSON.stringify([pin.catalog, pin.version, pin.index_sha256, pin.scope, pin.started_at, pin.expires_at, pin.assessed, pin.mapping_from]));

  function handle(args) {
    stats.calls++;
    stats.requests.push(structuredClone(args));
    if (typeof args.task !== "string" || !args.repo?.name) throw new SelectorError("invalid_input", "`task` and `repo.name` are required");
    if (args.catalog !== undefined && args.catalog !== catalog) throw new SelectorError("invalid_input", "`catalog` does not match the served catalog");
    const continuation = args.continuation ?? null;
    const now = state.now();
    const release = continuation?.version ?? args.version ?? state.default;
    if (!state.served.has(release)) throw new SelectorError("unknown_version", `release ${release} is not served`);
    const nodes = nodesOf(release);
    const ordinal = new Map(nodes.map((node, at) => [node.id, at]));
    const digest = digestOf(release);
    const scope = scopeOf(args.repo.name);
    let startedAt;
    let expiresAt;
    const results = new Map(); // ordinal -> { at, yes }
    if (continuation) {
      if (continuation.index_sha256 !== digest) throw new SelectorError("invalid_cursor", "digest");
      if (continuation.scope !== scope) throw new SelectorError("invalid_cursor", "scope");
      if (cursorOf(continuation) !== continuation.cursor) throw new SelectorError("invalid_cursor", "cursor");
      if (Date.parse(continuation.expires_at) <= now) throw new SelectorError("invalid_cursor", "expired");
      startedAt = continuation.started_at;
      expiresAt = continuation.expires_at;
      for (const group of continuation.assessed) {
        for (const at of group.yes) results.set(at, { at: group.at, yes: true });
        for (const at of group.no) results.set(at, { at: group.at, yes: false });
      }
    } else {
      startedAt = second(now);
      expiresAt = second(Date.parse(startedAt) + SNAPSHOT_MS);
    }
    const honoured = state.coverage ? (args.decisions ?? {}) : {};
    const decided = new Map(Object.entries(honoured).filter(([id]) => ordinal.has(id)).map(([id, answer]) => [ordinal.get(id), answer]));
    const unused = Object.keys(honoured).filter((id) => !ordinal.has(id)).sort((a, b) => Number(honoured[a]) - Number(honoured[b]) || (a < b ? -1 : 1));

    // Repository questions: every matchable node with neither a result nor a saved choice, up to the per-call limit.
    let asked = 0;
    const at = second(now);
    for (const [position, node] of nodes.entries()) {
      if (node.kind === "global" || decided.has(position) || results.has(position)) continue;
      if (asked >= state.perCall) continue;
      asked++;
      stats.repository++;
      results.set(position, { at, yes: state.judge(node, args) === true });
    }
    const qualified = nodes.flatMap((node, position) => {
      if (node.kind === "global" || decided.get(position) === false) return [];
      return decided.get(position) === true || results.get(position)?.yes ? [position] : [];
    });
    const scored = qualified.filter((position) => nodes[position].task_criteria);
    const passes = new Set(qualified.filter((position) => {
      const node = nodes[position];
      if (!node.task_criteria) return true;
      stats.task++;
      return state.taskJudge(node, args) === true;
    }));
    const tier = (position) => {
      const node = nodes[position];
      const reviewed = decided.get(position) === true;
      return node.task_criteria ? (reviewed ? 3 : 4) : (reviewed ? 1 : 2);
    };
    const globals = nodes.flatMap((node, position) => (node.kind === "global" ? [position] : []));
    const matched = [...passes].sort((a, b) => tier(a) - tier(b) || (nodes[a].id < nodes[b].id ? -1 : 1));
    const selected = [...globals, ...matched];
    const held = new Set(continuation?.held ?? []);
    const guidance = selected.filter((position) => !held.has(position)).slice(0, 32).map((position) => {
      const body = bodyOf(nodes[position], release);
      // A body the server cut to its entry limit carries no digest, as the real server sends it.
      if (nodes[position].truncated) return { id: nodes[position].id, path: `${nodes[position].id}/guidance.md`, body: body.slice(0, 8), truncated: true, ordinal: position };
      // A body whose digest is wrong or absent, as a corrupt or inconsistent reply would send it.
      if (nodes[position].digest === "wrong") return { id: nodes[position].id, path: `${nodes[position].id}/guidance.md`, body, truncated: false, ordinal: position, sha256: sha(`${body}x`) };
      if (nodes[position].digest === "missing") return { id: nodes[position].id, path: `${nodes[position].id}/guidance.md`, body, truncated: false, ordinal: position };
      return { id: nodes[position].id, path: `${nodes[position].id}/guidance.md`, ...(nodes[position].title ? { title: nodes[position].title } : {}), body, truncated: false, ordinal: position, sha256: sha(body) };
    });
    const sentOrdinals = new Set(guidance.map((entry) => entry.ordinal));
    const withheld = selected.filter((position) => !held.has(position) && !sentOrdinals.has(position));
    const reply = { version: release, guidance, truncated: withheld.length > 0, degraded: false };
    if (!state.coverage) return { version: release, guidance: guidance.map(({ ordinal: _o, sha256: _s, ...entry }) => entry), truncated: false, degraded: false };

    const groups = new Map();
    for (const [position, result] of [...results].sort((a, b) => a[0] - b[0])) {
      const group = groups.get(result.at) ?? { at: result.at, yes: [], no: [] };
      (result.yes ? group.yes : group.no).push(position);
      groups.set(result.at, group);
    }
    const assessed = [...groups.values()].sort((a, b) => (a.at < b.at ? -1 : 1));
    const open = nodes.flatMap((node, position) => (node.kind !== "global" && !decided.has(position) && !results.has(position) ? [position] : []));
    const ranges = [];
    for (const position of open) {
      const last = ranges.at(-1);
      if (last && last[1] === position) last[1] = position + 1;
      else ranges.push([position, position + 1]);
    }
    const pin = { catalog, version: release, index_sha256: digest, scope, started_at: startedAt, expires_at: expiresAt, assessed, mapping_from: 0 };
    reply.coverage = {
      schema: 1, ...pin, total: nodes.length, complete: open.length === 0, outstanding: ranges,
      task_outstanding: [], selected, withheld,
      rules: scored.map((position) => [position, nodes[position].task_criteria, nodes[position].task_threshold ?? 0.85, sha(bodyOf(nodes[position], release))]),
      rules_omitted: 0,
      mapping: { from: 0, ids: nodes.map((node) => node.id), next: null },
      cursor: cursorOf(pin),
    };
    reply.diagnostics = {
      model: true, reviewed: { yes: 0, no: 0 }, unused_decisions: { count: unused.length, ids: unused.slice(0, 16) },
      repository: { reused_continuation: 0, reused_cache: 0, asked, unanswered: open.length }, tasks: { asked: scored.length, unanswered: 0 },
      deadline_hit: false, warnings: [],
    };
    return reply;
  }

  return {
    handle,
    stats,
    /** Change what the server serves: its default release, which releases it serves, its per-call limit. */
    set(change) {
      if (change.default !== undefined) state.default = change.default;
      if (change.served !== undefined) state.served = new Set(change.served);
      if (change.perCall !== undefined) state.perCall = change.perCall;
      if (change.coverage !== undefined) state.coverage = change.coverage;
      if (change.judge !== undefined) state.judge = change.judge;
      if (change.taskJudge !== undefined) state.taskJudge = change.taskJudge;
    },
  };
}
