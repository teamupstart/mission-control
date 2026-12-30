import { _electron, type ElectronApplication } from "playwright";

/**
 * Make close() quit the way an operator does: from the event loop, never inside other JavaScript.
 *
 * Playwright calls app.quit() through the inspector, and V8 may run an inspector command as an
 * interrupt in the middle of any running function. If it lands inside Node's onStreamRead, the
 * app's synchronous teardown destroys the socket after that function has read its byte count.
 * Node then treats the count as an error number and throws an uncaught RangeError.
 */
function closeFromEventLoop(app: ElectronApplication) {
  const { close } = app;
  app.close = async () => {
    // The app may exit before it can answer, which Playwright reports as a closed target or a destroyed
    // context. Its close still detaches the inspector, which Electron waits for, and then waits for the
    // process to end, so it also runs after any other error.
    await app.evaluate(({ app }) => new Promise<void>(resolve => {
      setImmediate(() => { app.quit(); resolve(); });
    })).catch((error: unknown) => {
      if (!/has been closed|Execution context was destroyed/.test(String(error))) console.error("Electron fixture did not quit from its event loop:", error);
    });
    await close.call(app);
  };
  return app;
}

export async function launchTestElectron(options: NonNullable<Parameters<typeof _electron.launch>[0]>) {
  if (process.platform === "darwin" && options.executablePath) {
    // Playwright skips its usual loader for a supplied executable. Install the mock before
    // Electron starts so the bundled app can exercise safeStorage without opening Keychain.
    return closeFromEventLoop(await _electron.launch({ ...options, args: ["--use-mock-keychain", ...(options.args ?? [])] }));
  }
  return closeFromEventLoop(await _electron.launch(options));
}
