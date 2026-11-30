#!/bin/sh
export E2E_LISTED_TOKEN=synthetic-profile-credential E2E_UNLISTED_TOKEN=unlisted-fixture
case "$2" in
  *"__MISSION_VAR:"*)
    if [ -f "$MC_E2E_RECORD_DIR/fail-agent-environment-probe" ]; then
      exit 17
    fi
    if [ -f "$MC_E2E_RECORD_DIR/slow-agent-environment-probe" ]; then
      if [ ! -f "$MC_E2E_RECORD_DIR/agent-environment-probe-started" ]; then
        : > "$MC_E2E_RECORD_DIR/agent-environment-probe-started"
        exec /bin/sleep 30
      fi
      : > "$MC_E2E_RECORD_DIR/agent-environment-probe-retried"
    fi
    ;;
esac
case "$2" in
  *E2E_DELAYED_NAME*)
    : > "$MC_E2E_RECORD_DIR/probe-started"
    while [ ! -f "$MC_E2E_RECORD_DIR/probe-release" ]; do sleep 0.05; done
    ;;
esac
exec /bin/sh -c "$2"
