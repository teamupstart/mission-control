import type { PluginRef } from "@shared/ui-plugins.ts";

/** Beside a message the operator sent with a plugin. The words are still theirs, so the byline stays "you". */
export function SentWithPlugin({ plugin }: { plugin: PluginRef | undefined }): React.JSX.Element | null {
  return plugin ? <span className="plugin-tag">Sent with {plugin.name}</span> : null;
}
