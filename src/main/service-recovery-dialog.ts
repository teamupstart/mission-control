import { dialog } from "electron";
import type { RecoveryChoice } from "./background-service.ts";

/**
 * The desktop's own question when the registered background service never answers. It is not an update
 * surface, and it has to work before any dashboard has loaded, which is why it is a native sheet.
 */
export async function askServiceRecovery(): Promise<RecoveryChoice> {
  const { response } = await dialog.showMessageBox({
    type: "warning",
    title: "Mission Control",
    message: "The background service is not answering",
    detail: "Mission Control is set to use its background service, but the daemon has not started. Restart the service, or turn it off and let this app run its own daemon and Foreman.",
    buttons: ["Restart service", "Turn off service and run in the app", "Keep waiting"],
    defaultId: 0,
    cancelId: 2,
  });
  return response === 0 ? "restart" : response === 1 ? "turn-off" : "wait";
}
