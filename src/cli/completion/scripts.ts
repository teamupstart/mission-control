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
  local out line want_files=0 raw="\${words[CURRENT]}"
  local -a lines vals disp typed
  # Remove the shell's quoting from every word, including a quote still open on the one being typed.
  typed=("\${(@Q)words[2,CURRENT]}")
  # Quote removal leaves a quote behind only when it is still open, so a closed word loses nothing more.
  if [[ \${typed[-1]} == [\\"\\']* ]]; then
    typed[-1]="\${typed[-1]#?}"
  elif [[ \${typed[-1]} == --*=[\\"\\']* ]]; then
    # A quote opening the value after --flag= is still open too.
    typed[-1]="\${typed[-1]%%=*}=\${typed[-1]#*=?}"
  fi
  out="$(command mctl completion candidates -- "\${(@)typed}" 2>/dev/null)"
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
  if (( want_files )); then
    # For --flag=path, complete the path alone and keep the --flag= in front of it.
    [[ $raw == --*=* ]] && compset -P '*='
    _files
  fi
  return 0
}
if [[ "$funcstack[1]" == "_mctl" ]]; then
  _mctl "$@"
else
  compdef _mctl mctl
fi
`;

const BASH = `# bash completion for mctl. Print it with: mctl completion bash
# Escapes $1 for the quote context $2 is the opening quote of (none, ", or '), into _mctl_quoted.
_mctl_quote() {
  local v="$1" q="$2" bt=$'\\x60' sq="'"
  case "$q" in
    '"') v="\${v//\\\\/\\\\\\\\}"; v="\${v//\\"/\\\\\\"}"; v="\${v//\\$/\\\\\\$}"; v="\${v//$bt/\\\\$bt}" ;;
    "'") v="\${v//$sq/$sq\\\\$sq$sq}" ;;
    *) printf -v v '%q' "$v" ;;
  esac
  _mctl_quoted="$v"
}
_mctl_complete() {
  local i w un pre head out entry value cur raw lead="" flag="" tp colon=0 quote="" joined=0 probe
  local -a words=()
  local sq="'"
  # Bash splits a word at '=' and ':', so put --flag=value back together.
  for ((i = 0; i <= COMP_CWORD; i++)); do
    w="\${COMP_WORDS[i]}"
    if [[ "$w" == [=:]* && "$w" != *[!=:]* ]]; then
      words[\${#words[@]}-1]+="$w"
      joined=1
    elif (( joined )); then
      words[\${#words[@]}-1]+="$w"
      joined=0
    else
      words+=("$w")
    fi
  done
  raw="\${words[\${#words[@]}-1]}"
  # The quote that matters is the one opening the value, so look past a leading --flag=.
  if [[ "$raw" == --*=* ]]; then
    raw="\${raw#*=}"
  fi
  case "$raw" in
    [\\"\\']*) quote="\${raw:0:1}" ;;
  esac
  # Remove the shell's quoting from every word, including a quote still open on the one being typed.
  for ((i = 0; i < \${#words[@]}; i++)); do
    w="\${words[i]}"
    pre=""
    if [[ "$w" == --*=* ]]; then
      pre="\${w%%=*}="
      w="\${w#*=}"
    fi
    case "$w" in
      \\'*) w="\${w#\\'}"; w="\${w%\\'}"; w="\${w//$sq\\\\$sq$sq/$sq}" ;;
      \\"*) w="\${w#\\"}"; w="\${w%\\"}"; w="\${w//\\\\\\"/\\"}" ;;
      *)
        # Undo every backslash escape the insert step may have written, not only an escaped space.
        un=""
        while [[ -n "$w" ]]; do
          if [[ "\${w:0:1}" == "\\\\" && -n "\${w:1}" ]]; then
            un+="\${w:1:1}"
            w="\${w:2}"
          else
            un+="\${w:0:1}"
            w="\${w:1}"
          fi
        done
        w="$un"
        ;;
    esac
    words[i]="$pre$w"
  done
  cur="\${words[\${#words[@]}-1]}"
  # Readline replaces only the part after the '=', so a --flag=value candidate keeps just its value.
  if [[ "$cur" == --*=* ]]; then
    flag="\${cur%%=*}="
    lead="$flag"
  fi
  # Readline also starts the replaced text after the last ':', which is a word break too.
  # It only does so when ':' is in COMP_WORDBREAKS and the colon is not inside a quote.
  colon=0
  if [[ "$cur" == *:* && "$COMP_WORDBREAKS" == *:* && -z "$quote" ]]; then
    colon=1
    lead="\${cur%"\${cur##*:}"}"
  fi
  out="$(command mctl completion candidates -- "\${words[@]:1}" 2>/dev/null)"
  COMPREPLY=()
  while IFS= read -r entry; do
    [[ -z "$entry" ]] && continue
    if [[ "$entry" == "@files" ]]; then
      while IFS= read -r value; do
        # A directory ends in a slash, so the next Tab can go on into it.
        probe="$value"
        if [[ "$probe" == "~" || "$probe" == "~/"* ]]; then
          probe="$HOME\${probe#"~"}"
        fi
        if [[ -d "$probe" ]]; then
          value+="/"
        fi
        # A path with a ':' in it: readline keeps the text up to the last ':' as typed.
        if (( colon )); then
          tp="\${cur#"$flag"}"
          value="\${value#"\${tp%"\${tp##*:}"}"}"
        fi
        head="\${value%%/*}"
        if [[ -z "$quote" && "$value" == "~"?* && ( "$head" == "~" || "$head" =~ ^~[A-Za-z0-9._-]+$ ) ]] && { [[ "$head" == "~" ]] || id -u "\${head#"~"}" >/dev/null 2>&1; }; then
          # Leave a leading ~ or a real ~user bare so the shell still expands it, and escape the rest.
          _mctl_quote "\${value#"$head"}" ""
          value="$head$_mctl_quoted"
        else
          _mctl_quote "$value" "$quote"
          value="$_mctl_quoted"
          # A literal leading ~ must not expand, whatever this bash's printf %q does with it.
          if [[ -z "$quote" && "$value" == "~"* ]]; then
            value="\\\\$value"
          fi
        fi
        COMPREPLY+=("$value")
      done < <(compgen -f -- "\${cur#"$flag"}")
      continue
    fi
    value="\${entry%%$'\\t'*}"
    value="\${value#"$lead"}"
    _mctl_quote "$value" "$quote"
    value="$_mctl_quoted"
    COMPREPLY+=("$value")
  done <<< "$out"
  # The command is registered with -o nospace so a directory can keep the argument open (bash 3.2 has no
  # compopt). A lone match that finishes the word gets its trailing space here instead.
  if (( \${#COMPREPLY[@]} == 1 )) && [[ -z "$quote" && "\${COMPREPLY[0]}" != */ ]]; then
    COMPREPLY[0]+=" "
  fi
}
complete -o nospace -F _mctl_complete mctl
`;

const FISH = `# fish completion for mctl. Print it with: mctl completion fish
function __mctl_candidates
    set -l tokens (commandline -opc)
    set -e tokens[1]
    set -l current (commandline -ct)
    # Remove the shell's quoting from the word being typed, including a quote still open.
    # A closed quote (the same one ends the word) loses both, an open one only the first.
    set -l flag (string match -r '^--[^=]+=' -- $current)
    set -l rest (string replace -r '^--[^=]+=' '' -- $current)
    if string match -qr '^["\\']' -- "$rest"
        set -l q (string sub -l 1 -- "$rest")
        set rest (string sub -s 2 -- "$rest")
        if test (string length -- "$rest") -gt 0; and test (string sub -s -1 -- "$rest") = "$q"
            set rest (string sub -l (math (string length -- "$rest") - 1) -- "$rest")
        end
        set current "$flag$rest"
    else
        set current (string unescape -- $current)
    end
    # For --flag=path, complete the path alone and keep the --flag= in front of each match.
    set -l lead (string match -r '^--[^=]+=' -- $current)
    set -l typed (string sub -s (math (string length -- "$lead") + 1) -- $current)
    for line in (command mctl completion candidates -- $tokens "$current" 2>/dev/null)
        if test "$line" = "@files"
            # Escape the prefix for the helper, which reparses it, but leave a leading ~/ bare so it still expands.
            set -l escaped (string escape -- "$typed")
            if string match -q -- '~/*' "$typed"
                set escaped "~"(string escape -- (string sub -s 2 -- "$typed"))
            end
            for path in (__fish_complete_path $escaped)
                echo "$lead$path"
            end
        else
            echo $line
        end
    end
end
complete -c mctl -f -a '(__mctl_candidates)'
`;

const SCRIPTS: Readonly<Record<CompletionShell, string>> = { zsh: ZSH, bash: BASH, fish: FISH };

export const completionScript = (shell: CompletionShell): string => SCRIPTS[shell];
