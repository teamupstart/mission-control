import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import type { PluginView } from "@shared/plugin-api/v1/data.ts";
import type { PluginKey } from "@shared/plugin-api/v1/messages.ts";
import type { ResidentProfile } from "@shared/residents.ts";
import type { PluginClickAuthorization } from "@shared/session-control-authorization.ts";
import { useUiConfig } from "../lib/uiConfig.ts";
import { authorizePluginClick } from "../lib/session-control-authorization.ts";
import { PluginChannel } from "./channel.ts";
import { clickedInFrame, keyCanBeReal } from "./click.ts";
import { FollowedConversations } from "./conversation.ts";
import { PluginDataMapper, type PluginSources } from "./data.ts";
import { FrameHealth, PLUGIN_TICK_MS } from "./health.ts";
import { hostCall, type PluginOpeners } from "./host-calls.ts";
import { PluginFolderNotice } from "./PluginFolderNotice.tsx";
import { pluginPageUrl, type PluginBackgroundPage, type PluginPage } from "./pages.ts";
import { pluginFrameGeneration, restartPluginFrames, usePluginFrameGeneration } from "./restart.ts";
import { pluginSkin } from "./view.ts";

/** What the dashboard gives every plugin frame, whatever screen it is. */
export interface PluginHost {
  sources: PluginSources;
  search: string;
  /** The profiles a plugin can launch. */
  residents: readonly ResidentProfile[];
  open: PluginOpeners;
  /** A key the page did not use, for the dashboard's own shortcuts. */
  onKey: (key: PluginKey) => void;
}

/** `ready` can follow `stopped`: a page that was only busy answers again. */
export type PluginFrameState = "loading" | "ready" | "stopped";

/**
 * One plugin page in its sealed frame: a screen, under a notice when the plugin's own folder has
 * changed, or the page it works in when none is open, which is the frame and nothing else. Its
 * parent is told how the page is doing and decides what to show over it or instead of it.
 */
export function PluginFrame(props: {
  page: PluginPage | PluginBackgroundPage;
  host: PluginHost;
  /** The session that is open, or that this conversation window is for. */
  session?: string | null;
  /** Something of Mission Control's own is on top, so the page must not take the keyboard. */
  covered: boolean;
  onState: (state: PluginFrameState) => void;
}): React.JSX.Element {
  const generation = usePluginFrameGeneration();
  // A restart, another screen or an approved update is another frame, never a new address in this one.
  const { page } = props;
  const key = `${generation} ${"screen" in page ? page.screen.id : ""} ${pluginPageUrl(page)}`;
  if (!("screen" in page)) return <LoadedFrame key={key} {...props} />;
  return (
    <div className="plugin-screen">
      {page.fromFolder && <PluginFolderNotice pluginId={page.pluginId} fingerprint={page.fingerprint} />}
      <LoadedFrame key={key} {...props} />
    </div>
  );
}

function LoadedFrame({ page, host, session = null, covered, onState }: Parameters<typeof PluginFrame>[0]): React.JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null);
  const channel = useRef<PluginChannel | null>(null);
  const conversations = useRef<FollowedConversations | null>(null);
  const health = useRef<FrameHealth | null>(null);
  const mapper = useRef<PluginDataMapper | null>(null);
  const { skin } = useUiConfig();
  const screen = "screen" in page ? page.screen : null;

  const report = useEffectEvent(onState);
  const read = useEffectEvent(() => {
    const view: PluginView = {
      skin: pluginSkin(), search: host.search,
      screen: screen && { id: screen.id, kind: screen.kind, title: screen.title }, session,
    };
    return { data: (mapper.current ??= new PluginDataMapper()).read(host.sources), view };
  });
  const passKey = useEffectEvent((key: PluginKey) => {
    if (!covered && frame.current && keyCanBeReal(frame.current, key.key)) host.onKey(key);
  });
  const caller = useEffectEvent((followed: FollowedConversations) => ({
    pluginId: page.pluginId,
    fingerprint: page.fingerprint,
    open: host.open,
    hasSession: (id: string) => host.sources.sessions.some((known) => known.id === id),
    conversations: followed,
    residents: host.residents,
    clicked: async () => screen !== null && frame.current !== null && await clickedInFrame(frame.current),
    authorize: screen && (async (click: PluginClickAuthorization) => frame.current !== null && await authorizePluginClick(frame.current, click)),
  }));

  const disconnect = () => {
    channel.current?.close();
    channel.current = null;
    conversations.current?.close();
    conversations.current = null;
  };
  // Every load is a new page, including one the page started itself, and gets a line of its own.
  const connect = useEffectEvent(() => {
    disconnect();
    health.current = new FrameHealth(Date.now());
    report("loading");
    if (!frame.current?.contentWindow) return;
    const followed = new FollowedConversations((change) => line.conversation(change));
    conversations.current = followed;
    const line = channel.current = new PluginChannel(frame.current.contentWindow, {
      read: () => read(),
      onReady: () => {
        health.current?.onReady();
        report("ready");
      },
      onPong: (id) => {
        if (health.current?.onPong(id)) report("ready");
      },
      onKey: (key) => passKey(key),
      onCall: (name, input) => hostCall(name, input, caller(followed)),
      onFlood: () => {
        health.current?.fail();
        followed.close();
        report("stopped");
      },
    });
  });

  // All of it before paint. An effect after it can run once the page has already said it is ready,
  // and the page says so only once.
  useLayoutEffect(() => {
    const mine = pluginFrameGeneration();
    const element = frame.current!;
    const onLoad = () => connect();
    element.addEventListener("load", onLoad);
    // From the start and not from the load, which a page stuck in its first script never reaches.
    health.current = new FrameHealth(Date.now());
    report("loading");
    const timer = setInterval(() => {
      const step = health.current!.tick(Date.now());
      if (step === "ping") channel.current?.ping(health.current!.ping!);
      if (step === "stopped") report("stopped");
    }, PLUGIN_TICK_MS);
    return () => {
      element.removeEventListener("load", onLoad);
      clearInterval(timer);
      disconnect();
      // Its frame is gone and its process is not. Left alone, the next plugin page would not load.
      if (health.current?.suspect && pluginFrameGeneration() === mine) void restartPluginFrames();
    };
  }, []);

  useEffect(() => { channel.current?.update(); }, [host.sources, host.search, session, skin]);

  return (
    <iframe
      ref={frame}
      className="plugin-frame"
      title={screen?.title ?? `${page.pluginName} background work`}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      inert={covered}
      src={pluginPageUrl(page)}
    />
  );
}
