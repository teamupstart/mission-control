import { complete, renderCandidates } from "../completion/engine.ts";
import { COMPLETION_SHELLS, completionScript, type CompletionShell } from "../completion/scripts.ts";
import { usageError } from "../present/output.ts";
import { nearest } from "../present/suggest.ts";
import { COMMANDS } from "./index.ts";
import type { CommandSpec } from "./types.ts";

// `mctl completion`: prints the tab-completion script of a shell. The scripts ask `mctl completion
// candidates` for what to offer, so the commands and flags always come from the registry help reads.
//
// It is deliberately outside the headless-mode gate: printing a script needs no daemon, and
// completing must work, with built-in words, while the daemon is down or the preview is off.

const USAGE = `mctl completion (${COMPLETION_SHELLS.join("|")})`;

const DETAILS = `Install it once per shell. The script is printed, never written for you, so you choose where it goes.
A redirect does not create the folder it writes into, so make the folder first if it is new
(mkdir -p ~/.zsh/completions, mkdir -p ~/.config/fish/completions, or
mkdir -p ~/.local/share/bash-completion/completions for the bash-completion option below):

  zsh:   mctl completion zsh > ~/.zsh/completions/_mctl
  bash:  mctl completion bash > ~/.mctl-completion.bash
  fish:  mctl completion fish > ~/.config/fish/completions/mctl.fish

Then start a new shell. Bash does not read a file on its own: add source ~/.mctl-completion.bash
to ~/.bashrc (or ~/.bash_profile for a login shell, as on macOS). If you already load the
bash-completion package, save the script to its directory instead and nothing needs sourcing:

  bash (bash-completion):  mctl completion bash > ~/.local/share/bash-completion/completions/mctl

zsh also needs the directory on its fpath and the completion system started. compinit reads
fpath once, when it runs, so the fpath line must come before any compinit in ~/.zshrc. That
includes the one a framework such as Oh My Zsh runs when it loads: put the line above it. Add the
last two lines only if nothing in your setup runs compinit:

  fpath=(~/.zsh/completions $fpath)
  autoload -Uz compinit
  compinit

To load a script for one shell session, run eval "$(mctl completion bash)",
or eval "$(mctl completion zsh)" after compinit.

Completion offers the commands and flags help lists, the values a flag takes, and, while Mission
Control runs with headless mode on, session, task, workflow, model, Persona, profile and repository
names. With the daemon down or headless mode off it falls back to built-in words and prints no error.
`;

const isShell = (word: string): word is CompletionShell => (COMPLETION_SHELLS as readonly string[]).includes(word);

export const command: CommandSpec = {
  name: "completion",
  summary: "Print the tab-completion script of a shell",
  usage: USAGE,
  details: DETAILS,
  owner: "P10",
  implemented: true,
  completion: { positionals: [{ values: COMPLETION_SHELLS }] },
  run: async (argv, io) => {
    // The scripts' own entry point. It is not a user command: it never fails, and it never writes to stderr.
    if (argv[0] === "candidates") {
      const words = argv[1] === "--" ? argv.slice(2) : argv.slice(1);
      const result = await complete(words, io, COMMANDS);
      io.stdout(renderCandidates(result));
      return 0;
    }
    const [word, ...extra] = argv;
    if (word === undefined) return usageError(io, "completion", `missing the shell. Choose one of ${COMPLETION_SHELLS.join(", ")}`, USAGE);
    if (word.startsWith("-")) return usageError(io, "completion", `unknown flag ${word}`, USAGE);
    if (extra.length > 0) return usageError(io, "completion", `unexpected argument ${extra[0]}`, USAGE);
    const shell = COMPLETION_SHELLS.find((s) => s === word.toLowerCase());
    if (shell === undefined || !isShell(shell)) {
      const close = nearest(word, COMPLETION_SHELLS, (s) => [s]);
      return usageError(io, "completion", `unknown shell ${word}.${close ? ` Did you mean ${close}?` : ""} Choose one of ${COMPLETION_SHELLS.join(", ")}`, USAGE);
    }
    io.stdout(completionScript(shell));
    return 0;
  },
};
