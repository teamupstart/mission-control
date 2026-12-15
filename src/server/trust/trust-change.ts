// What a change to which folders are trusted can be refused for, and how each refusal reads.
// The walk ahead of the change (`walkBeforeTrustChange` in `repos.ts`) decides; the wording is
// the Trust routes', so it lives beside them rather than in the repository scanner.

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A trust change refused because what landed before it could not be recorded first. */
export class ArrivalRecordUnavailableError extends Error {
  /** The same refusal for a request whose removals went ahead without its additions. */
  readonly partial: string;
  constructor(cause: unknown) {
    super(`The repositories found before this trust change could not be recorded (${reasonOf(cause)}), so nothing was changed. Try again.`);
    this.partial = `The folder entries this request removed were removed, but nothing it added was: the repositories found before trusting could not be recorded (${reasonOf(cause)}). Add them again.`;
    this.name = "ArrivalRecordUnavailableError";
  }
}

/** A trust change refused because part of the folder could not be searched just before it. */
export class TrustChangeBlockedError extends Error {
  /** The same refusal for a request whose removals went ahead without its additions. */
  readonly partial: string;
  constructor(readonly folder: string, readonly unreadable: readonly string[]) {
    const why = `${unreadable.join(", ")} could not be read just now, so a repository that landed there `
      + "before this change could not be told apart from one already there. Make "
      + `${unreadable.length === 1 ? "it" : "them"} readable and trust the folder again.`;
    super(`${folder} was not trusted: ${why} Nothing was changed.`);
    this.partial = `The folder entries this request removed were removed, but nothing it added was: ${folder} was not trusted, because ${why}`;
    this.name = "TrustChangeBlockedError";
  }
}

/** One folder whose trust a write is about to change, and which way. */
export interface TrustChange {
  folder: string;
  /** True when the write starts trusting it, false when it stops. */
  adding: boolean;
}
