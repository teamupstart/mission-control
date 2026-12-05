import { useCallback } from "react";
import type { InboxCategory } from "@shared/inbox/categories.ts";
import { uiConfig, updateUiConfig, useUiConfig } from "./uiConfig.ts";

/**
 * Turn one inbox category on or off (`app_config.ui.inbox.categories`), under the
 * `inbox-title-bar` preview. The one writer, shared by Settings → Inbox and the ⌘K palette, so
 * the two cannot disagree. It reads the categories at write time rather than at render, so two
 * quick toggles of different categories each keep the other's change.
 */
export function setInboxCategory(category: InboxCategory, on: boolean): void {
  const inbox = uiConfig().inbox;
  void updateUiConfig({ inbox: { ...inbox, categories: { ...inbox.categories, [category]: on } } });
}

/** The categories as this browser holds them, with the shared setter. */
export function useInboxCategories(): [Readonly<Record<InboxCategory, boolean>>, typeof setInboxCategory] {
  const categories = useUiConfig().inbox.categories;
  const set = useCallback(setInboxCategory, []);
  return [categories, set];
}
