// Shared by Electron and its detached updater. OS reads are bounded, read-only and
// fail closed. Never print launchd environments or process command lines.
import { execFile, spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { processIdentity } from "./update-lock.mjs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { CHECK_SUPERVISOR_MARKER, OPERATOR_SATELLITES } from "../src/shared/owned-runtime.mjs";
import { SERVICE_LABELS, SERVICE_MARKER_KEY } from "./launchd-service.mjs";

export const APP_ID = "com.mission-control.app";
export const LAUNCH_TIMEOUT_MS = 25_000;
/**
 * How long one macOS command may take when its caller has no deadline of its own to give it.
 *
 * A bound on a hung command, not a guess at a healthy one. It used to be 2s here and 5s for
 * `open` and `lsregister`, and a busy Mac blows through both: a command that runs out of time
 * rejects rather than being retried, so one slow `ps` failed the update it belonged to and then
 * that update's recovery. A caller that has a deadline passes what is left of it instead.
 */
export const COMMAND_TIMEOUT_MS = 15_000;
/**
 * How long a WHOLE launch-conflict inspection may take when its caller has no deadline to give:
 * the startup health check and the interactive preflight, both of which a person is waiting on.
 * Sized above the sweep's real cost (see `inspectAppLaunches`) and well below a migration's own
 * budget. A caller that owns a deadline passes what is left of it instead.
 */
export const LAUNCH_INSPECTION_TIMEOUT_MS = 60_000;
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const POLL_MS = 250;
/**
 * A probe handed less than this is starved by its deadline: a healthy `lsappinfo` or `ps` answers
 * in well under it, so running out of such a sliver says nothing about the Mac. A probe that had
 * at least this long and still ran out is a real hang (see `poll`).
 */
const STARVED_PROBE_MS = 4 * POLL_MS;
export const launchAckPath = (directory, nonce) => join(directory, `update-launch-${nonce}.json`);
export function updateProgressRequestPath(directory, nonce) {
  if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error('Invalid update progress identity');
  return join(directory, `update-progress-${nonce}.json`);
}

export function realMacAppOps(directory) {
  return {
    uid: process.getuid(), now: Date.now,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    run: (command, args, timeout = COMMAND_TIMEOUT_MS) => new Promise((resolve, reject) => {
      const env = {...process.env};
      if (command === "/usr/bin/open") delete env.ELECTRON_RUN_AS_NODE;
      // `launchctl dumpstate` is the largest read: 6.5MB on a developer Mac with ~470 GUI jobs.
      execFile(command, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", maxBuffer: 128 * 1024 * 1024, env }, (error, stdout) => {
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(new Error(`macOS launch state was larger than this inspection reads (${basename(command)}).`));
        } else if (error && (typeof error.code !== "number" || error.killed)) {
          // Name the executable, never its arguments: `launchctl print gui/<uid>/<label>` and
          // `lsregister -f <bundle>` carry a job label and a bundle path, and this message is
          // written to update.log. The name is what tells one probe's timeout from another's.
          // `timedOut` marks a command killed for running past its budget, and `budget` is the
          // budget it was killed for: a wait may read only a starved one as "still not settled"
          // (see `poll`); any other failure is reported.
          reject(Object.assign(new Error(`Could not inspect macOS launch state within the time limit (${basename(command)}).`), {timedOut: error.killed === true, budget: timeout}));
        } else resolve({code: error?.code ?? 0, stdout});
      });
    }),
    identity: processIdentity,
    processArguments: (pid) => stateLockAddon().processArguments(pid),
    kill: (pid, signal) => process.kill(pid, signal),
    readAck: (nonce) => {
      try { return JSON.parse(readFileSync(launchAckPath(directory, nonce), "utf8")); }
      catch { return null; }
    },
  };
}

let addon;
/**
 * Where the shipped addon sits relative to this code, in both shapes the code runs in. As ESM
 * (`scripts/`, including the detached updater's copy) this file is `scripts/mac-app-lifecycle.mjs`.
 * esbuild also bundles it into the CommonJS Electron main, `dist/main/index.cjs`, and empties
 * `import.meta` there, so `new URL(..., import.meta.url)` would throw and turn the startup launch
 * check into "could not verify" for exactly the unregistered start it exists to diagnose.
 */
function stateLockAddonPath() {
  if (import.meta.url) return fileURLToPath(new URL("../dist/native/state-lock.node", import.meta.url));
  if (typeof __dirname === "string") return join(__dirname, "..", "native", "state-lock.node");
  throw new Error("The packaged runtime cannot locate its native addon. Reinstall Mission Control before updating.");
}

/**
 * The state-lock addon every app ships, which the detached updater copies with its own modules
 * (`UPDATE_HELPER_FILES`). Loaded only when an argument read is needed, so a sweep with no
 * unregistered main process never touches it.
 */
function stateLockAddon() {
  if (!addon) {
    const path = stateLockAddonPath();
    const loaded = createRequire(path)(path);
    if (typeof loaded.processArguments !== "function") throw new Error("The packaged runtime cannot read process arguments. Reinstall Mission Control before updating.");
    addon = loaded;
  }
  return addon;
}

async function read(ops, command, args, timeout) {
  const result = await ops.run(command, args, timeout);
  if (result.code !== 0) throw new Error("Could not inspect macOS launch state. Check launchctl and lsappinfo before retrying.");
  return result.stdout;
}

export function parseAppProcesses(output) {
  return output.split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) throw new Error("Could not inspect macOS bundle processes: incomplete process snapshot.");
    return [{pid: Number(match[1]), ppid: Number(match[2]), state: match[3], executable: match[4]}];
  });
}

export function parseLaunchServices(output) {
  return output.split(/(?=^\s*\d+\) )/m).flatMap((block) => {
    const bundle = /^\s*bundle path="(.*)"\s*$/m.exec(block)?.[1];
    const id = /^\s*bundleID="(.*)"\s*$/m.exec(block)?.[1];
    const pid = /\bpid = (\d+)/.exec(block)?.[1];
    const type = /\btype="([^"]+)"/.exec(block)?.[1];
    return bundle && pid ? [{bundle, id, pid: Number(pid), type}] : [];
  });
}

function canonical(path) {
  try { return realpathSync(path); } catch { return path; }
}
function inBundle(executable, bundle) {
  return canonical(executable).startsWith(`${canonical(bundle)}/Contents/`);
}
function isMain(executable, bundle) {
  return canonical(executable).startsWith(`${canonical(bundle)}/Contents/MacOS/`);
}
const apps = async (ops, timeout) => parseLaunchServices(await read(ops, "/usr/bin/lsappinfo", ["list"], timeout));
const processes = async (ops, timeout) => {
  const rows = parseAppProcesses(await read(ops, "/bin/ps", ["-axww", "-o", "pid=,ppid=,stat=,comm="], timeout));
  if (!rows.length) throw new Error("Could not inspect macOS bundle processes.");
  return rows;
};
const registered = (rows, bundle, pid) => rows.some((row) => row.id === APP_ID && canonical(row.bundle) === canonical(bundle) && row.pid === pid && row.type === "Foreground");

/**
 * Which of `pids` the app's Electron binary is running as plain Node rather than as the app.
 *
 * Electron decides that from one thing, a non-empty `ELECTRON_RUN_AS_NODE` in its environment
 * (`getenv`, so the first entry with that name wins), and that is the only thing read here: no
 * argument, script name or parent is evidence of it. The MCP server and hooks that Mission
 * Control registers in `~/.claude.json` and `~/.claude/settings.json` run the MAIN executable this
 * way, so a `claude` an operator starts in a terminal holds a `Contents/MacOS` process that never
 * was, and never will be, a GUI instance.
 *
 * Each process's argv and environment come from `ops.processArguments` - the kernel's own record,
 * read in-process by the shipped state-lock addon with no child process. Per pid that costs two
 * `sysctl` calls (`KERN_ARGMAX` to size the buffer, then `KERN_PROCARGS2`) into one `ARG_MAX`-sized
 * buffer, plus a `kill(pid, 0)` only when the second call fails, to tell an exited pid from an
 * unreadable one. `ps -E` reads the same record and then joins its entries with unescaped
 * spaces, so there a value such as `NOTE=x ELECTRON_RUN_AS_NODE=1` reads exactly like a real flag; here each environment
 * entry is its own string, and only an entry whose own name is the flag counts. A caller pays for
 * this only when such a process exists (see `inspectAppLaunches` for why that budget matters).
 *
 * The environment can hold credentials (a dispatched MCP server's carries its daemon bearer).
 * It is tested for the one flag and for the background service's ownership marker (`SERVICE_MARKER_KEY`) and
 * discarded, never stored, returned, logged or put in an error: only two booleans leave.
 *
 * Returns pid -> {nodeMode, argv, service}. A pid missing from the map was no longer running; one whose
 * arguments could not be read is not Node mode, which keeps it the caller's conservative answer.
 */
function readProcessModes(ops, pids) {
  const modes = new Map();
  for (const pid of new Set(pids)) {
    const record = ops.processArguments ? ops.processArguments(pid) : null;
    if (record === undefined) continue;
    const flag = record?.env.find((entry) => entry.startsWith("ELECTRON_RUN_AS_NODE="));
    // Like the flag, the background service's ownership marker is tested for and discarded: only the boolean leaves.
    const service = Boolean(record?.env.some((entry) => entry.startsWith(`${SERVICE_MARKER_KEY}=`)));
    modes.set(pid, {nodeMode: Boolean(flag && flag.length > "ELECTRON_RUN_AS_NODE=".length), argv: record?.argv ?? [], service});
  }
  return modes;
}

/**
 * The bundled scripts Mission Control registers for agents it does not launch itself, from the
 * one shared list. `OPERATOR_SATELLITES` documents why letting them run through a swap is safe,
 * and `test/operator-satellites.test.ts` checks that claim against the real build.
 */
const SATELLITE_SCRIPTS = Object.values(OPERATOR_SATELLITES);

/**
 * True when a Node-mode process's FIRST argument is one of this bundle's own satellite scripts.
 * Only the first argument counts: a satellite path passed further along is data to some other
 * script, which this cannot vouch for.
 */
function runsSatellite(argv, bundle) {
  const script = argv[1];
  return typeof script === "string" && [...new Set([bundle, canonical(bundle)])]
    .some((root) => SATELLITE_SCRIPTS.some((path) => script === `${root}/Contents/Resources/app/${path}`));
}

/** Read shell words and mark expansion, without evaluating it or reading environment values. */
function literalShellWords(command) {
  const words = [];
  let word = "", quote = "", expanded = false, commandSubstitution = false;
  const finish = () => {
    if (word) words.push({value: word, expanded, commandSubstitution, operator: false});
    word = "";
    expanded = false;
    commandSubstitution = false;
  };
  for (let index = 0; index < command.length; index++) {
    const character = command[index];
    if (character === "\\" && quote !== "'") {
      const next = command[index + 1];
      // Inside double quotes, backslash only escapes these shell characters.
      if (next !== undefined && (!quote || /[$`"\\\n]/.test(next))) {
        if (next !== "\n") word += next;
        index++;
      } else word += character;
    } else if (quote) {
      if (character === quote) quote = "";
      else {
        if (quote !== "'" && /[$`]/.test(character)) expanded = true;
        if (quote !== "'" && (character === "`" || (character === "$" && command[index + 1] === "("))) commandSubstitution = true;
        word += character;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "#" && !word) {
      while (index < command.length && command[index] !== "\n") index++;
    } else if (/[\s;|&()<>]/.test(character)) {
      finish();
      let operator = character;
      if ((character === "<" || character === ">") && [character, "&"].includes(command[index + 1])) operator += command[++index];
      if (character === "\n" || !/\s/.test(character)) words.push({value: operator, expanded: false, operator: true});
    } else {
      if (/[$`]/.test(character)) expanded = true;
      if (character === "`" || (character === "$" && command[index + 1] === "(")) commandSubstitution = true;
      word += character;
    }
  }
  finish();
  return words;
}

// launchctl prints one argument per line. Decode executable paths separately from
// shell source, whose quoting must survive until literalShellWords reads it.
const printedPath = (value) => value.replace(/\\([\\ "'])/g, "$1").replace(/^(["'])(.*)\1$/, "$2");

/** Inspect open's launch targets, excluding app argv, I/O paths and shell redirections. */
function openLaunchesBundle(words, bundle, shell) {
  const args = [];
  let redirect = false;
  for (const [index, word] of words.entries()) {
    if (word.operator) {
      if (!/^[<>]/.test(word.value)) break;
      redirect = true;
    } else if (redirect) redirect = false;
    else if (!(/^\d+$/.test(word.value) && words[index + 1]?.operator && /^[<>]/.test(words[index + 1].value))) {
      args.push({...word, value: shell ? word.value : printedPath(word.value)});
    }
  }
  const matchesBundle = (word) => {
    if (word.expanded) return true; // An unresolved launch target cannot be declared safe.
    let path = word.value;
    if (/^file:/i.test(path)) {
      try { path = fileURLToPath(path); } catch { return false; }
    }
    return canonical(path) === canonical(bundle);
  };
  const appName = basename(bundle).replace(/\.app$/i, "").toLowerCase();
  const applications = [];
  let target = false, reveal = false, editor = false, options = true;
  const select = (flag, word) => {
    if (!word) return;
    applications.push(word.expanded || (flag === "b" ? word.value === APP_ID
      : matchesBundle(word) || (!word.value.includes("/") && word.value.replace(/\.app$/i, "").toLowerCase() === appName)));
  };
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (options && word.value === "--args") break;
    if (options && word.value === "--") { options = false; continue; }
    if (options && ["--env", "--stdin", "--stdout", "--stderr", "--arch"].includes(word.value)) { index++; continue; }
    if (options && word.value.startsWith("-")) {
      if (word.value.startsWith("--")) continue;
      for (let offset = 1; offset < word.value.length; offset++) {
        const flag = word.value[offset];
        if (flag === "R") reveal = true;
        if ("etfh".includes(flag)) editor = true;
        if ("abs".includes(flag)) {
          const value = word.value.slice(offset + 1);
          const argument = value ? {...word, value} : args[++index];
          if (flag !== "s") select(flag, argument);
          break;
        }
      }
      continue;
    }
    target ||= matchesBundle(word);
  }
  // An explicitly selected application receives file operands as data. -R only reveals them.
  return !reveal && (applications.length ? applications.some(Boolean) : !editor && target);
}

function commandLaunchesBundle(words, bundle, shell = false) {
  // Substitutions run before the outer command, including in data arguments,
  // assignments and redirects. Refuse them before skipping any such position.
  if (shell && words.some((word) => word.commandSubstitution)) return true;
  let executable = true, wrapper = "", optionValue = false, redirect = false;
  for (const [index, word] of words.entries()) {
    if (word.operator) {
      if (/^[<>]/.test(word.value)) redirect = true;
      else { executable = true; wrapper = ""; optionValue = false; }
      continue;
    }
    if (redirect) { redirect = false; continue; }
    if (optionValue) { optionValue = false; continue; }
    if (/^\d+$/.test(word.value) && words[index + 1]?.operator && /^[<>]/.test(words[index + 1].value)) continue;
    if (!executable || /^[A-Za-z_]\w*=/.test(word.value)) continue;
    if (word.expanded) return true;
    if (["!", "if", "then", "else", "elif", "do", "while", "until", "{"].includes(word.value)) continue;
    const path = shell ? word.value : printedPath(word.value);
    const name = path.split("/").at(-1);
    if (["exec", "env", "command", "nohup", "nice", "arch"].includes(name) || (shell && path === "builtin")) { wrapper = name; continue; }
    if (wrapper && word.value.startsWith("-")) {
      // env -S splits and expands a command string using its own grammar. Refuse
      // that execution source, including attached and clustered short options.
      if (wrapper === "env" && /^(?:-[iv0]*S|--split-string(?:=|$))/.test(word.value)) return true;
      optionValue = (wrapper === "exec" && word.value === "-a")
        || (wrapper === "env" && ["-u", "--unset", "-C", "--chdir"].includes(word.value))
        || (wrapper === "nice" && word.value === "-n")
        || (wrapper === "arch" && ["-arch", "-d", "-e"].includes(word.value));
      continue;
    }
    // eval and source builtins execute additional shell source. Refuse them at
    // an executable position without reading, evaluating or logging that source.
    if (shell && ["eval", ".", "source"].includes(path)) return true;
    if (path.startsWith("/") && isMain(path, bundle)) return true;
    if ((path === "open" || canonical(path) === canonical("/usr/bin/open")) && openLaunchesBundle(words.slice(index + 1), bundle, shell)) return true;
    if (/(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(canonical(path))) {
      // A nested shell can interpret quoted data as executable source again.
      // Refuse that uncertainty without evaluating code or reading environments.
      if (shell) return true;
      for (let argument = index + 1; argument < words.length; argument++) {
        const option = words[argument].value;
        if (option === "--" || !/^[+-]/.test(option)) break;
        if (words[argument].expanded) return true;
        if (option === "--command" || /^-[^-oO]*c/.test(option)) {
          // launchctl print does not delimit embedded newlines from later argv.
          // More printed lines could extend the source, not just supply $0/$1.
          // Refuse that ambiguity instead of inspecting only its first line.
          const source = words[argument + 1];
          return words.length !== argument + 2 || !source || source.expanded
            || commandLaunchesBundle(literalShellWords(source.value), bundle, true);
        }
        // -o/+o and bash -O/+O consume a named option, even in a flag cluster.
        // Its operand must not hide a subsequent -c from preflight.
        if (/^[+-][^-]*[oO]$/.test(option) || ["--rcfile", "--init-file"].includes(option)) {
          if (!words[++argument] || words[argument].expanded) return true;
          continue;
        }
        if (/^[+-][a-zA-Z]+$/.test(option) && !/[oO]/.test(option)) continue;
        if (["--login", "--noprofile", "--norc", "--posix", "--restricted", "--verbose", "--nolineediting"].includes(option)) continue;
        // Unknown option syntax could consume another operand. Do not guess where
        // executable source begins or evaluate it to find out.
        return true;
      }
      // Without inline -c source, the shell can execute a script or stdin that
      // this read-only inventory cannot inspect. Do not declare it safe.
      return true;
    }
    executable = false;
  }
  return false;
}

/** Match executable positions; expanded or nested shell execution fails closed. */
export function jobLaunchesBundle(text, bundle) {
  const program = /^\s*program = (.*)$/m.exec(text)?.[1] ?? "";
  const argumentsBlock = /^\s*arguments = \{\n([\s\S]*?)^\s*\}/m.exec(text)?.[1] ?? "";
  const argv = argumentsBlock.trim() ? argumentsBlock.trim().split("\n").map((line) => line.trim()) : [];
  // Program controls exec; when present, argv[0] is only the process's display name.
  // Actual argv entries have no shell expansion or control-operator semantics.
  return commandLaunchesBundle([program.trim() || argv[0] || "", ...argv.slice(1)]
    .map((value) => ({value, expanded: false, operator: false})), bundle);
}

/**
 * Every job in the user's GUI launchd domain, read from ONE `launchctl dumpstate`, or null when
 * that dump cannot be proven complete.
 *
 * `dumpstate` prints each service in exactly the shape `launchctl print gui/<uid>/<label>`
 * does, headed `gui/<uid>/<label> = {`, and launchd answers it from memory in a fraction of a
 * second where ~470 serial prints took 4-31s. A null sends the caller back to printing each job.
 *
 * A block runs from its header to the next column-0 header, never to the first closing brace,
 * because an argument with an embedded newline can print a `}` of its own at column 0. The same
 * newline can print a line that LOOKS like a header, which would end a job early and hand the
 * rest of its source - an `exec` of this bundle, say - to a section nobody reads. One dump holds
 * every domain, so it is accepted only when the whole of it is accounted for:
 *
 * - every column-0 line is a header in launchd's own grammar (`system`, `<kind>/<id>` or a
 *   service beneath one) or a bare `}`; launchd indents everything else with tabs;
 * - no header appears twice;
 * - launchd prints every service in one unbroken run directly after its own domain's block, so a
 *   service header beneath any other domain - `pid/1/<x>` inside a GUI job, say - is refused;
 * - every domain that states a service count holds exactly that many service blocks, and the
 *   GUI domain's blocks are exactly the labels it lists.
 *
 * Together these bound every GUI job but one by the next GUI job's own header: a forged header
 * of any kind inside it would interrupt the run. The run's LAST job is the exception, because a
 * forged DOMAIN header after it reads like the next domain launchd prints. The caller therefore
 * reads that one job with `launchctl print` rather than from the dump - see `readGuiJobs` - which
 * is exactly the evidence the per-job fallback holds for every job. Map order is dump order.
 */
const DUMP_HEADER = /^(system|(?:gui|user|login|pid)\/\d+)(?:\/.+)? = \{$/;
export function parseGuiJobs(dump, uid) {
  const domain = `gui/${uid}`;
  if (dump.split("\n").some((line) => line && !line.startsWith("\t") && line !== "}" && !DUMP_HEADER.test(line))) return null;
  const sections = new Map();
  const counted = new Map();
  const headers = [...dump.matchAll(/^(\S.*) = \{$/gm)];
  let current = null;
  for (const [index, header] of headers.entries()) {
    const name = header[1];
    if (sections.has(name)) return null;
    sections.set(name, dump.slice(header.index, headers[index + 1]?.index ?? dump.length));
    const owner = DUMP_HEADER.exec(header[0])?.[1];
    if (owner === name) { current = name; continue; }
    if (owner !== current) return null;
    counted.set(owner, (counted.get(owner) ?? 0) + 1);
  }
  for (const [name, text] of sections) {
    if (DUMP_HEADER.exec(`${name} = {`)?.[1] !== name) continue; // a service, not a domain
    const stated = /^\tservice count = (\d+)$/m.exec(text)?.[1];
    if (stated !== undefined && Number(stated) !== (counted.get(name) ?? 0)) return null;
  }
  const summary = sections.get(domain);
  if (!summary) return null;
  const count = Number(/^\s*service count = (\d+)\s*$/m.exec(summary)?.[1] ?? NaN);
  const listing = /^\s*services = \{\n([\s\S]*?)^\s*\}\s*$/m.exec(summary)?.[1];
  if (!Number.isInteger(count) || listing === undefined) return null;
  const listed = new Set();
  for (const line of listing.split("\n")) {
    if (!line.trim()) continue;
    const label = /^\s*\S+\s+\S+\s*\t(.+)$/.exec(line)?.[1];
    if (!label || listed.has(label)) return null;
    listed.add(label);
  }
  const jobs = new Map();
  for (const [name, text] of sections) if (name.startsWith(`${domain}/`)) jobs.set(name.slice(domain.length + 1), text);
  if (listed.size !== count || jobs.size !== count || [...listed].some((label) => !jobs.has(label))) return null;
  return jobs;
}

/**
 * The fallback when `dumpstate` is unreadable: `launchctl list`, then one print per label. Its
 * cost is the one recorded on `inspectAppLaunches`, and it is what every sweep paid before.
 */
async function printGuiJobs(ops, budget, evaluate) {
  const listing = await read(ops, "/bin/launchctl", ["list"], budget());
  if (!/^PID\s+Status\s+Label/m.test(listing)) throw new Error("Could not inspect the user launchd job list.");
  const labels = listing.split("\n").flatMap((line) => {
    const match = /^(?:\d+|-)\s+-?\d+\s+(.+)$/.exec(line);
    return match ? [match[1]] : [];
  });
  // Bounded concurrency avoids serially paying one subprocess startup per login item.
  let next = 0;
  await Promise.all(Array.from({length: Math.min(8, labels.length)}, async () => {
    while (next < labels.length) {
      const label = labels[next++];
      const printed = await printGuiJob(ops, label, budget());
      if (printed !== null) evaluate(label, printed);
    }
  }));
}

/** A GUI job's `launchctl print`, or null when it left the domain mid-read. */
async function printGuiJob(ops, label, timeout) {
  const result = await ops.run("/bin/launchctl", ["print", `gui/${ops.uid}/${label}`], timeout);
  // launchctl list includes inherited user-domain services, and jobs can exit mid-read.
  if (result.code === 113) return null; // no service in this GUI domain
  if (result.code !== 0) throw new Error("Could not inspect a GUI launchd job. Check launchctl before retrying.");
  return result.stdout;
}

/**
 * Evaluate every GUI job from one `dumpstate`, re-reading only the run's last job with `launchctl
 * print` because nothing in the dump bounds it (see `parseGuiJobs`). Returns false, having
 * evaluated nothing, when the dump is unreadable or unproven, so the caller prints each job.
 */
async function readGuiJobs(ops, budget, evaluate) {
  let result;
  const timeout = budget();
  try { result = await ops.run("/bin/launchctl", ["dumpstate"], timeout); } catch { return false; }
  const jobs = result.code === 0 ? parseGuiJobs(result.stdout, ops.uid) : null;
  if (!jobs) return false;
  const last = [...jobs.keys()].at(-1);
  for (const [label, text] of jobs) if (label !== last) evaluate(label, text);
  if (last !== undefined) {
    const printed = await printGuiJob(ops, last, budget());
    if (printed !== null) evaluate(last, printed);
  }
  return true;
}

// A probe gets whatever is left of its caller's deadline, never a smaller fixed slice. A probe
// that runs out of time rejects rather than being retried, so a per-probe cap bought nothing but
// an earlier failure: on a busy Mac one `ps` or `launchctl print` taking more than two seconds
// failed the whole update and then its recovery, well inside the deadline the caller had set.
//
// That holds for the whole sweep, not only the probes inside it, so the budget is a parameter all
// the way out to `assertSafeAppLaunch`.
export async function inspectAppLaunch(
  bundle,
  ops = realMacAppOps(),
  timeout = LAUNCH_INSPECTION_TIMEOUT_MS,
) {
  return (await inspectAppLaunches([bundle], ops, timeout))[0];
}

/**
 * ONE launchd sweep, evaluated for every bundle in `bundles`, in order.
 *
 * The sweep is machine-wide: `launchctl list` plus one `launchctl print` per user launchd label,
 * and nothing in it depends on which bundle is being asked about until the very last step, where
 * each printed job is tested against a bundle path. So several bundles share one sweep, and
 * every bundle still receives both checks - a respawn job that launches it, and a main process
 * that is not a registered Foreground app - against a snapshot at least as fresh as a second,
 * later sweep would have read.
 *
 * What a sweep costs, because it sets every deadline that guards one. This is the one place
 * these numbers are recorded; callers say only why they need their own deadline. The jobs come
 * from one `launchctl dumpstate` plus one print of its last GUI job (see `readGuiJobs`): about
 * 0.14s for the dump of 468 GUI jobs on a Mac whose
 * load average was 18, where printing them one at a time took 24s. The per-label fallback, and
 * every sweep before the dump, costs what follows. launchd answers
 * the prints essentially serially, so extra concurrency buys nothing (554 labels: 4.7s at 8-wide,
 * 4.1-4.4s at 16, 32 and 64), and the cost is set by the host's label count, which this app does
 * not control. On a developer Mac with ~550 labels one sweep took 4.1-5.3s idle and 19-31s under
 * a concurrency-6 test suite, which is why a fixed 15s cap refused 20 of 25 loaded sweeps. A
 * detached install used to run five sweeps - its parent-exit checkpoint asked about the source
 * and the target separately, twice - and now runs three (2,855 probe calls down to 1,738).
 *
 * An unregistered main process adds one in-process argument read per such pid - two `sysctl`
 * calls, a third system call only when the read fails - shared by every bundle and spawning
 * nothing (`readProcessModes`), which is what tells an MCP server or hook
 * running the binary as Node from a second app instance. A sweep with none pays nothing.
 */
export async function inspectAppLaunches(
  bundles,
  ops = realMacAppOps(),
  timeout = LAUNCH_INSPECTION_TIMEOUT_MS,
) {
  const deadline = ops.now() + timeout;
  const budget = () => {
    const remaining = deadline - ops.now();
    if (remaining <= 0) throw new Error("Could not inspect all launchd jobs before the time limit. Retry the update after checking launchctl.");
    return remaining;
  };
  const registrations = await apps(ops, budget());
  const running = await processes(ops, budget());
  const jobs = bundles.map(() => []);
  const evaluate = (label, text) => {
    // Read once per job; only the bundle comparison below differs between bundles.
    const pid = Number(/^\s*pid = (\d+)\s*$/m.exec(text)?.[1]);
    const managed = /^\s*managed_by = com\.apple\.runningboard\s*$/m.test(text);
    // The opt-in background service runs this bundle as Node under launchd, and the updater suspends it
    // around the swap, so its own two jobs are not a launch conflict. Any other job still is.
    if (isOwnServiceJob(label, text)) return;
    for (const [index, bundle] of bundles.entries()) {
      if (!jobLaunchesBundle(text, bundle)) continue;
      if (managed && registered(registrations, bundle, pid)) continue;
      jobs[index].push(label);
    }
  };
  if (!(await readGuiJobs(ops, budget, evaluate))) await printGuiJobs(ops, budget, evaluate);
  const candidates = bundles.map((bundle) => running.filter((row) => isMain(row.executable, bundle) && !registered(registrations, bundle, row.pid)));
  // Only an unregistered main process needs its command line read, and every bundle shares the
  // read. A process that checked in with LaunchServices in any role is an app, whatever its
  // environment says, so it is never read and stays a conflict.
  const checkedIn = (pid) => registrations.some((app) => app.pid === pid);
  const modes = readProcessModes(ops, candidates.flat().filter((row) => !checkedIn(row.pid)).map((row) => row.pid));
  const appInstance = (row) => {
    if (checkedIn(row.pid)) return true;
    // Read and not found: it exited, so it can no longer conflict with a launch. That is what
    // lets a hook that ends between the snapshot and the read pass.
    const mode = modes.get(row.pid);
    return mode ? !mode.nodeMode : false;
  };
  return bundles.map((bundle, index) => ({
    jobs: jobs[index].sort(),
    unregistered: candidates[index].filter(appInstance).map((row) => row.pid),
  }));
}

/** One of the two jobs `mctl service install` writes: our label and the ownership marker in its environment. */
export function isOwnServiceJob(label, text) {
  return SERVICE_LABELS.includes(label) && text.includes(SERVICE_MARKER_KEY);
}

const quote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
export function launchConflictMessage(conflicts, uid) {
  const lines = [];
  for (const label of conflicts.jobs) {
    // Control characters cannot safely be displayed as a command. Refuse, never rewrite one.
    if ([...label].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) {
      lines.push("A launchd job with a non-printable label launches this app. Inspect launchctl list and remove that job manually.");
    } else {
      lines.push(`Launchd job ${label} can restart Mission Control outside the updater. Remove it yourself in Terminal: launchctl bootout ${quote(`gui/${uid}/${label}`)}`);
    }
  }
  if (conflicts.unregistered.length) lines.push(`Mission Control process ${conflicts.unregistered.join(", ")} is not registered as a Foreground app in LaunchServices. Quit that instance after removing any respawn job, then open Mission Control from Finder or the Dock.`);
  return lines.length ? `${lines.join("\n")}\nNo launchd job was removed. Retry the update after resolving this launch conflict.` : null;
}

export async function assertSafeAppLaunch(
  bundle,
  ops = realMacAppOps(),
  timeout = LAUNCH_INSPECTION_TIMEOUT_MS,
) {
  await assertSafeAppLaunches([bundle], ops, timeout);
}

/**
 * `assertSafeAppLaunch` for several bundles from ONE sweep - see `inspectAppLaunches`.
 *
 * Refuses on the first bundle, in the order given, that has a conflict, which is the same
 * refusal a run of sequential single-bundle checks would have raised first.
 */
export async function assertSafeAppLaunches(
  bundles,
  ops = realMacAppOps(),
  timeout = LAUNCH_INSPECTION_TIMEOUT_MS,
) {
  for (const inspection of await inspectAppLaunches(bundles, ops, timeout)) {
    const message = launchConflictMessage(inspection, ops.uid);
    if (message) throw new Error(message);
  }
}

async function poll(ops, timeout, check, message, {starvedProbeHolds = false} = {}) {
  const deadline = ops.now() + timeout;
  let answered = false;
  do {
    let done;
    // The rest of the deadline, for the reason `inspectAppLaunch` gives.
    const budget = Math.max(1, deadline - ops.now());
    try { done = await check(budget); }
    catch (error) {
      // Only the LaunchServices wait asks for this (`starvedProbeHolds`); every other wait reports
      // a probe's failure as it always did.
      //
      // The last probe can get only the sliver of the deadline left after the final sleep - often
      // less than a healthy `lsappinfo` takes - and a probe out of time rejects. Once an earlier
      // probe has answered, that one rejection means only that the condition still held at the
      // deadline, so the wait's own message, which says what held, is the one reported. What
      // counts is the budget of the command that ran out: a probe runs several in turn, each on
      // what the one before left, so a probe that began with time to spare can still starve its
      // last command. A command that had a fair budget and still ran out hung, which says nothing
      // about what an earlier probe saw, and is reported as itself, as is any other failure.
      const starvedOf = Number.isFinite(error?.budget) ? error.budget : budget;
      if (starvedProbeHolds && error?.timedOut === true && answered && starvedOf < STARVED_PROBE_MS) break;
      throw error;
    }
    if (done) return;
    answered = true;
    const remaining = deadline - ops.now();
    if (remaining <= 0) break;
    await ops.sleep(Math.min(POLL_MS, remaining));
  } while (ops.now() < deadline);
  throw new Error(typeof message === "function" ? message() : message);
}

/** Which of the service's two jobs a Node-mode process is, from the script it runs; null for anything else. */
function serviceRole(argv) {
  const script = basename(argv[1] ?? "");
  if (script === "index.mjs") return "daemon";
  if (script === "foreman-worker.mjs") return "Foreman worker";
  return null;
}

/**
 * One unowned bundle holder, for a person. `mode` is its `readProcessModes` entry, when the last
 * poll read one; `parent` is its parent's row from the same snapshot. The command line is tested
 * for the check-supervisor marker and otherwise never printed.
 */
async function describeBundleHolder(row, bundle, ops, mode, parent) {
  if (isMain(row.executable, bundle) && !mode?.nodeMode) return `pid ${row.pid} (the Mission Control app is still running)`;
  let args = mode?.nodeMode ? mode.argv.join(" ") : "";
  if (!mode?.nodeMode) try {
    const result = await ops.run("/bin/ps", ["-ww", "-p", String(row.pid), "-o", "args="], COMMAND_TIMEOUT_MS);
    if (result.code === 0) args = result.stdout;
  } catch { /* The executable still identifies a helper below. */ }
  const orphaned = row.ppid === 1 ? " whose parent already exited" : "";
  // The service's own jobs are what launchd keeps alive inside the bundle, and launchd is their parent (pid 1), so
  // "whose parent already exited" would hide the one fact a person can act on. The marker identifies them.
  const role = mode?.nodeMode && mode.service ? serviceRole(mode.argv) : null;
  if (role) return `pid ${row.pid} (the background service ${role} running under launchd is still running; turn the service off, retry the update, then turn it back on)`;
  if (args.includes(CHECK_SUPERVISOR_MARKER)) return `pid ${row.pid} (a workflow check${orphaned} is still running)`;
  // Name who started it, which is what a person can act on: the terminal session or tool that
  // runs a script on this app's runtime, not the app itself.
  if (mode?.nodeMode) return row.ppid === 1 || !parent
    ? `pid ${row.pid} (a script on Mission Control's bundled Node${row.ppid === 1 ? " whose parent is launchd" : " whose parent could not be identified"} is still running)`
    : `pid ${row.pid} (a script ${basename(parent.executable)} runs on Mission Control's bundled Node is still running)`;
  return `pid ${row.pid} (${basename(row.executable)}${orphaned} is still running)`;
}

/**
 * Wait until nothing that must stop before the swap still runs from `bundle`.
 *
 * That is every process beneath the bundle with one exception: a Node-mode process (see
 * `readProcessModes`) that Mission Control does not own and that runs one of this bundle's own
 * satellite scripts (`runsSatellite`) - the MCP server or a hook that a terminal `claude` or
 * `codex` started from the user-level integrations. Such a process may live as long as its
 * session, so waiting for it would fail the update for as long as the operator keeps working,
 * and it is not this updater's to signal. Nor does it need to stop: every swap renames bundles
 * and never writes into one, so the process keeps the files it already has open, and its
 * satellite read its single bundled script whole at startup. Its next launch runs the new build.
 *
 * Any other Node-mode script, an orphaned workflow check included, is still waited on, and a
 * timeout names it as a script on the bundled runtime and who started it, never as the app.
 */
export async function waitForBundleExit(bundle, ops, timeout = 120_000, onWaiting, owners = []) {
  let remaining = [];
  let snapshot = [];
  let modes = new Map();
  const started = ops.now();
  const signalled = new Map();
  const ownerOf = (row) => {
    const candidates = owners.filter((owner) => owner.pid === row.pid);
    if (!candidates.length) return null;
    const identity = ops.identity(row.pid);
    if (!identity) return null;
    const fingerprint = createHash('sha256').update(identity).digest('hex');
    return candidates.find((owner) => owner.fingerprint === fingerprint);
  };
  const describe = (row) => `${row.pid} (${row.executable}; ${row.work}; parent ${row.ppid}; state ${row.state})`;
  // No scheduler state: it flips between polls, every text change closes and reopens the native dialog, and a
  // person cannot act on it.
  const describeWaiting = (row) => `${row.pid} (${row.executable}; ${row.work}; parent ${row.ppid})`;
  let timedOut = false;
  try {
    await poll(ops, timeout, async (budget) => {
      snapshot = await processes(ops, budget);
      remaining = snapshot.filter((row) => inBundle(row.executable, bundle));
      // One in-process argument read (two `sysctl` calls) per bundle process, spawning nothing.
      // Ownership is the one thing that keeps a satellite in the wait: work Mission Control owns
      // is always cleaned up.
      modes = readProcessModes(ops, remaining.map((row) => row.pid));
      const operatorSatellite = (row) => modes.get(row.pid)?.nodeMode && runsSatellite(modes.get(row.pid).argv, bundle);
      remaining = remaining.filter((row) => ownerOf(row) || !operatorSatellite(row));
      for (const row of remaining) {
        const owner = ownerOf(row);
        row.work = owner?.work ?? 'Mission Control bundle process; work ownership could not be verified';
        // A captured exact identity, never an executable path or recycled PID, authorizes cleanup.
        // Checks retain their group leader identity, so the signal also reaches branch children.
        if (!owner || row.pid <= 1 || row.pid === process.pid || ops.now() - started < 5000) continue;
        const signalKey = `${row.pid}:${owner.fingerprint}`;
        const previous = signalled.get(signalKey);
        if (previous?.signal === 'SIGKILL') continue;
        const signal = previous ? 'SIGKILL' : 'SIGTERM';
        if (previous && ops.now() - previous.at < 5000) continue;
        if (ownerOf(row) !== owner) continue;
        try {
          ops.kill(owner.group ? -row.pid : row.pid, signal);
          signalled.set(signalKey, {signal, at: ops.now()});
        } catch { /* Reinspect exit/identity on the next poll; report a persistent blocker. */ }
      }
      if (remaining.length) onWaiting?.(`Waiting for background work to stop: ${remaining.map(describeWaiting).join(", ")}. Mission Control is cleaning up owned work and will reopen automatically.`);
      return remaining.length === 0;
    }, () => { timedOut = true; return "Mission Control bundle processes did not exit."; });
  } catch (error) {
    if (!timedOut || !remaining.length) throw error;
    const named = remaining.slice(0, BUNDLE_HOLDERS_NAMED);
    const holders = await Promise.all(named.map((row) => ownerOf(row)
      ? `pid ${describe(row)}` : describeBundleHolder(row, bundle, ops, modes.get(row.pid), snapshot.find((parent) => parent.pid === row.ppid))));
    const more = remaining.length - named.length;
    // A service job is identified by its marker, so it is never reported as unverified.
    const identified = (row) => ownerOf(row) || (modes.get(row.pid)?.nodeMode && modes.get(row.pid).service && serviceRole(modes.get(row.pid).argv));
    const unverified = named.some((row) => !identified(row)) ? "; work ownership could not be verified" : "";
    throw new Error(`Mission Control bundle processes did not exit: ${holders.join("; ")}${more ? `; and ${more} more` : ""}${unverified}. Mission Control will reopen the previous build automatically.`);
  }
}

/**
 * Wait for the person to quit the app itself: every process in the bundle that is not a Node-mode script (the
 * windowed main process and its Electron helpers). Background service jobs are Node-mode, so they are not waited on
 * here. The CLI installer waits on this before it stops the service, so a still-open app is never left running
 * without its daemon.
 */
export async function waitForAppExit(bundle, ops, timeout = 120_000) {
  await poll(ops, timeout, async (budget) => {
    const rows = (await processes(ops, budget)).filter((row) => inBundle(row.executable, bundle));
    const modes = readProcessModes(ops, rows.map((row) => row.pid));
    return !rows.some((row) => !modes.get(row.pid)?.nodeMode);
  }, () => "The Mission Control app is still open. Quit it, then run the installer again.");
}

/** How many blocking processes a bundle-exit timeout describes by name. */
export const BUNDLE_HOLDERS_NAMED = 3;

/**
 * The LaunchServices registrations of `bundle` whose process is still running from it.
 *
 * Any other row naming the bundle is stale and cannot conflict with a launch. macOS keeps a quit
 * app's Foreground row, with its exited pid, for as long as any process in the app's coalition is
 * alive, however long ago its parent exited and whatever session it moved to. On 2026-12-21 that was
 * 26 dev servers, test runs and browsers that Mission Control's agent sessions had started, which
 * outlived Quit because nothing stopped them (`sdk/session-leftovers.ts` now does). `open` starts a
 * fresh instance while such a row remains, and LaunchServices then replaces it with the new pid
 * (observed on macOS 27.3 with a throwaway app whose setsid'd child outlived it). A row whose pid now
 * runs another program (a reused pid) is stale for the same reason. A zombie has exited.
 */
export async function runningRegistrations(bundle, ops, timeout = COMMAND_TIMEOUT_MS) {
  const deadline = ops.now() + timeout;
  const budget = () => Math.max(1, deadline - ops.now());
  const rows = (await apps(ops, budget())).filter((row) => canonical(row.bundle) === canonical(bundle));
  if (!rows.length) return [];
  const running = await processes(ops, budget());
  return rows.flatMap((row) => {
    const entry = running.find((candidate) => candidate.pid === row.pid);
    // `main`: the process is the bundle's own app executable, not a helper or tool inside it.
    return entry && !entry.state.startsWith("Z") && inBundle(entry.executable, bundle)
      ? [{...row, state: entry.state, main: isMain(entry.executable, bundle)}] : [];
  });
}

/**
 * Register `bundle` and wait until no registration of it is still running, so `open` starts a
 * fresh instance. Every launch waits this way: an in-place update, the binary installer's first
 * launch and its rollback reopen, a protocol-1 relocation and an app-name migration.
 *
 * Only a registration whose process still runs from the bundle is waited out (`runningRegistrations`).
 * The row of a quit app is stepped past, because macOS keeps it for as long as anything the app
 * started is alive: its coalition outlives it, and that is true of processes an agent session
 * started, which reparent to launchd and keep running after Quit. `open` starts a fresh instance
 * while such a row remains and LaunchServices replaces the row with the new pid (observed on
 * macOS 27.3 with a throwaway app whose setsid'd child outlived it). A dead row therefore cannot
 * make `open` re-activate anything, and it cannot fake a launch either: `verifyAppLaunch` and the
 * migration's readiness check both require the new pid to be registered as a Foreground app.
 *
 * The original wait, which refused any row naming the bundle, stalled the in-place update, the
 * installer and every recovery for 25 seconds on that row and then failed them.
 *
 * `accept` lets a caller that wants the app open end the wait early: a registration it accepts
 * (the app it was about to reopen, opened meanwhile by someone else) resolves true, and waiting
 * for that registration to disappear would refuse a healthy app.
 */
export async function prepareAppLaunch(bundle, ops, timeout = LAUNCH_TIMEOUT_MS, {accept} = {}) {
  await read(ops, LSREGISTER, ["-f", bundle], timeout);
  let open = [];
  let accepted = false;
  await poll(ops, timeout, async (budget) => {
    open = await runningRegistrations(bundle, ops, budget);
    accepted = Boolean(accept) && open.some(accept);
    return accepted || open.length === 0;
  }, () => `LaunchServices still lists an old instance that is still running (pid ${[...new Set(open.map((row) => row.pid))].join(", ")}). The app was not relaunched. Quit that instance, then open Mission Control.`, {starvedProbeHolds: true});
  return accepted;
}

/**
 * True only when `ps` names an owner of `pid` other than this account, in the same read that shows
 * the pid still names the process `identity` describes. A pid handed to another process since says
 * nothing about the one that held it, and an owner that cannot be read is not another account.
 */
async function ownedByAnotherAccount(ops, pid, identity, timeout) {
  try {
    const result = await ops.run("/bin/ps", ["-ww", "-o", "uid=,lstart=,command=", "-p", String(pid)], timeout);
    const match = result.code === 0 ? /^\s*(\d+)\s+([\s\S]*?)\s*$/.exec(result.stdout) : null;
    if (!match || match[2].replace(/\s+/g, " ") !== identity) return false;
    return Number(match[1]) !== ops.uid;
  } catch { return false; }
}

/**
 * One process snapshot that also records when each process started, as `ps` prints `lstart`, so a
 * later read of a pid can tell whether it still names the process this snapshot saw.
 */
async function processStarts(ops, timeout) {
  const rows = (await read(ops, "/bin/ps", ["-axww", "-o", "pid=,stat=,lstart=,comm="], timeout)).split("\n").flatMap((line) => {
    if (!line.trim()) return [];
    const match = /^\s*(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) throw new Error("Could not inspect macOS bundle processes: incomplete process snapshot.");
    return [{pid: Number(match[1]), state: match[2], start: match[3].replace(/\s+/g, " "), executable: match[4]}];
  });
  if (!rows.length) throw new Error("Could not inspect macOS bundle processes.");
  return rows;
}

/** Whether a start identity (`processIdentity`: `lstart` then the command) names a process that started at `start`. */
const startedAt = (identity, start) => identity !== null && identity !== undefined && (identity === start || identity.startsWith(`${start} `));

/**
 * One look for processes that carry this migration attempt's launch argument,
 * `--mission-migration <nonce>`: the new build `open` started (`kind: "target"`), or an `open` still
 * delivering it (`kind: "open"`). They are what recovery must stop, or wait out, before it may treat
 * a launch that recorded no process as one that never happened. Argv comes from the kernel's
 * record (`readProcessModes`); an argument passed further along under another name does not count.
 *
 * Every read of a pid is tied to the process the snapshot saw. The snapshot records when each
 * process started, and the start identity read before its argv must name that same start; the one
 * read after must match it; an owner read must come with that identity too. So a pid that changed
 * owners at any point - an `open` that delivered the target and exited, its pid reused - never
 * vouches for anything, and a nonce is never paired with another process's identity: a signal
 * authorized by that identity reaches only the process the nonce came from. `unsettled` says this
 * look cannot be the last, because a process changed, exited or could not be verified since the
 * snapshot, which may therefore predate a target. The caller looks again. A launch is reported only
 * with that verified identity, so the caller always has one to authorize its signal with.
 *
 * A process running the bundle's main executable whose arguments cannot be read could be exactly
 * that launch, so it refuses the proof rather than being skipped. An `open` whose arguments cannot
 * be read is skipped only once `ps` shows it belongs to another account, whose `open` cannot
 * launch into this session. One of this account, or of an owner `ps` cannot show, could be
 * delivering the launch, so this look is `unsettled`: recovery waits for it to exit.
 */
export async function findMigrationLaunches(bundle, nonce, ops, timeout = COMMAND_TIMEOUT_MS) {
  if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error("Invalid migration launch identity.");
  const rows = (await processStarts(ops, timeout)).filter((row) => !row.state.startsWith("Z")
    && (isMain(row.executable, bundle) || canonical(row.executable) === canonical("/usr/bin/open")));
  const launches = [];
  let unsettled = false;
  for (const row of rows) {
    const before = ops.identity(row.pid);
    if (!startedAt(before, row.start)) { unsettled = true; continue; }
    const record = ops.processArguments ? ops.processArguments(row.pid) : null;
    const after = ops.identity(row.pid);
    if (record === undefined || before !== after) { unsettled = true; continue; }
    if (record === null) {
      if (isMain(row.executable, bundle)) throw new Error(`The arguments of Mission Control process ${row.pid} could not be read, so recovery cannot prove that this update's new build never started. No process was signalled.`);
      if (!(await ownedByAnotherAccount(ops, row.pid, before, timeout))) unsettled = true;
      continue;
    }
    const {argv} = record;
    if (argv.some((argument, index) => argument === "--mission-migration" && argv[index + 1] === nonce)) {
      launches.push({pid: row.pid, identity: before, kind: isMain(row.executable, bundle) ? "target" : "open"});
    }
  }
  return {launches, unsettled};
}

export async function verifyAppLaunch(bundle, nonce, ops, timeout = LAUNCH_TIMEOUT_MS) {
  let detail = "no renderer acknowledgment";
  await poll(ops, timeout, async (budget) => {
    const registrations = await apps(ops, budget);
    const running = await processes(ops, budget);
    const ack = ops.readAck(nonce);
    const main = running.find((row) => row.pid === ack?.pid && isMain(row.executable, bundle));
    detail = `registered=${registrations.some((row) => row.id === APP_ID && canonical(row.bundle) === canonical(bundle))}; process=${main?.state ?? "missing"}; renderer=${ack?.nonce === nonce}`;
    return ack?.nonce === nonce && typeof ack?.bundle === "string" && canonical(ack.bundle) === canonical(bundle) && ack?.identity && ops.identity(ack.pid) === ack.identity && main && !/[TZUX]/.test(main.state) && registered(registrations, bundle, main.pid);
  }, () => `LaunchServices launch could not be verified (${detail}). Check daemon.log and update.log. If other apps also cannot open or the Dock says "not open anymore", restart macOS before trying again.`);
}

/** Only this attempt's argv, executable and rechecked start identity authorize a signal. */
export async function stopAttemptLaunch(bundle, nonce, ops) {
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw new Error("Invalid update launch identity.");
  const owned = [];
  const main = (await processes(ops)).filter((row) => isMain(row.executable, bundle));
  // A main binary running as Node is never a launch, this attempt's or anyone's, so it neither
  // refuses the cleanup nor is signalled by it. The bundle-exit wait below decides about it.
  const modes = readProcessModes(ops, main.map((row) => row.pid));
  for (const row of main) {
    // No mode at all means the kernel reported the pid gone since the snapshot: nothing to stop,
    // and its `ps` read below would fail the retry. An unreadable record still has a mode, so it
    // stays conservative. The bundle-exit wait below rechecks everything that remains.
    const mode = modes.get(row.pid);
    if (!mode || mode.nodeMode) continue;
    const identity = ops.identity(row.pid);
    const command = await read(ops, "/bin/ps", ["-ww", "-p", String(row.pid), "-o", "args="]);
    if (!command.includes(`--mission-update-launch ${nonce}`) || !identity) throw new Error("An app outside this update attempt is running. Close it manually before recovery; no process was signalled.");
    owned.push({pid: row.pid, identity});
  }
  for (const row of owned) if (ops.identity(row.pid) === row.identity) ops.kill(row.pid, "SIGTERM");
  try { await waitForBundleExit(bundle, ops, 5000); }
  catch {
    for (const row of owned) if (ops.identity(row.pid) === row.identity) ops.kill(row.pid, "SIGKILL");
    await waitForBundleExit(bundle, ops, 5000);
  }
}

/** A separate OS process keeps progress visible without holding either app bundle open. */
export function showUpdateProgress(message, launch = spawn, onHidden = () => {}) {
  const child = launch("/usr/bin/osascript", ["-e", `on run argv
    display dialog (item 1 of argv) with title "Updating Mission Control" buttons {"Hide"} default button "Hide"
  end run`, message], {stdio: "ignore"});
  // A missing GUI session must not turn presentation into a failed install.
  child.on("error", () => {});
  let closed = false;
  child.once("exit", (code) => { if (!closed && code === 0) onHidden(); });
  return () => { closed = true; child.kill(); };
}
