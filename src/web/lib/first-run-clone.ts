// The first-run clone card's rules, pure so they are read once and tested without a browser: when
// the card shows, when Clone may be pressed, and what the trust box offers and sends.
import type { RepoCloneConfigView, RepoCloneResolution, RepoCloneTrust } from "@shared/repo-clone.ts";
import type { TrustedFolderView } from "@shared/trusted-folders.ts";
import { CLONE_COPY } from "./repo-clone-copy.ts";

/**
 * The card shows while the preview is on and the index answered with no repository. It also stays
 * while it holds a clone: that clone's own success fills the index, and a card that left then
 * would unmount the done row and its agent-config notice the moment they mattered (G6). `null`
 * means the index has not answered, which is never an empty index.
 */
export function firstRunCardVisible(input: { flagOn: boolean; repoCount: number | null; holdsClone: boolean }): boolean {
  if (!input.flagOn) return false;
  return input.holdsClone || input.repoCount === 0;
}

export type CloneFolderGate = { ready: true; reason: null } | { ready: false; reason: string };

/**
 * Whether Clone may be pressed as far as the folder goes (D3). The folder is a required choice on
 * the first run: until the operator has confirmed the suggestion or saved their own, the config's
 * source is `suggested` and Clone stays disabled. An environment-managed index does not block it:
 * the daemon accepts a clone folder that is one of the indexed directories or inside one, and
 * refuses any other with a sentence, so the card leaves that judgement to the daemon.
 */
export function cloneFolderGate(config: RepoCloneConfigView | null): CloneFolderGate {
  if (config === null) return { ready: false, reason: "Reading the clone folder..." };
  if (config.source !== "saved") return { ready: false, reason: CLONE_COPY.folderRequired };
  return { ready: true, reason: null };
}

/** Every grant a folder entry needs to cover a clone: all three lists hold it, and it is not stale. */
function covers(folder: TrustedFolderView, directory: string): boolean {
  const { grants } = folder;
  if (!Object.values(grants).every(Boolean) || folder.drift || folder.unsafe) return false;
  const base = folder.path.replace(/\/+$/, "");
  const target = directory.replace(/\/+$/, "");
  return target === base || target.startsWith(`${base}/`);
}

/** The trusted folder that already covers a clone into `directory`, else null. */
export function trustedFolderCovering(
  folders: readonly TrustedFolderView[] | null,
  directory: string,
): TrustedFolderView | null {
  return folders?.find((folder) => covers(folder, directory)) ?? null;
}

export type TrustBox =
  /** Nothing to ask: a trusted folder already covers the clone. */
  | { kind: "covered"; folder: string }
  /** A box to tick, with what ticking it sends. */
  | {
      kind: "offer";
      trust: Exclude<RepoCloneTrust, "none">;
      label: string;
      checked: boolean;
      /** Why it starts unticked, when it does. */
      note: string | null;
    };

/**
 * The trust box (D4, G5). With Trusted folders on it offers the clone folder; with it off the one
 * repository, so the request never meets the daemon's `trust-folders-off` refusal. It starts
 * ticked only when the owner is the signed-in account or one of its organizations. Nothing here
 * can ask for more than the three Add repositories grants: there is no YOLO merge option.
 */
export function trustBox(input: {
  trustedFoldersOn: boolean;
  resolution: Pick<RepoCloneResolution, "owner" | "ownedByViewer"> | null;
  directory: string;
  /** The trusted folder that covers the clone, or the existing checkout when there is one. */
  covering: TrustedFolderView | null;
  /**
   * Where the repository already is on this machine, when it is. The daemon trusts a checkout
   * outside the clone folder only as that one repository, never through the clone folder, so
   * the box offers exactly that.
   */
  existingCheckout?: string | null;
}): TrustBox | null {
  if (input.covering) return { kind: "covered", folder: input.covering.displayPath };
  if (!input.resolution) return null;
  const owned = input.resolution.ownedByViewer;
  const folderTrust = input.trustedFoldersOn && !input.existingCheckout;
  return {
    kind: "offer",
    trust: folderTrust ? "folder" : "repository",
    label: folderTrust ? CLONE_COPY.trustFolderLabel(input.directory) : CLONE_COPY.trustRepositoryLabel,
    checked: owned,
    note: owned ? null : CLONE_COPY.trustNotMember(input.resolution.owner),
  };
}

/** What a Clone press sends as `trust`, given the box and whether it is ticked. */
export function trustToSend(box: TrustBox | null, ticked: boolean): RepoCloneTrust {
  return box?.kind === "offer" && ticked ? box.trust : "none";
}
