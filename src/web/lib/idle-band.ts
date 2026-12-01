import { useCallback } from "react";
import { updateUiConfig, useUiConfig } from "./uiConfig.ts";

/**
 * Whether headless mode's idle row above the Claude Code prompt is hidden
 * (`app_config.ui.idleBandHidden`, per machine). The Needs you row is never hidden by it. The
 * daemon hands the value to the mod on its inbox answer, so flipping it here reaches a running
 * session on its next poll.
 */
export function useIdleBandHidden(): [boolean, (hidden: boolean) => void] {
  const hidden = useUiConfig().idleBandHidden;
  const set = useCallback((next: boolean) => {
    void updateUiConfig({ idleBandHidden: next });
  }, []);
  return [hidden, set];
}
