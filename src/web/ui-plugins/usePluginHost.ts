import { useLayoutEffect, useMemo } from "react";
import { DEFAULT_SETTINGS_CATEGORY } from "@shared/settings-registry.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { PLUGIN_OPEN_PAGES, PluginKey } from "@shared/plugin-api/v1/messages.ts";
import type { MissionRoute } from "../workflows/useWorkflowRoute.ts";
import { watchDashboardInput } from "./click.ts";
import { pluginQuestions, type PluginSources } from "./data.ts";
import type { PluginHost } from "./PluginFrame.tsx";
import type { PluginPage } from "./pages.ts";

const OPEN_PAGES: Record<(typeof PLUGIN_OPEN_PAGES)[number], MissionRoute> = {
  sessions: { page: "fleet" },
  library: { page: "library" },
  "workflow-runs": { page: "runs" },
  scouts: { page: "scouts" },
  settings: { page: "settings", category: DEFAULT_SETTINGS_CATEGORY },
};

/** What App lends every plugin screen: its live state and its own ways of opening things. */
export function usePluginHost({ sessions, tasks, workflowRuns, inbox, residents, spokenNames, ...app }: PluginSources & {
  search: string;
  residentProfiles: readonly ResidentProfile[];
  pages: readonly PluginPage[];
  navigate: (route: MissionRoute) => void;
  openSession: (id: string) => void;
  openTask: (id: string) => boolean;
  /** Open the inbox on one of its rows. */
  openInbox: (entryKey: string) => void;
  onKey: (key: PluginKey) => void;
}): PluginHost {
  useLayoutEffect(watchDashboardInput, []);
  // Its identity tells the frames that something changed.
  const sources = useMemo<PluginSources>(
    () => ({ sessions, tasks, workflowRuns, inbox, residents, spokenNames }),
    [sessions, tasks, workflowRuns, inbox, residents, spokenNames],
  );
  return {
    sources,
    search: app.search,
    residents: app.residentProfiles,
    onKey: app.onKey,
    open: {
      session: (id) => {
        if (!sessions.some((session) => session.id === id)) return false;
        app.openSession(id);
        return true;
      },
      task: app.openTask,
      question: (id) => {
        const item = inbox.find((candidate) => pluginQuestions(candidate).some((question) => question.id === id));
        if (!item) return false;
        app.openInbox(item.kind === "session_reviews" ? `review:${id}` : item.id);
        return true;
      },
      page: (page) => app.navigate(OPEN_PAGES[page]),
      screen: (pluginId, screenId) => {
        const page = app.pages.find((candidate) => candidate.pluginId === pluginId && candidate.screen.id === screenId);
        if (page) app.navigate({ page: "plugins", pluginId, screen: screenId });
        return page !== undefined;
      },
    },
  };
}
