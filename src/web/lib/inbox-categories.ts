import { useCallback } from "react";
import type { InboxCategory } from "@shared/inbox/categories.ts";
import type { InboxWrittenDetail } from "@shared/inbox/written-detail.ts";
import { uiConfig, updateUiConfig, useUiConfig } from "./uiConfig.ts";

/**
 * Turn one inbox category on or off (`app_config.ui.inbox.categories`), under the
 * `inbox-title-bar` flag. The preview category is written separately so
 * normal category changes never write a disabled or operator-only preference.
 */
export function setInboxCategory(category: InboxCategory, on: boolean): Promise<boolean> {
  const { workflowRuns: _, ...categories } = uiConfig().inbox.categories;
  return updateUiConfig({ inbox: { categories: category === "workflowRuns"
    ? { workflowRuns: on } : { ...categories, [category]: on } } });
}

/** The categories as this browser holds them, with the shared setter. */
export function useInboxCategories(): [Readonly<Record<InboxCategory, boolean>>, typeof setInboxCategory] {
  const categories = useUiConfig().inbox.categories;
  const set = useCallback(setInboxCategory, []);
  return [categories, set];
}

/**
 * Save `inbox.writtenDetail` (`concise` or `detailed`) under the `focused-inbox` preview.
 * Sends only `writtenDetail` so concurrent category edits stay intact.
 */
export function setInboxWrittenDetail(writtenDetail: InboxWrittenDetail): Promise<boolean> {
  return updateUiConfig({ inbox: { writtenDetail } });
}

/** Current `inbox.writtenDetail` preference and its shared setter. */
export function useInboxWrittenDetail(): [InboxWrittenDetail, typeof setInboxWrittenDetail] {
  const writtenDetail = useUiConfig().inbox.writtenDetail;
  const set = useCallback(setInboxWrittenDetail, []);
  return [writtenDetail, set];
}

/**
 * Save `inbox.automaticSummaries` (`true` or `false`) under the `focused-inbox` preview.
 * Sends only `automaticSummaries` so concurrent category and detail edits stay intact.
 */
export function setInboxAutomaticSummaries(automaticSummaries: boolean): Promise<boolean> {
  return updateUiConfig({ inbox: { automaticSummaries } });
}

/** Current `inbox.automaticSummaries` preference and its shared setter. */
export function useInboxAutomaticSummaries(): [boolean, typeof setInboxAutomaticSummaries] {
  const automaticSummaries = useUiConfig().inbox.automaticSummaries;
  const set = useCallback(setInboxAutomaticSummaries, []);
  return [automaticSummaries, set];
}
