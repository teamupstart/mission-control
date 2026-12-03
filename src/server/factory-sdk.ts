import { realpath } from "node:fs/promises";
import { resolveBinPath } from "./util/exec.ts";

type DroidSdk = typeof import("@factory/droid-sdk/node");
type FactoryTransport = InstanceType<DroidSdk["ProcessTransport"]>;

interface FactoryConnectionOptions {
  executable?: string;
  apiKey: string | undefined;
  /** Private Droid home for this probe. The caller owns its lifetime. */
  home: string;
  cwd: string;
}

async function withFactoryTransport<T>(
  options: FactoryConnectionOptions,
  failure: string,
  operation: (sdk: DroidSdk, transport: FactoryTransport) => Promise<T>,
): Promise<T> {
  const apiKey = options.apiKey?.trim();
  if (!apiKey) throw new Error("Set FACTORY_API_KEY before running the Factory SDK probe.");
  const execPath = await resolveBinPath(options.executable ?? "droid");
  if (!execPath) throw new Error("Droid CLI is unavailable. Install droid or supply its executable path.");

  const sdk = await import("@factory/droid-sdk/node");
  const deps = sdk.resolveExecCoreDeps(undefined);
  const transport = new sdk.ProcessTransport({
    droidExecPath: execPath,
    cwd: options.cwd,
    trustedEnv: {
      FACTORY_API_KEY: apiKey,
      FACTORY_UPSTREAM_CLIENT_TYPE: "sdk",
      FACTORY_EXEC_ORIGINAL_INVOCATION: "1",
    },
  }, {
    ...deps,
    environmentResolver: {
      ...deps.environmentResolver,
      resolveTransportLogEnvValue: () => undefined,
      // The default SDK launcher merges the daemon environment into the child.
      sanitizeSpawnEnv: (env) => ({
        HOME: options.home,
        PATH: env.PATH,
        LANG: env.LANG,
        TMPDIR: options.home,
      }),
    },
  });
  try {
    try {
      await transport.connect();
      return await operation(sdk, transport);
    } finally {
      await transport.close();
    }
  } catch {
    // SDK protocol failures can include vendor error data or the child's stderr.
    throw new Error(failure);
  }
}

export async function listFactoryModels(options: FactoryConnectionOptions) {
  return withFactoryTransport(
    options,
    "Factory model discovery failed. Check the Droid CLI version, API key, and network.",
    (sdk, transport) => sdk.listModels({ transport }),
  );
}

export async function probeFactorySession(options: FactoryConnectionOptions): Promise<void> {
  const cwd = await realpath(options.cwd);
  const launch = { ...options, cwd };
  const sessionId = await withFactoryTransport(launch, "Factory session creation failed.", async (sdk, transport) => {
    const session = await sdk.createSession({
      cwd,
      transport,
      autoRejectPermissionRequests: true,
      disableBuiltinSkills: true,
    });
    try {
      if (!session.id || !session.cwd || await realpath(session.cwd) !== cwd) {
        throw new Error("Factory created the session in an unexpected directory.");
      }
      return session.id;
    } finally {
      await session.close();
    }
  });
  await withFactoryTransport(launch, "Factory session resume failed or restored a different directory.", async (sdk, transport) => {
    const session = await sdk.resumeSession(sessionId, {
      transport,
      autoRejectPermissionRequests: true,
      disableBuiltinSkills: true,
    });
    try {
      if (!session.cwd || await realpath(session.cwd) !== cwd) {
        throw new Error("Factory resumed the session in an unexpected directory.");
      }
    } finally {
      await session.close();
    }
  });
}
