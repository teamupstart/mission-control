#!/bin/bash
# A stand-in for `gh` for the clone service's tests. Answers the five calls the service makes and
# performs `gh repo clone` as a real `git clone` of a fixture bare repository, so what lands on
# disk is a genuine checkout. Every call is appended to $FAKE_GH_LOG (argv, then the environment
# the service chose), and behaviour is selected by environment variables:
#
#   FAKE_GH_VERSION   `gh --version` answer (default 2.101.0)
#   FAKE_GH_LOGIN     the signed-in login (default ada); FAKE_GH_SIGNED_OUT=1 fails every api call
#   FAKE_GH_ORGS      space-separated organization logins
#   FAKE_GH_BARE      the bare repository a clone copies (required to clone)
#   FAKE_GH_KNOWN     space-separated owner/name the account can read; others are "not found"
#   FAKE_GH_SIZE_KB   diskUsage in `repo view` (default 120)
#   FAKE_GH_CLONE     ok (default) | network | slow | tarpit
#                     slow: git clone as a child, then hold the whole process group for a minute
#                     tarpit: write a partial folder, then hold the group; used to prove that a
#                     cancel stops the grandchildren and removes the folder
#                     gate: finish the clone, then wait until the file $FAKE_GH_GATE exists
#                     progress: print 100 progress lines 20 ms apart before cloning
#   FAKE_GH_API_DELAY seconds `api user` waits before answering
#   FAKE_GH_API_MARK  a file `api user` creates as it starts, for a test to wait on
#   FAKE_GH_VIEW_DELAY seconds `repo view` waits before answering
#   FAKE_GH_PIDFILE   where `slow` and `tarpit` write the pid of their grandchild `sleep`
#
# `gh api graphql`, the picker's GitHub group (one line "GRAPHQL: recent" or "GRAPHQL: search q=<text>"
# per call in $FAKE_GH_LOG, so a test counts calls):
#   FAKE_GH_REPOS        space-separated repositories the account sees, newest push first, each
#                        owner/name with optional :private :internal :fork :archived markers
#   FAKE_GH_TOTAL        totalCount / repositoryCount to report (default: how many it returns)
#   FAKE_GH_RATE         "<remaining> <resetAt>" the answer reports (and `gh api rate_limit`, unless FAKE_GH_PROBE_RATE says otherwise) (default 4900 and a far future)
#   FAKE_GH_SSO_ORG      answer the good rows, then the SAML SSO refusal for this organization, and
#                        exit 1, as `gh api graphql` does when GraphQL reports errors beside data
#   FAKE_GH_GRAPHQL_ERROR answer the good rows, then this (non-SSO) GraphQL error, and exit 1
#   FAKE_GH_RATE_BY_NAME  name:remaining:delay, a search for that name reports that budget after that delay
#   FAKE_GH_SSO_NULL_FIRST with FAKE_GH_SSO_ORG: a search's first alias is null (refused), the others answer
#   FAKE_GH_GRAPHQL_ERROR_STRING answer a body whose `errors` is a bare string, and exit 1
#   FAKE_GH_GRAPHQL_HOLD  a file a graphql call waits for before answering
#   FAKE_GH_RATE_LIMITED refuse every call as GitHub's rate limit does
#   FAKE_GH_RATE_LIMIT_FAIL `gh api rate_limit` fails, as offline
#   FAKE_GH_GRAPHQL_DELAY seconds a graphql call waits before answering

log() { printf '%s\n' "$*" >> "${FAKE_GH_LOG:-/dev/null}"; }
log "ARGV: $*"
log "ENV: GH_HOST=${GH_HOST:-} GH_PROMPT_DISABLED=${GH_PROMPT_DISABLED:-} GIT_TERMINAL_PROMPT=${GIT_TERMINAL_PROMPT:-} GIT_DIR=${GIT_DIR:-}"

signed_out() {
  echo "To get started with GitHub CLI, please run:  gh auth login" >&2
  exit 4
}

case "${1:-}" in
  --version)
    echo "gh version ${FAKE_GH_VERSION:-2.101.0} (2026-12-01)"
    exit 0
    ;;
  api)
    [ -n "${FAKE_GH_SIGNED_OUT:-}" ] && signed_out
    case "${2:-}" in
      rate_limit)
        # What GitHub reports for the account, free of charge: FAKE_GH_PROBE_RATE, else FAKE_GH_RATE
        # ("<remaining> <resetAt>"), else a plentiful budget in the far future.
        log "RATE_LIMIT"
        if [ -n "${FAKE_GH_RATE_LIMIT_FAIL:-}" ]; then
          echo "error connecting to api.github.com" >&2
          exit 1
        fi
        probe="${FAKE_GH_PROBE_RATE:-${FAKE_GH_RATE:-4900 2999-01-01T00:00:00Z}}"
        remaining="${probe%% *}"
        reset_iso="${probe#* }"
        reset_epoch=$(node -e 'process.stdout.write(String(Math.floor(Date.parse(process.argv[1]) / 1000)))' "$reset_iso")
        printf '{"resources":{"core":{"limit":5000,"remaining":4999,"reset":%s},"graphql":{"limit":5000,"remaining":%s,"reset":%s}}}\n' "$reset_epoch" "$remaining" "$reset_epoch"
        exit 0
        ;;
      graphql)
        shift 2
        doc=""
        qs=()
        while [ $# -gt 0 ]; do
          case "$1" in
            -f|-F)
              case "${2:-}" in
                query=*) doc="${2#query=}" ;;
                q[0-9]*=*) qs+=("${2#q*=}") ;;
              esac
              shift 2
              ;;
            *) shift ;;
          esac
        done
        if printf '%s' "$doc" | grep -q 'search('; then
          mode=search
          line="GRAPHQL: search q=${qs[0]:-}"
          for extra in "${qs[@]:1}"; do line="$line || $extra"; done
          log "$line"
        else
          mode=recent
          log "GRAPHQL: recent"
        fi
        [ -n "${FAKE_GH_GRAPHQL_DELAY:-}" ] && sleep "$FAKE_GH_GRAPHQL_DELAY"
        if [ -n "${FAKE_GH_GRAPHQL_HOLD:-}" ]; then
          # Wait (at most thirty seconds) until the test creates this file, so it can look at the picker meanwhile.
          for _ in $(seq 1 600); do [ -e "$FAKE_GH_GRAPHQL_HOLD" ] && break; sleep 0.05; done
        fi
        if [ -n "${FAKE_GH_RATE_LIMITED:-}" ]; then
          echo "gh: API rate limit exceeded for user ID 1. If you reach out to GitHub Support for help, please include the request ID. (HTTP 403)" >&2
          exit 1
        fi
        # The rows for one search string (its first word is the name; its user:/org: qualifiers
        # name the owners it covers) or, with no string, the recent list. Sets $nodes and $count.
        build_nodes() {
          local query="$1" needle="" owners="" limit=30 word
          if [ "$mode" = search ]; then
            limit=20
            needle=$(printf '%s' "$query" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')
            for word in $query; do
              case "$word" in user:*|org:*) owners="$owners $(printf '%s' "${word#*:}" | tr '[:upper:]' '[:lower:]') " ;; esac
            done
          fi
          nodes=""
          count=0
          for entry in ${FAKE_GH_REPOS:-}; do
            slug="${entry%%:*}"
            owner="${slug%%/*}"
            name="${slug#*/}"
            lowername=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')
            case "$lowername" in *"$needle"*) ;; *) continue ;; esac
            if [ -n "$owners" ]; then
              lowerowner=$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')
              case "$owners" in *" $lowerowner "*) ;; *) continue ;; esac
            fi
            visibility=PUBLIC
            case "$entry" in *:private*) visibility=PRIVATE ;; *:internal*) visibility=INTERNAL ;; esac
            fork=false; case "$entry" in *:fork*) fork=true ;; esac
            archived=false; case "$entry" in *:archived*) archived=true ;; esac
            # GitHub leaves forks out of a repository search unless the query asks for them.
            if [ "$mode" = search ] && [ "$fork" = true ]; then
              case "$query" in *fork:true*) ;; *) continue ;; esac
            fi
            [ "$count" -ge "$limit" ] && break
            [ -n "$nodes" ] && nodes="$nodes,"
            nodes="$nodes{\"name\":\"$name\",\"owner\":{\"login\":\"$owner\"},\"visibility\":\"$visibility\",\"isFork\":$fork,\"isArchived\":$archived,\"pushedAt\":\"2026-12-1$((count % 9))T10:00:00Z\",\"diskUsage\":$((100 + count))}"
            count=$((count + 1))
          done
        }
        rate="${FAKE_GH_RATE:-4900 2999-01-01T00:00:00Z}"
        remaining="${rate%% *}"
        reset="${rate#* }"
        # A search whose name is listed answers with its own remaining budget after its own delay,
        # so calls can finish out of the order they started in. Entries: name:remaining:delaySeconds.
        if [ "$mode" = search ]; then
          first=$(printf '%s' "${qs[0]:-}" | awk '{print $1}')
          for entry in ${FAKE_GH_RATE_BY_NAME:-}; do
            if [ "${entry%%:*}" = "$first" ]; then
              rest="${entry#*:}"
              remaining="${rest%%:*}"
              sleep "${rest#*:}"
            fi
          done
        fi
        if [ "$mode" = recent ]; then
          build_nodes ""
          data="\"viewer\":{\"repositories\":{\"totalCount\":${FAKE_GH_TOTAL:-$count},\"nodes\":[$nodes]}}"
        else
          data=""
          index=0
          for query in "${qs[@]}"; do
            build_nodes "$query"
            [ -n "$data" ] && data="$data,"
            if [ -n "${FAKE_GH_SSO_NULL_FIRST:-}" ] && [ "$index" = 0 ]; then
              data="$data\"s0\":null"   # the organization this alias searched refused the token
            else
              data="$data\"s$index\":{\"repositoryCount\":${FAKE_GH_TOTAL:-$count},\"nodes\":[$nodes]}"
            fi
            index=$((index + 1))
          done
        fi
        if [ -n "${FAKE_GH_GRAPHQL_ERROR_STRING:-}" ]; then
          # gh can print a body whose `errors` is a bare string rather than a list.
          printf '{"errors":"%s"}\n' "$FAKE_GH_GRAPHQL_ERROR_STRING"
          echo "gh: $FAKE_GH_GRAPHQL_ERROR_STRING" >&2
          exit 1
        fi
        if [ -n "${FAKE_GH_GRAPHQL_ERROR:-}" ]; then
          printf '{"data":{%s,"rateLimit":{"remaining":%s,"resetAt":"%s"}},"errors":[{"type":"INTERNAL","message":"%s"}]}\n' "$data" "$remaining" "$reset" "$FAKE_GH_GRAPHQL_ERROR"
          echo "gh: $FAKE_GH_GRAPHQL_ERROR" >&2
          exit 1
        fi
        if [ -n "${FAKE_GH_SSO_ORG:-}" ]; then
          msg="Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization."
          printf '{"data":{%s,"rateLimit":{"remaining":%s,"resetAt":"%s"}},"errors":[{"type":"FORBIDDEN","message":"%s"}]}\n' "$data" "$remaining" "$reset" "$msg"
          echo "gh: $msg" >&2
          echo "Authorize in your web browser:  https://github.com/orgs/$FAKE_GH_SSO_ORG/sso?authorization_request=abc123" >&2
          exit 1
        fi
        printf '{"data":{%s,"rateLimit":{"remaining":%s,"resetAt":"%s"}}}\n' "$data" "$remaining" "$reset"
        exit 0
        ;;
      user) [ -n "${FAKE_GH_API_MARK:-}" ] && : > "$FAKE_GH_API_MARK"; [ -n "${FAKE_GH_API_DELAY:-}" ] && sleep "$FAKE_GH_API_DELAY"; echo "${FAKE_GH_LOGIN:-ada}"; exit 0 ;;
      user/orgs*)
        # GitHub answers one page: `per_page=N` (default 30) organizations, unless the call paginates.
        limit=30
        case "${2:-}" in *per_page=*) limit="${2##*per_page=}"; limit="${limit%%&*}" ;; esac
        for arg in "$@"; do [ "$arg" = "--paginate" ] && limit=1000000; done
        shown=0
        for org in ${FAKE_GH_ORGS:-}; do
          [ "$shown" -ge "$limit" ] && break
          echo "$org"
          shown=$((shown + 1))
        done
        exit 0
        ;;
    esac
    echo "fake gh: unhandled api call $2" >&2
    exit 1
    ;;
  repo)
    case "${2:-}" in
      view)
        target="${3:-}"
        case "$target" in
          sso-org/*)
            echo "GraphQL: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization. (repository)" >&2
            echo "Authorize in your web browser:  https://github.com/orgs/sso-org/sso?authorization_request=abc123" >&2
            exit 1
            ;;
        esac
        known=" ${FAKE_GH_KNOWN:-} "
        lower=$(printf '%s' "$target" | tr '[:upper:]' '[:lower:]')
        case "$known" in
          *" $target "*|*" $lower "*) ;;
          *)
            echo "GraphQL: Could not resolve to a Repository with the name '$target'. (repository)" >&2
            exit 1
            ;;
        esac
        [ -n "${FAKE_GH_VIEW_DELAY:-}" ] && sleep "$FAKE_GH_VIEW_DELAY"
        owner="${target%%/*}"
        printf '{"nameWithOwner":"%s","visibility":"PUBLIC","isFork":false,"parent":null,"isArchived":false,"diskUsage":%s,"defaultBranchRef":{"name":"main"},"viewerPermission":"WRITE","owner":{"login":"%s"}}\n' \
          "$target" "${FAKE_GH_SIZE_KB:-120}" "$owner"
        exit 0
        ;;
      clone)
        target="${3:-}"
        dest="${4:-}"
        mode="${FAKE_GH_CLONE:-ok}"
        log "CLONE: $target -> $dest (git args: ${*:5})"
        case "$mode" in
          network)
            mkdir -p "$dest"
            echo "partial" > "$dest/.partial"
            echo "fatal: unable to access 'https://github.com/$target/': Could not resolve host: github.com" >&2
            exit 128
            ;;
          tarpit)
            mkdir -p "$dest"
            echo "partial" > "$dest/.partial"
            printf 'Receiving objects:  10%% (1/10)\r' >&2
            sleep 60 &
            [ -n "${FAKE_GH_PIDFILE:-}" ] && echo "$!" > "$FAKE_GH_PIDFILE"
            wait
            exit 1
            ;;
        esac
        if [ "$mode" = "progress" ]; then
          # A line per percent, faster than any throttle, as git prints on a fast link. `sleep 0.02` is not
          # always 20 ms: on a machine under heavy load it took 230 ms, which made a hundred lines last 23 s
          # and outlast the test. So the stream is also bounded by the wall clock (SECONDS is whole seconds):
          # at 8 s it stops however few lines went out, which is still well over the throttle's 250 ms.
          started=$SECONDS
          for i in $(seq 1 100); do
            printf 'Receiving objects: %3d%% (%d/100)\r' "$i" "$i" >&2
            sleep 0.02
            [ $((SECONDS - started)) -ge 8 ] && break
          done
        fi
        printf 'Cloning into '"'"'%s'"'"'...\n' "$dest" >&2
        printf 'Receiving objects:  50%% (1/2)\r' >&2
        # Own a real git child, as `gh repo clone` does, so the process group has a grandchild.
        git clone --quiet --no-hardlinks "$FAKE_GH_BARE" "$dest" || exit 1
        # As `gh repo clone` leaves it: origin is the repository's GitHub address.
        git -C "$dest" remote set-url origin "https://github.com/$target.git"
        printf 'Receiving objects: 100%% (2/2), done.\n' >&2
        printf 'Resolving deltas: 100%% (1/1), done.\n' >&2
        if [ "$mode" = "gate" ]; then
          # Hold the finished clone until the test says go, so it can change the destination first.
          while [ ! -e "${FAKE_GH_GATE:-/nonexistent}" ]; do sleep 0.05; done
        fi
        if [ "$mode" = "slow" ]; then
          sleep 60 &
          [ -n "${FAKE_GH_PIDFILE:-}" ] && echo "$!" > "$FAKE_GH_PIDFILE"
          wait
        fi
        exit 0
        ;;
    esac
    ;;
esac
echo "fake gh: unhandled call: $*" >&2
exit 1
