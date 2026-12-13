// Preloaded into the Electron main process (`electron -r <this file> .`) by
// `desktop-voice-tray.spec.ts`. The desktop shell's call detection, the native `mic-activity`
// addon, reads `globalThis.fixtureCall` instead of this Mac's microphone, so a spec can start and
// end a call whatever other apps on the machine are doing. The addon's own exports cannot be
// replaced once loaded, so it is swapped at load, as `test/voice-shell-electron.test.ts` does.
const Module = require("node:module");

const load = Module._load;
Module._load = function loadWithFakeCallDetection(request, parent, isMain) {
  if (typeof request === "string" && request.endsWith("mic-activity.node")) {
    return { running: () => globalThis.fixtureCall === true };
  }
  return load.call(this, request, parent, isMain);
};
