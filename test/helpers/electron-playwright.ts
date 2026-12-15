import { _electron } from "playwright";

export function launchTestElectron(options: NonNullable<Parameters<typeof _electron.launch>[0]>) {
  if (process.platform === "darwin" && options.executablePath) {
    // Playwright skips its usual loader for a supplied executable. Install the mock before
    // Electron starts so the bundled app can exercise safeStorage without opening Keychain.
    return _electron.launch({ ...options, args: ["--use-mock-keychain", ...(options.args ?? [])] });
  }
  return _electron.launch(options);
}
