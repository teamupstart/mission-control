import type { RepoCloneJob } from "@shared/repo-clone.ts";

/**
 * The ordering rules behind `useCloneJobs`, apart from React so they can be tested with controlled
 * responses. Every `request()` asks the daemon for the jobs again; an answer is published only if
 * it belongs to the newest request, and a failed read publishes nothing, so what is on screen
 * stays until a later read lands.
 */
export interface CloneJobsReader {
  /** Ask for the jobs now. Resolves once this request's answer has been published or dropped. */
  request(): Promise<void>;
}

export function createCloneJobsReader(io: {
  read(): Promise<{ ok: true; value: { jobs: RepoCloneJob[] } } | { ok: false }>;
  publish(jobs: RepoCloneJob[]): void;
}): CloneJobsReader {
  let requests = 0;
  return {
    async request() {
      const mine = ++requests;
      const answer = await io.read();
      if (requests !== mine || !answer.ok) return;
      io.publish(answer.value.jobs);
    },
  };
}
