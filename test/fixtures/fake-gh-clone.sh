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
      user) [ -n "${FAKE_GH_API_MARK:-}" ] && : > "$FAKE_GH_API_MARK"; [ -n "${FAKE_GH_API_DELAY:-}" ] && sleep "$FAKE_GH_API_DELAY"; echo "${FAKE_GH_LOGIN:-ada}"; exit 0 ;;
      user/orgs) for org in ${FAKE_GH_ORGS:-}; do echo "$org"; done; exit 0 ;;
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
