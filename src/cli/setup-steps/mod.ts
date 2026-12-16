import { join } from "node:path";
import { MOD_PLUGIN_NAMES, RETIRED_MOD, SHIPPED_MOD, modPluginId } from "@shared/mod-plugins.ts";
import { findClaude, type ClaudeCli } from "../claude-cli.ts";
import { publishedIsCurrent, readModVersion, refuseCheckoutDestination, stageMod, withModLock } from "../../server/mod-stage.ts";
import { type InstalledListing, uninstallCommand, checkDevPlugin, checkModCallsAt, claudeCommand, readInstalledMod, readModMarketplace, recoveryCommands } from "./checks.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

// Owner: P14. Finds `claude`, stages the built mod by rename, installs v2 at user scope and
// uninstalls the retired v1 mod when it finds one there.
export const id = "mod" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * What a marketplace add that changes nothing prints, line for line and with nothing else: a
 * marketplace "already added", "already registered" or (named) "already exists". A whitelist, not a
 * list of bad words: any further text ("...; unable to read manifest", "... but is invalid") is not on
 * it, so such an add counts as the failure it may be.
 */
const ALREADY_ADDED_LINE = /^(?:[^\w\s]\s*)?(?:(?:the\s+)?marketplace\s+(?:["'][^"'\n]+["']\s+)?)?(?:is\s+)?already\s+(?:been\s+)?(?:added|registered|exists)\.?$/i;

function isAlreadyAdded(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((l) => ALREADY_ADDED_LINE.test(l));
}

const failed = (message: string): SetupStepResult => ({ id, status: "failed", message });

/** A failed install: the cause and the two commands that finish it by hand. */
function installFailure(cause: string, stateDir: string, claude: string, replacing = false, removeRetired = false, v2Current = false): SetupStepResult {
  const [add, install] = recoveryCommands(stateDir, claude);
  // A plain install does not replace an installed build, so replacing one starts with the uninstall.
  // A retired v1 still installed at user scope goes first of all, so the hand route ends with one mod.
  const steps = [
    ...(removeRetired ? [uninstallCommand(claude, RETIRED_MOD)] : []),
    ...(replacing ? [uninstallCommand(claude, SHIPPED_MOD)] : []),
    // A v2 that is installed and current is not touched, by hand any more than by setup.
    ...(v2Current ? [] : [add, install]),
  ];
  // Chained, so a step that fails stops the rest: v2 is never installed beside a v1 that did not come off.
  return failed(cause + "\nTo finish by hand, run:\n  " + steps.join(" \\\n    && "));
}

function describe(result: { code: number; stdout: string; stderr: string }): string {
  return result.stderr.trim() || result.stdout.trim() || "exit " + result.code;
}

async function claudeStep(claude: ClaudeCli, deps: SetupDeps, args: string[]): Promise<string | null> {
  const result = await deps.exec(claude.path, args, { timeoutMs: 120_000 });
  return result.code === 0 ? null : "`claude " + args.slice(0, 2).join(" ") + "` failed: " + describe(result);
}

export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  if (deps.devPluginDir) {
    // Claude loads this build with --plugin-dir, so there is nothing to stage or install.
    const check = await checkDevPlugin(deps.devPluginDir);
    return check.status === "ok" ? { id, status: "ok", message: check.message } : failed(check.message + ". " + (check.fix ?? ""));
  }
  const found = await findClaude({ env: deps.env, exec: deps.exec, home: deps.home });
  if (!found.claude) {
    const why = found.rejected.length > 0 ? " (" + found.rejected.join("; ") + ")" : "";
    return failed("the claude CLI was not found" + why + ". Install Claude Code or set MISSION_CLAUDE_BIN, then run `mctl setup` again; the mod was not installed.");
  }
  const claude = found.claude;
  const bin = claudeCommand(claude);
  const modDir = join(deps.stateDir, "mod");

  // Staging and the `claude plugin` calls after it are one sequence on one shared state: a second
  // `mctl setup` waits for this one, rather than acting on the same stale listing and undoing it.
  try {
    // Refused before the lock is taken: the lock is a folder beside the destination.
    await refuseCheckoutDestination(modDir, deps.home);
    return await withModLock(modDir, () => installLocked(claude, bin, deps, modDir));
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

async function installLocked(claude: ClaudeCli, bin: string, deps: SetupDeps, modDir: string): Promise<SetupStepResult> {
  const pluginId = modPluginId(SHIPPED_MOD);
  const otherId = modPluginId(RETIRED_MOD);
  let retiredLeft = false;
  const fail = (cause: string, replacing = false, v2Current = false) => installFailure(cause, deps.stateDir, bin, replacing, retiredLeft, v2Current);
  /**
   * Uninstalls the retired v1 mod and proves it is gone: the exit code alone is not trusted, so the
   * listing is read again and a v1 still at user scope is a failure of its own, not a success.
   * On success it returns the listing it read, which is then the current one.
   */
  const removeRetired = async (replacing: boolean, v2Current = false): Promise<{ failure: SetupStepResult } | { listing: InstalledListing }> => {
    const gone = await claudeStep(claude, deps, ["plugin", "uninstall", otherId, "--scope", "user"]);
    if (gone) return { failure: fail(gone, replacing, v2Current) };
    const listing = await readInstalledMod(claude, deps);
    if ("error" in listing) return { failure: fail(listing.error, replacing, v2Current) };
    if (listing.mods[RETIRED_MOD]?.scope === "user") {
      return { failure: fail("`claude plugin uninstall " + otherId + "` finished but `claude plugin list` still shows it at user scope", replacing, v2Current) };
    }
    retiredLeft = false;
    return { listing };
  };
  // A registration that points somewhere else is refused before anything is staged: a refusal is a no-op.
  const marketplace = await readModMarketplace(claude, deps);
  if ("error" in marketplace) return failed(marketplace.error);
  if (marketplace.path !== null && marketplace.path !== modDir) {
    return failed(`The mission-control marketplace points to ${marketplace.path}, not ${modDir}. Remove it before running setup.`);
  }

  // Read before anything is published: v1 loads from the staged marketplace in place, so a listing that
  // fails after the swap would leave neither mod loadable. The swap does not change what claude lists.
  // Whether a v1 is installed is unknown on failure, so no by-hand install route is printed either: it could put v2 beside v1.
  const before = await readInstalledMod(claude, deps);
  if ("error" in before) return failed(before.error + "\nWhether the retired v1 mod is installed could not be read, so setup stopped before changing anything. Run `mctl setup` again once `claude plugin list` works; to check by hand, `" + bin + " plugin list` must not show " + otherId + " at user scope before you install " + pluginId + ".");

  let staged: string;
  let published = false;
  // The verdict on the copy about to be published. It is kept for the closing doctor step only once
  // the publish has succeeded: until then the published mod may still be the old build, or absent.
  let certified: DoctorCheck | null = null;
  try {
    if (await publishedIsCurrent(deps.modSource, modDir)) {
      // Already published and certified when it was staged: nothing to copy, validate or swap.
      staged = await readModVersion(modDir);
    } else {
      published = true;
      staged = (
      await stageMod({
        source: deps.modSource,
        dest: modDir,
        locked: true,
        home: deps.home,
        // The copy must pass the same `mod-calls` check doctor runs, with `claude plugin validate`,
        // before it replaces anything: a build setup cannot certify never displaces a working one.
        validate: async (staging) => {
          const check = await checkModCallsAt(claude, deps, join(staging, MOD_PLUGIN_NAMES[SHIPPED_MOD]));
          if (check.status === "fail") throw new Error(check.message + ". " + (check.fix ?? ""));
          certified = check;
          // The marketplace is what `marketplace add` reads; let claude refuse it now, not after the swap.
          const market = await deps.exec(claude.path, ["plugin", "validate", staging], { timeoutMs: 30_000 });
          if (market.code !== 0) throw new Error("`claude plugin validate` refused the marketplace: " + describe(market) + ". Rebuild with `npm run build`, then run `mctl setup`.");
        },
      })
    ).version;
    }
  } catch (error) {
    return failed("could not stage the mod; the mod already installed was left as it was: " + (error instanceof Error ? error.message : String(error)));
  }

  if (deps.runCache && certified) deps.runCache.modCalls = certified;
  // v1 is detected from the listing taken before anything was published. v2's own load status is read
  // again now when v2 was already installed: the swap can repair or break a same-version plugin that
  // loads in place, so the earlier errors are stale either way.
  const other = before.mods[RETIRED_MOD];
  // From here on, a failure leaves a user-scope v1 installed until its uninstall below succeeds.
  retiredLeft = other?.scope === "user";
  const fresh = published && before.mod ? await readInstalledMod(claude, deps) : before;
  if ("error" in fresh) {
    // The swap may already have stopped v1 loading, so take it off before reporting the unreadable listing.
    const hadV2 = before.mod?.scope === "user";
    if (retiredLeft) {
      const removed = await removeRetired(hadV2);
      if ("failure" in removed) return removed.failure;
    }
    return fail(fresh.error, hadV2);
  }
  const current: InstalledListing = fresh;
  const installed = current.mod;
  const replacing = installed?.scope === "user";
  if (marketplace.path === modDir && installed && installed.enabled && installed.scope === "user" && installed.version === staged) {
    // v2 is right as it is; only a v1 beside it needs to go, and v2 is never uninstalled for that. The
    // v1 goes even when v2 failed to load: two mods is the worse state, and doctor says setup removes it.
    const hadRetired = retiredLeft;
    if (hadRetired) {
      const removed = await removeRetired(false, true);
      if ("failure" in removed) return removed.failure;
      if (deps.runCache) deps.runCache.installed = removed.listing;
    }
    const gone = hadRetired ? "; uninstalled " + otherId : "";
    // Right version, right scope, but it did not load: installing the same build again would not change
    // that, so say so rather than print "installed" and let the closing check contradict it.
    if (installed.errors.length > 0) {
      return failed("the mod " + pluginId + " " + staged + " is installed at user scope but failed to load: " + installed.errors.join("; ") + ". Installing the same build again would not change that; fix the error, then run `mctl setup`." + (hadRetired ? " The retired v1 mod was uninstalled meanwhile." : ""));
    }
    if (hadRetired) {
      return { id, status: "ok", message: "the mod " + pluginId + " " + staged + " is already installed (claude " + claude.version + ")" + gone };
    }
    if (deps.runCache) deps.runCache.installed = current;
    return { id, status: "ok", message: "the mod " + pluginId + " " + staged + " is already installed (claude " + claude.version + ")" };
  }

  // A marketplace that is already added is not an error; any other failure is, even one whose text
  // happens to contain the word "already" ("already locked", "already exists but is unreadable").
  const add = await deps.exec(claude.path, ["plugin", "marketplace", "add", modDir], { timeoutMs: 120_000 });
  if (add.code !== 0 && !isAlreadyAdded(add.stderr + add.stdout)) {
    return fail("`claude plugin marketplace add` failed: " + describe(add), replacing);
  }
  const registered = await readModMarketplace(claude, deps);
  if ("error" in registered || registered.path !== modDir) {
    const detail = "error" in registered ? registered.error : `the registered marketplace source is ${registered.path ?? "missing"}, not ${modDir}`;
    return fail(detail, replacing);
  }
  // Only one mod runs in a session: a retired v1 install at user scope goes first, so a failure part
  // way leaves at most one of the two installed. An install at another scope is somebody else's.
  const removedOther = retiredLeft;
  if (removedOther) {
    const removed = await removeRetired(replacing);
    if ("failure" in removed) return removed.failure;
  }
  // A stale or disabled user-scope install is replaced by uninstall and install, never `claude plugin
  // update`. An install at another scope is somebody else's and is left alone: the user-scope one is added beside it.
  if (installed && installed.scope === "user") {
    const gone = await claudeStep(claude, deps, ["plugin", "uninstall", pluginId, "--scope", "user"]);
    if (gone) return fail(gone, true);
  }
  let install = await claudeStep(claude, deps, ["plugin", "install", pluginId, "--scope", "user"]);
  if (install) install = await claudeStep(claude, deps, ["plugin", "install", pluginId, "--scope", "user"]);
  if (install) return fail(install);

  // Re-read in a fresh `claude` invocation: the install must show the staged version.
  const after = await readInstalledMod(claude, deps);
  if ("error" in after) return fail(after.error);
  if (!after.mod || !after.mod.enabled || after.mod.scope !== "user" || after.mod.version !== staged) {
    // Name what differs, so a scope problem is not read as a version problem.
    const found = after.mod;
    const problems = found
      ? [
          ...(found.version === staged ? [] : ["version " + found.version + " instead of the staged " + staged]),
          ...(found.scope === "user" ? [] : [found.scope + " scope instead of user scope"]),
          ...(found.enabled ? [] : ["disabled"]),
        ]
      : ["no entry for the mod"];
    return fail("the install finished but `claude plugin list` shows " + problems.join(", "));
  }
  if (deps.runCache) {
    deps.runCache.installed = after;
    deps.runCache.modChanged = true;
  }
  const action = installed?.scope === "user" ? "replaced " + installed.version + " with" : "installed";
  const swapped = removedOther ? "; uninstalled " + otherId : "";
  return { id, status: "ok", message: action + " the mod " + pluginId + " " + staged + " at user scope (claude " + claude.version + ")" + swapped };
}
