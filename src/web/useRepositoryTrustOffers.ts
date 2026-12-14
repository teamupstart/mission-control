// The daemon's trust offer for each repository a dispatch draft names (`GET
// /api/trust/repositories`), behind the Dispatch trust card's autopilot hold.
//
// The offer read resolves a path with the same rule the trust write and task filing use
// (`resolveTaskRepoRoot`): a subdirectory or a linked worktree answers with the main checkout that
// owns it, and that main checkout is what a trust grant names and what a filed task carries. The
// hold is judged on those resolved roots, never on the path as typed, so a grant the card writes is
// always one that clears the card.
import { useEffect, useRef, useState } from "react";
import * as api from "./lib/api.ts";
import type { RepositoryTrustOfferRead } from "./lib/dispatch-trust.ts";

/** Waits before each retry of a read that failed without a verdict, in order. */
export const OFFER_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000] as const;
/**
 * After those, the wait between retries for as long as the form still asks for the path. A
 * daemon that is down for longer than the backoff must still bring the card back once it
 * recovers, without the operator having to edit the form.
 */
export const OFFER_RETRY_STEADY_MS = 30_000;

/**
 * The offer for each of `paths`, read once per path and again whenever `refreshKey` changes (pass
 * the allowlist the hold is judged against, so an offer's grants and folder follow a trust write).
 * A path keeps its previous answer while it is read again, so a card does not flicker away on each
 * refresh; a path the hook has never answered reads `pending`.
 *
 * Only a 400 is a verdict: the path is not a repository (`refused`). Any other failure (the
 * daemon answering 503 because git could not answer, a dropped connection) says nothing about the
 * path, so it reads `unavailable` and is retried on `OFFER_RETRY_DELAYS_MS`, then every
 * `OFFER_RETRY_STEADY_MS` while the form still asks for it, and a re-read that fails keeps the good
 * answer it would have replaced. A path the form stops asking for is forgotten, answer included,
 * so it is read afresh the next time it is asked for.
 */
export function useRepositoryTrustOffers(
  paths: readonly string[],
  refreshKey: string,
): ReadonlyMap<string, RepositoryTrustOfferRead> {
  const [answers, setAnswers] = useState<ReadonlyMap<string, Answer>>(new Map());
  // Reads are per path and never cancelled when another path changes: attaching a second
  // repository must not throw away the first one's read. Each read is numbered, and a path keeps
  // the answer of its newest read, so one that answers late cannot replace a newer one.
  // The read chain each path has running: the refresh it was started for, and a token that its
  // retries carry. Only the current chain may answer or retry. A chain from an earlier refresh
  // stops even if the key later comes back to the same value (A, B, then A again), or every such
  // cycle while the daemon is down would leave one more chain asking every 30 s.
  const started = useRef(new Map<string, { refreshKey: string; chain: number }>());
  const chains = useRef(0);
  const wanted = useRef<{ paths: ReadonlySet<string>; refreshKey: string }>({ paths: new Set(), refreshKey });
  const sequence = useRef(0);
  const timers = useRef(new Set<number>());
  // Each path's entry generation, bumped whenever it leaves the draft. A read and its retries
  // carry the generation they started under, and an answer from an earlier generation is dropped:
  // the path may name a different repository by the time it is entered again, and that old
  // answer's folder button would trust the wrong folder.
  const generations = useRef(new Map<string, number>());
  const pathsKey = paths.join("\n");

  // Whether the owner is still mounted. A read already in flight when the form closes still
  // answers; it must neither write state nor schedule another retry, or a closed form would keep
  // asking the daemon every 30 s. Set again on mount so a remount (Strict Mode) reads normally.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const pending = timers.current;
    const reading = started.current;
    return () => {
      mounted.current = false;
      for (const timer of pending) window.clearTimeout(timer);
      pending.clear();
      reading.clear();
    };
  }, []);

  useEffect(() => {
    const requested = new Set(pathsKey ? pathsKey.split("\n") : []);
    wanted.current = { paths: requested, refreshKey };
    // A path that left the draft is forgotten, answer and all, so it is read afresh if it comes
    // back: what a path holds can change while the form is open (a repository created where a
    // refused path pointed), and a cached verdict must not outlive the operator's own edit.
    for (const path of started.current.keys()) {
      if (requested.has(path)) continue;
      started.current.delete(path);
      generations.current.set(path, (generations.current.get(path) ?? 0) + 1);
    }
    setAnswers((current) => {
      const kept = new Map([...current].filter(([path]) => requested.has(path)));
      return kept.size === current.size ? current : kept;
    });
    const read = (path: string, attempt: number, chain: number): void => {
      started.current.set(path, { refreshKey, chain });
      const order = ++sequence.current;
      const generation = generations.current.get(path) ?? 0;
      const current = () => mounted.current
        && (generations.current.get(path) ?? 0) === generation
        && started.current.get(path)?.chain === chain;
      void api.fetchRepositoryTrustOffer(path).then((result) => {
        if (!current()) return;
        const next: RepositoryTrustOfferRead = result.ok
          ? { status: "ok", offer: result.view }
          : result.status === 400 ? { status: "refused" } : { status: "unavailable" };
        setAnswers((current) => {
          const previous = current.get(path);
          if (previous && previous.order > order) return current;
          if (next.status === "unavailable" && previous?.read.status === "ok") return current;
          return new Map(current).set(path, { refreshKey, order, read: next });
        });
        if (next.status !== "unavailable") return;
        const forget = () => { if (started.current.get(path)?.chain === chain) started.current.delete(path); };
        const delay = OFFER_RETRY_DELAYS_MS[attempt] ?? OFFER_RETRY_STEADY_MS;
        const timer = window.setTimeout(() => {
          timers.current.delete(timer);
          if (!current()) return;
          const now = wanted.current;
          if (now.refreshKey !== refreshKey || !now.paths.has(path)) return forget();
          read(path, attempt + 1, chain);
        }, delay);
        timers.current.add(timer);
      });
    };
    for (const path of requested) {
      if (started.current.get(path)?.refreshKey !== refreshKey) read(path, 0, ++chains.current);
    }
  }, [pathsKey, refreshKey]);

  const out = new Map<string, RepositoryTrustOfferRead>();
  for (const path of paths) out.set(path, answers.get(path)?.read ?? { status: "pending" });
  return out;
}

interface Answer {
  refreshKey: string;
  /** The read's place in issue order; a path keeps its newest. */
  order: number;
  read: RepositoryTrustOfferRead;
}
