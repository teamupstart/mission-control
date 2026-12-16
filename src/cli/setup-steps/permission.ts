import { claudeSettingsPath, hasRunRule, readClaudeSettings, withRunRule, withoutRunRule, writeClaudeSettings } from "../claude-permissions.ts";
import { MCTL_RUN_PERMISSION_RULE, RUN_GUARD_MARKER } from "../../shared/headless-run-gate.ts";
import { findClaude } from "../claude-cli.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readModVersion } from "../../server/mod-stage.ts";
import { readInstalledMod, type InstalledListing } from "./checks.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "permission" as const;
export const owner = "P14" as const;
export const implemented = true;

/**
 * Why the guard is not in place, or `null` when the mod that holds it is installed, enabled and loads. The
 * rule is user-wide, so it is granted only where the guard will run: a failed install leaves the prompt.
 */
export async function guardMissing(deps: SetupDeps, known?: InstalledListing | { error: string }): Promise<string | null> {
  // A development plugin folder loads in the one session that opens it, while this rule is read by every session,
  // so it never stands in for the installed mod.
  let listing: InstalledListing | { error: string } | undefined = known ?? deps.runCache?.installed;
  if (!listing) {
    const found = await findClaude({ env: deps.env, exec: deps.exec, home: deps.home });
    if (!found.claude) return "the claude CLI was not found";
    listing = await readInstalledMod(found.claude, deps).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
  }
  if ("error" in listing) return `the installed mods could not be read (${listing.error})`;
  const mod = listing.mod;
  if (!mod || !mod.enabled || mod.scope !== "user") return "the Mission Control mod is not installed and enabled for your user";
  if (mod.errors.length > 0) return "the Mission Control mod failed to load";
  // An older enabled build predates the guard: only the staged build, the one this version of `mctl` ships, holds it.
  const staged = await readModVersion(join(deps.stateDir, "mod")).catch(() => null);
  if (staged === null) return "there is no staged Mission Control mod to tell whether the installed one holds the guard";
  // A version match proves nothing when both copies are left from an older build, so the installed bundle itself must hold the guard.
  const bundle = mod.installPath === null ? null : await readFile(join(mod.installPath, "hooks", "register.js"), "utf8").catch(() => null);
  if (bundle === null || !bundle.includes(RUN_GUARD_MARKER)) return "the installed mod build does not contain the guard on Claude's runs";
  if (mod.version !== staged) return `the installed mod is ${mod.version}, not the staged build ${staged} that holds the guard`;
  return null;
}

/**
 * Pre-approves the one command form Claude is told to use to start a task, `mctl run`, in Claude Code's
 * user settings, so the run needs no permission prompt. The mod's gate, not this rule, decides when a run
 * may happen. Setup is the operator's own act, so it adds the rule without asking; it is idempotent and every
 * other setting and rule is kept. `--off` takes away only this exact rule.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  const path = claudeSettingsPath(deps.env, deps.home);
  const read = await readClaudeSettings(path);
  if (read.kind === "invalid") {
    return { id, status: "failed", message: `could not read ${path} (${read.error}); fix or move it, then run \`mctl setup\` again` };
  }
  const file = read.kind === "file" ? read.file : null;
  try {
    if (options.off) {
      const next = withoutRunRule(file);
      if (!next) return { id, status: "ok", message: `the ${MCTL_RUN_PERMISSION_RULE} permission rule was not set` };
      await writeClaudeSettings(path, next);
      return { id, status: "ok", message: `removed the ${MCTL_RUN_PERMISSION_RULE} permission rule from ${path}` };
    }
    const missing = await guardMissing(deps);
    if (missing) {
      // A rule left from a time the guard was installed would now let runs through with no guard and no prompt.
      const stale = withoutRunRule(file);
      if (stale) await writeClaudeSettings(path, stale);
      return { id, status: "ok", message: `did not allow ${MCTL_RUN_PERMISSION_RULE}${stale ? " and removed the one set before" : ""}: ${missing}, so the guard on Claude's runs would not load. Run \`mctl setup\` again once the mod installs` };
    }
    // Claude Code applies a settings edit to open sessions at once, but a plugin installed from the shell only
    // after a plugin reload, so approving in the same run would let an open session run with no guard loaded.
    if (deps.runCache?.modChanged && !hasRunRule(file)) {
      return { id, status: "ok", message: `did not allow ${MCTL_RUN_PERMISSION_RULE} yet: this run installed the mod, and a Claude session that is already open loads it only after /reload-plugins. Reload plugins there (or restart it), then run \`mctl setup\` again to allow runs without a prompt` };
    }
    const { next, invalid } = withRunRule(file);
    if (invalid) {
      return { id, status: "failed", message: `${path} has a permissions section this setup cannot add to; add "${MCTL_RUN_PERMISSION_RULE}" to permissions.allow yourself` };
    }
    if (!next) return { id, status: "ok", message: `the ${MCTL_RUN_PERMISSION_RULE} permission rule is already set in ${path}` };
    await writeClaudeSettings(path, next);
    return { id, status: "ok", message: `allowed ${MCTL_RUN_PERMISSION_RULE} in ${path}, so Claude can start a task you asked for without a permission prompt` };
  } catch (error) {
    return { id, status: "failed", message: `could not write ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * `mctl doctor`'s `run-permission` line: whether Claude Code pre-approves `mctl run`. A warning, never a
 * failure: without the rule Claude's run asks the operator for permission, so work still starts.
 */
export async function checkRunPermission(deps: SetupDeps, known?: InstalledListing | { error: string }): Promise<DoctorCheck> {
  const path = claudeSettingsPath(deps.env, deps.home);
  const read = await readClaudeSettings(path);
  if (read.kind === "invalid") return { name: "run-permission", status: "warn", message: `cannot read ${path}: ${read.error}`, fix: "Fix or move that file, then run `mctl setup`." };
  if (read.kind === "file" && hasRunRule(read.file)) {
    const missing = await guardMissing(deps, known);
    if (missing) {
      return { name: "run-permission", status: "warn", message: `${MCTL_RUN_PERMISSION_RULE} is allowed in ${path}, but ${missing}, so Claude's runs would start with no guard`, fix: "Run `mctl setup --off` to remove the rule, or install and enable the mod, run /reload-plugins in every open Claude session (or restart it), then run `mctl setup`." };
    }
    return { name: "run-permission", status: "ok", message: `${MCTL_RUN_PERMISSION_RULE} is allowed in ${path}` };
  }
  if (read.kind === "file" && withRunRule(read.file).invalid) {
    return { name: "run-permission", status: "warn", message: `${path} has a permissions section that setup cannot add to`, fix: `Add "${MCTL_RUN_PERMISSION_RULE}" to permissions.allow in that file yourself.` };
  }
  return {
    name: "run-permission",
    status: "warn",
    message: `${MCTL_RUN_PERMISSION_RULE} is not allowed in ${path}, so Claude asks before it starts a task`,
    fix: "Run /reload-plugins in every open Claude session (or restart it) so each has loaded the guard, then run `mctl setup`, which adds the rule and leaves your other settings as they are.",
  };
}
