import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { UiPluginsReply, UiPluginView } from "@shared/ui-plugins.ts";
import { OverlayHost, useOverlayHost } from "../../src/web/components/Overlay.tsx";
import { PluginsPanel } from "../../src/web/components/PluginsPanel.tsx";

/** The real Settings > Plugins panel, on a page that asks for the list instead of being sent it. */
function Page(): React.JSX.Element {
  const [plugins, setPlugins] = useState<UiPluginView[]>([]);
  const overlays = useOverlayHost();
  useEffect(() => {
    const timer = setInterval(() => void fetch("/api/plugins").then((reply) => reply.json() as Promise<UiPluginsReply>).then((reply) => setPlugins(reply.plugins)), 200);
    return () => clearInterval(timer);
  }, []);
  return <OverlayHost value={overlays}><PluginsPanel plugins={plugins} /></OverlayHost>;
}
createRoot(document.getElementById("root")!).render(<Page />);
