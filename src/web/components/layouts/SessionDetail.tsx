import { PluginSessionWindow } from "../../ui-plugins/PluginScreens.tsx";
import { ConsoleDetail } from "./ConsoleDetail.tsx";

/**
 * The open session, in the plugin conversation window the operator chose or in the built-in one.
 * Both places that open a session draw this, keyed by session id.
 */
export function SessionDetail(props: Parameters<typeof ConsoleDetail>[0]): React.JSX.Element {
  const { view: { pluginWindow }, session, onBack } = props;
  return pluginWindow
    ? <PluginSessionWindow {...pluginWindow} session={session} onBack={onBack} />
    : <ConsoleDetail {...props} />;
}
