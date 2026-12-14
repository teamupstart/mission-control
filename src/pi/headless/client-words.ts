import type { ClientWords } from "../../modv2/hooks/version.ts";

/**
 * How the Pi extension names itself when the daemon and it disagree on version: in the toast
 * (`versionNoticeText`), on the banner (`bannerModel`) and in the inbox. modv2's sentences, with Pi's
 * remedy, so Pi is never told to rebuild Claude Code's mod.
 */
export const PI_CLIENT_WORDS: ClientWords = {
  self: "Pi extension",
  restart: "Pi",
  rebuild: "Run `mctl setup`, then restart Pi.",
  fix: "mctl setup",
};
