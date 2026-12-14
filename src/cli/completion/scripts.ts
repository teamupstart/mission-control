/**
 * The completion script of each shell. Every script is thin: it hands the words typed so far to
 * `mctl completion candidates` and shows what comes back, so the commands, flags and live values
 * all live in one place (`engine.ts`) and no script has to be regenerated when a command is added.
 * The answer is one candidate per line, `value<TAB>description`, and a first line `@files` when
 * the position also takes a file path.
 */

export const COMPLETION_SHELLS = ["zsh", "bash", "fish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

const ZSH = `#compdef mctl
# zsh completion for mctl. Print it with: mctl completion zsh
_mctl() {
  local out line want_files=0
  local -a lines vals disp
  out="$(command mctl completion candidates -- "\${(@)words[2,CURRENT]}" 2>/dev/null)"
  lines=("\${(@f)out}")
  for line in "\${lines[@]}"; do
    [[ -z $line ]] && continue
    if [[ $line == '@files' ]]; then
      want_files=1
      continue
    fi
    vals+=("\${line%%$'\\t'*}")
    if [[ $line == *$'\\t'* ]]; then
      disp+=("\${line%%$'\\t'*} -- \${line#*$'\\t'}")
    else
      disp+=("$line")
    fi
  done
  (( \${#vals} )) && compadd -l -d disp -a vals
  (( want_files )) && _files
  return 0
}
if [[ "$funcstack[1]" == "_mctl" ]]; then
  _mctl "$@"
else
  compdef _mctl mctl
fi
`;

const BASH = `# bash completion for mctl. Print it with: mctl completion bash
_mctl_complete() {
  local line="\${COMP_LINE:0:COMP_POINT}" out entry value cur
  local -a words
  read -r -a words <<< "$line"
  if [[ "$line" == *[[:space:]] ]]; then
    words+=("")
  fi
  cur="\${words[\${#words[@]}-1]}"
  out="$(command mctl completion candidates -- "\${words[@]:1}" 2>/dev/null)"
  COMPREPLY=()
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    if [[ "$entry" == "@files" ]]; then
      while IFS= read -r value; do
        printf -v value '%q' "$value"
        COMPREPLY+=("$value")
      done < <(compgen -f -- "$cur")
      continue
    fi
    value="\${entry%%$'\\t'*}"
    # Bash completes the part after an '=' as its own word, so a --flag=value candidate keeps only the value.
    if [[ "$cur" == *=* ]]; then
      value="\${value#*=}"
    fi
    printf -v value '%q' "$value"
    COMPREPLY+=("$value")
  done <<< "$out"
}
complete -F _mctl_complete mctl
`;

const FISH = `# fish completion for mctl. Print it with: mctl completion fish
function __mctl_candidates
    set -l tokens (commandline -opc)
    set -e tokens[1]
    set -l current (commandline -ct)
    for line in (command mctl completion candidates -- $tokens "$current" 2>/dev/null)
        if test "$line" = "@files"
            __fish_complete_path "$current"
        else
            echo $line
        end
    end
end
complete -c mctl -f -a '(__mctl_candidates)'
`;

const SCRIPTS: Readonly<Record<CompletionShell, string>> = { zsh: ZSH, bash: BASH, fish: FISH };

export const completionScript = (shell: CompletionShell): string => SCRIPTS[shell];
