import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { PluginKey } from "@shared/plugin-api/v1/messages.ts";
import type { UiPluginsReply, UiPluginView } from "@shared/ui-plugins.ts";
import { authorizePluginApproval } from "../../src/web/lib/session-control-authorization.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { MissionRoute } from "../../src/web/workflows/useWorkflowRoute.ts";
import { retryPluginBackground } from "../../src/web/ui-plugins/background.ts";
import { PluginBackground } from "../../src/web/ui-plugins/PluginBackground.tsx";
import { PluginsPage } from "../../src/web/ui-plugins/PluginsPage.tsx";
import { watchDashboardInput } from "../../src/web/ui-plugins/click.ts";
import type { PluginHost } from "../../src/web/ui-plugins/PluginFrame.tsx";
import { pluginBackgroundPages, pluginPages, type PluginsRoute } from "../../src/web/ui-plugins/pages.ts";

/**
 * The real plugin page and frame, with a dashboard around them that is only two buttons. Every
 * key a plugin passes on also tries to approve a plugin, which it must never manage to do.
 */

watchDashboardInput();
const keys: string[] = [];
const approvals: { by: "click" | "key"; approved: boolean }[] = [];
const approve = (by: "click" | "key"): void => {
  approvals.push({ by, approved: authorizePluginApproval({ requestId: crypto.randomUUID(), pluginId: "a".repeat(16), fingerprint: "b".repeat(64) }) });
};
let show: (route: PluginsRoute) => void = () => {};

const nothing = () => false;
const host: PluginHost = {
  sources: { sessions: [], tasks: [], workflowRuns: [], inbox: [], residents: [], spokenNames: false },
  search: "",
  residents: [{ id: "resident-1", name: "Night Watch", revision: 3, archivedAt: null } as unknown as ResidentProfile],
  open: { session: nothing, task: nothing, question: nothing, page: () => {}, screen: nothing },
  onKey: ({ key }: PluginKey) => { keys.push(key); approve("key"); },
};

const read = async (): Promise<UiPluginView[]> => (await (await fetch("/api/plugins")).json() as UiPluginsReply).plugins;
let refresh: () => Promise<void> = async () => {};

function Dashboard({ first }: { first: UiPluginView[] }): React.JSX.Element {
  const [plugins, setPlugins] = useState(first);
  refresh = async () => setPlugins(await read());
  const [route, setRoute] = useState<PluginsRoute>({ page: "plugins" });
  show = setRoute;
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <div style={{ height: 40 }}>
        <button type="button" style={{ position: "absolute", left: 0, top: 0, width: 100, height: 40 }}>Dashboard</button>
        <button type="button" style={{ position: "absolute", left: 100, top: 0, width: 100, height: 40 }} onClick={() => approve("click")}>Approve</button>
      </div>
      <PluginsPage route={route} pages={pluginPages(plugins)} plugins={plugins} loaded host={host} covered={false}
        navigate={(next: MissionRoute) => { if (next.page === "plugins") setRoute(next); }} />
      <PluginBackground pages={pluginBackgroundPages(plugins)} host={host} />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard first={await read()} />);
Object.assign(window, { harness: {
  keys, approvals, retryBackground: retryPluginBackground, refresh: () => refresh(), show: (route: PluginsRoute) => show(route),
} });
