import { OUTCOME_WORDS, SHAPING_LIMITS, type ShapingOutcome, type ShapingOverlap } from "@shared/shaping.ts";

/**
 * Comparing a task's repositories: the intersection rule for select entries and routed skills.
 *
 * Every selector and router is called once per repository with that repository's own facts and
 * summary (`runShaping`). A task with two or more repositories used to deliver the union of what
 * those calls chose, each entry labelled by repository, so guidance chosen for only one of the
 * repositories reached a worker that was working in all of them. `planOverlap` keeps an entry, or
 * a routed skill, only when every repository that could be compared chose it, identified by the
 * shaper's id and the entry's id (or the skill's name).
 *
 * - **Who is compared: entries.** A selector is compared over the repositories it was called for,
 *   so one an operator scoped to one repository with its `repositories` filter is not asked to
 *   agree with repositories it was never meant for. A selector called for one repository is not
 *   compared at all.
 * - **Who is compared: skills.** A routed skill is kept only when every repository of the task
 *   routed it, by any router. A router scoped to some repositories leaves the others with nothing
 *   routed, so what it names is left out unless the routers that were called for the other
 *   repositories name it too. The code does not show a skill to be repository independent: it is
 *   named by the harness's catalog, but each router chooses it per repository, for a reason that
 *   belongs to that repository.
 * - **Who is not counted.** A repository whose call failed, timed out, was invalid or was
 *   unavailable has no answer, and one that was given no facts while another had some
 *   has nothing a selector could judge it by. Neither is read as "chose nothing", which would
 *   drop everything for every repository. Its answer is left out of the comparison, the rest is
 *   compared, the call is recorded as degraded and the record names the repository and why. When
 *   only one repository can be compared, that repository's whole selection is kept. For skills, a
 *   repository whose every router call could not be counted is the one that is not counted; a
 *   repository no router was called for is counted, as one that routed nothing.
 * - **What is not compared.** A repository's own gathered files are that repository's own text
 *   and are never passed through here.
 *
 * Pure: it reads what the engine collected and returns what to deliver and what to record. A
 * task with one repository gets an empty plan, so it is delivered exactly as before.
 */

/** One entry a select call returned, as the plan reads it. */
export interface OverlapEntry {
  id: string;
  title: string | null;
  body: string;
}

/** One selector or router call, keyed by its position in the engine's results. */
export interface OverlapCall {
  index: number;
  stage: "select" | "route";
  shaperId: string;
  slot: string;
  outcome: ShapingOutcome;
  /** A selector's entries. Empty for a router. */
  entries: readonly OverlapEntry[];
  /** A router's skill names. Empty for a selector. */
  skills: readonly string[];
}

/** One attached repository and what the gather stage left for it. */
export interface OverlapRepository {
  slot: string;
  name: string;
  /** Facts came back for it. A summary alone is not facts, so a repository with only a summary has none. */
  hasFacts: boolean;
}

export interface OverlapPlan {
  /**
   * A compared select call's deliverable entries: the position of each in the call's reply, in
   * the reply's own order. A call that is not in the map is not compared.
   */
  entries: Map<number, number[]>;
  /** A compared router call's allowed skill names. A call that is not in the map is not compared. */
  skills: Map<number, ReadonlySet<string>>;
  /** Calls that answered but could not be counted, with the sentence for their record. */
  degraded: Map<number, string>;
  /** Each repository's name for words and headings: its name, with its slot when two share one. */
  labels: Map<string, string>;
  /**
   * The distinct sets of repositories the selectors were compared over, in the order first met. A
   * selector scoped to some repositories is compared over those, so each set has its own totals.
   */
  scopes: Array<{ key: string; repositories: string[]; kept: number; leftOut: number }>;
  /** Which of `scopes` each compared selector belongs to, which is who `delivered` counts entries for. */
  selectorScopes: Map<string, number>;
  /** What the record says. Null when nothing was compared. */
  overlap: ShapingOverlap | null;
}

const EMPTY_PLAN = (): OverlapPlan => ({
  entries: new Map(), skills: new Map(), degraded: new Map(), labels: new Map(), scopes: [], selectorScopes: new Map(), overlap: null,
});

/** A call that gave a usable answer: a degraded reply still contributes, as everywhere else. */
function answered(outcome: ShapingOutcome): boolean {
  return outcome === "ok" || outcome === "degraded";
}

function limited<T>(list: readonly T[]): T[] {
  return list.slice(0, SHAPING_LIMITS.overlapListed);
}

export function planOverlap(input: { repositories: readonly OverlapRepository[]; calls: readonly OverlapCall[] }): OverlapPlan {
  const plan = EMPTY_PLAN();
  const { repositories } = input;
  if (repositories.length < 2) return plan;
  const names = new Map<string, number>();
  for (const repo of repositories) names.set(repo.name, (names.get(repo.name) ?? 0) + 1);
  for (const repo of repositories) plan.labels.set(repo.slot, (names.get(repo.name) ?? 0) > 1 ? `${repo.name} (${repo.slot})` : repo.name);
  const label = (slot: string) => plan.labels.get(slot) ?? slot;
  const repoBySlot = new Map(repositories.map((repo) => [repo.slot, repo]));

  const groups = new Map<string, OverlapCall[]>();
  for (const call of input.calls) {
    const key = `${call.stage}\u0000${call.shaperId}`;
    groups.set(key, [...(groups.get(key) ?? []), call]);
  }

  /**
   * The calls of one shaper that can be counted, in call order. The rest are recorded as not
   * counted, and a call that answered but had no facts to judge by is recorded as degraded.
   * `pool` is the repositories "another has some" is asked of: the ones a selector was called for,
   * and every repository of the task for a router, whose skills are compared across all of them.
   */
  const countable = (calls: readonly OverlapCall[], uncounted: ShapingOverlap["uncounted"], pool: readonly OverlapRepository[]): OverlapCall[] => {
    const witness = pool.find((candidate) => candidate.hasFacts);
    const counted: OverlapCall[] = [];
    for (const call of calls) {
      if (!answered(call.outcome)) {
        uncounted.push({ shaper: call.shaperId, repository: label(call.slot), because: OUTCOME_WORDS[call.outcome] });
        continue;
      }
      // This repository has no facts while another one has some, whichever gatherer left it so: a
      // shaper had nothing to judge it by, so an empty answer would only mean "unknown".
      if (witness && repoBySlot.get(call.slot)?.hasFacts !== true) {
        uncounted.push({ shaper: call.shaperId, repository: label(call.slot), because: "was given no facts" });
        plan.degraded.set(call.index, `Its answer was not counted: it was given no facts while ${label(witness.slot)} had some.`);
        continue;
      }
      counted.push(call);
    }
    return counted;
  };

  let kept = 0;
  let leftOut = 0;
  const left: ShapingOverlap["left"] = [];
  const uncounted: ShapingOverlap["uncounted"] = [];
  let compared = false;
  const routeCounted: OverlapCall[] = [];
  const routeCalls: OverlapCall[] = [];

  for (const calls of groups.values()) {
    if (calls[0]!.stage === "route") {
      // Skills are compared across the task's repositories below, whatever each router was called for.
      routeCalls.push(...calls);
      routeCounted.push(...countable(calls, uncounted, repositories));
      continue;
    }
    // A selector called for one repository has nothing to be compared with.
    if (calls.length < 2) continue;
    compared = true;
    const counted = countable(calls, uncounted, calls.map((call) => repoBySlot.get(call.slot)!));
    for (const call of calls) if (!counted.includes(call)) plan.entries.set(call.index, []);
    const result = compareEntries(counted, plan, label);
    if (counted.length > 0) {
      // Counted by the repositories whose answers were used, so two selectors called for the same
      // repositories, one of which lost a reply, are not worded as if both had.
      const answeredFor = counted.map((call) => label(call.slot));
      const key = answeredFor.join("\u0000");
      let scope = plan.scopes.findIndex((entry) => entry.key === key);
      if (scope === -1) scope = plan.scopes.push({ key, repositories: answeredFor, kept: 0, leftOut: 0 }) - 1;
      plan.selectorScopes.set(calls[0]!.shaperId, scope);
      plan.scopes[scope]!.kept += result.kept;
      plan.scopes[scope]!.leftOut += result.left.length;
    }
    kept += result.kept;
    leftOut += result.left.length;
    left.push(...result.left);
  }

  const skills = routeCalls.length > 0 ? compareSkills(repositories, routeCalls, routeCounted, plan, label) : null;
  if (!compared && !skills) return plan;

  plan.overlap = {
    repositories: repositories.map((repo) => label(repo.slot)),
    kept,
    leftOut,
    left: limited(left),
    scopes: plan.scopes.map(({ repositories: scoped, kept: scopeKept, leftOut: scopeLeft }) =>
      ({ repositories: scoped, kept: scopeKept, leftOut: scopeLeft })),
    ...(skills
      ? {
        skills: {
          kept: skills.kept.size, leftOut: skills.left.length, left: limited(skills.left),
          // Only when a repository could not be compared: otherwise the skills answer for them all.
          ...(skills.compared.length < repositories.length ? { repositories: skills.compared } : {}),
        },
      }
      : {}),
    uncounted: limited(uncounted),
  };
  return plan;
}

/**
 * Entries kept by agreement, and the ones left out, for one selector. Records on `plan` which of
 * each counted call's entries to deliver, in that call's own reply order, every copy of a repeated
 * id included: the budget, not this plan, decides which copy that fits claims the id. Saying the
 * same words once for several repositories is the budget's work too (`BudgetItem.share`), so each
 * repository's priorities hold when room is short.
 */
function compareEntries(
  counted: readonly OverlapCall[],
  plan: OverlapPlan,
  label: (slot: string) => string,
): { kept: number; left: ShapingOverlap["left"] } {
  const left: ShapingOverlap["left"] = [];
  const copies = counted.map((call) => {
    const positions = new Map<string, number[]>();
    call.entries.forEach((entry, at) => positions.set(entry.id, [...(positions.get(entry.id) ?? []), at]));
    return positions;
  });
  // Ids in the order they were first returned, across the counted calls.
  const ids: string[] = [];
  for (const positions of copies) for (const id of positions.keys()) if (!ids.includes(id)) ids.push(id);
  const shaperId = counted[0]?.shaperId ?? "";
  const agreed = new Set<string>();
  for (const id of ids) {
    const has = counted.filter((_, at) => copies[at]!.has(id));
    if (has.length < counted.length) {
      const first = has[0]!;
      const entry = first.entries[copies[counted.indexOf(first)]!.get(id)![0]!]!;
      left.push({ shaper: shaperId, id, title: entry.title, selectedFor: has.map((call) => label(call.slot)) });
      continue;
    }
    agreed.add(id);
  }
  for (const call of counted) {
    plan.entries.set(call.index, call.entries.flatMap((entry, at) => (agreed.has(entry.id) ? [at] : [])));
  }
  return { kept: agreed.size, left };
}

/**
 * Skills kept by agreement across the task's repositories. A repository is compared when any of
 * its router calls could be counted, or when no router was called for it at all, in which case it
 * routed nothing and so keeps nothing: a router scoped away from a repository cannot speak for it.
 * A repository whose every router call failed or could not be judged is not compared, so one
 * failure does not remove what the others agree on. A skill is kept when each compared repository
 * has it from at least one router; when only one repository can be compared, all of its skills are.
 */
function compareSkills(
  repositories: readonly OverlapRepository[],
  routeCalls: readonly OverlapCall[],
  counted: readonly OverlapCall[],
  plan: OverlapPlan,
  label: (slot: string) => string,
): { kept: Set<string>; left: Array<{ name: string; routedFor: string[] }>; compared: string[] } {
  const tried = new Set(routeCalls.map((call) => call.slot));
  const answeredFor = new Set(counted.map((call) => call.slot));
  const compared = repositories.filter((repo) => answeredFor.has(repo.slot) || !tried.has(repo.slot));
  const namedBy = new Map(compared.map((repo) => [repo.slot, new Set(counted.filter((call) => call.slot === repo.slot).flatMap((call) => call.skills))]));
  const names: string[] = [];
  for (const set of namedBy.values()) for (const name of set) if (!names.includes(name)) names.push(name);
  const allowed = new Set(names.filter((name) => compared.every((repo) => namedBy.get(repo.slot)!.has(name))));
  for (const call of routeCalls) plan.skills.set(call.index, counted.includes(call) ? allowed : new Set());
  const left = names.filter((name) => !allowed.has(name)).map((name) => ({
    name, routedFor: compared.filter((repo) => namedBy.get(repo.slot)!.has(name)).map((repo) => label(repo.slot)),
  }));
  return { kept: allowed, left, compared: compared.map((repo) => label(repo.slot)) };
}

/**
 * The record's comparison once the budget and the de-duplication have settled: `kept` is what
 * reached turn one, not what the repositories agreed on, so the sentence never contradicts the
 * entry count beside it. An entry delivered in each repository's own words counts once, and an
 * agreed entry the budget dropped, or whose words another shaper already said, counts none.
 * `announced` are the routed skills turn one names.
 */
export function deliveredOverlap(
  plan: OverlapPlan,
  delivered: readonly { shaperId: string; stage: string; id: string }[],
  announced: readonly string[],
): ShapingOverlap | null {
  const overlap = plan.overlap;
  if (!overlap) return null;
  const kept = new Set(delivered.filter((entry) => entry.stage === "select" && plan.selectorScopes.has(entry.shaperId))
    .map((entry) => `${entry.shaperId}\u0000${entry.id}`));
  const perScope = new Map<number, number>();
  for (const pair of kept) {
    const scope = plan.selectorScopes.get(pair.slice(0, pair.indexOf("\u0000")))!;
    perScope.set(scope, (perScope.get(scope) ?? 0) + 1);
  }
  const allowed = new Set([...plan.skills.values()].flatMap((names) => [...names]));
  return {
    ...overlap,
    kept: kept.size,
    ...(overlap.scopes ? { scopes: overlap.scopes.map((scope, at) => ({ ...scope, kept: perScope.get(at) ?? 0 })) } : {}),
    ...(overlap.skills ? { skills: { ...overlap.skills, kept: new Set(announced.filter((name) => allowed.has(name))).size } } : {}),
  };
}
