import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { FOCUSED_INBOX_FLAG_ID, REPORT_BRIEFS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { ReportsSettingsSchema, type ReportGuidanceView } from "@shared/protocol.ts";
import { DEFAULT_REPORT_GUIDANCE, REPORT_BRIEF_GUIDANCE, REPORT_GUIDANCE_LIMIT, effectiveReportGuidance, effectiveReportStyle } from "@shared/reports.ts";
import { getAppConfig, setAppConfig } from "./db.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { getUiConfig } from "./ui-config.ts";

// Settings > Reports' guidance: the operator's own words for when an agent posts
// a report, stored in the `reports` settings entry. Null means the default. The MCP child reads
// the guidance in force once, when it starts, through `GET /mcp/reports/guidance`, so an edit
// reaches the sessions started after it and a running session keeps what it started with.

const ENTRY = APP_CONFIG_ENTRIES.reports;

function view(guidance: string | null): ReportGuidanceView {
  const base: ReportGuidanceView = {
    guidance,
    effective: effectiveReportGuidance(guidance),
    defaultGuidance: DEFAULT_REPORT_GUIDANCE,
    limit: REPORT_GUIDANCE_LIMIT,
  };
  if (!featureEnabled(FOCUSED_INBOX_FLAG_ID)) return base;
  const writtenDetail = getUiConfig(false).inbox.writtenDetail;
  return {
    ...base,
    writtenDetail,
    style: effectiveReportStyle(writtenDetail),
    ...(featureEnabled(REPORT_BRIEFS_FLAG_ID) ? { brief: REPORT_BRIEF_GUIDANCE } : {}),
  };
}

/** The saved guidance, the guidance in force and the default. An unreadable row reads as none. */
export function readReportGuidance(): ReportGuidanceView {
  return view(ReportsSettingsSchema.parse(getAppConfig(ENTRY) ?? {}).guidance);
}

/** Save the operator's guidance, or null to go back to the default. Already trimmed and bounded. */
export function writeReportGuidance(guidance: string | null): ReportGuidanceView {
  setAppConfig(ENTRY, { guidance });
  return view(guidance);
}
