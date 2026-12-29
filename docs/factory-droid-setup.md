# Factory Droid setup guide

Use the daemon host and the account that runs Mission Control, including when the dashboard is
open on another machine.

**Droid CLI.** [Install Droid](https://docs.factory.com/droid-cli/quickstart) on the daemon host.
Setup checks `~/.local/bin/droid`, then searches the daemon's PATH. Set `MISSION_DROID_BIN` in the
daemon environment to select a different executable. Setup shows the resolved path and its source.

**Optional API key.** Find the state directory from the daemon's environment. It reads the first
defined variable among `$MISSION_HOME`, `$FLEET_HOME`, and `$HARNESS_HOME`, in that order. Use the
directory it specifies. If the selected variable is empty or all three are unset, check the daemon
user's home after the daemon has started. Use the first directory that exists in this order.

1. `~/.mission-control`
2. `~/.fleet-control`
3. `~/.ai-harness`

The default is `~/.mission-control` if none exists. When starting without an override or an
existing `~/.mission-control`, the daemon tries to move the first legacy directory to that path.
If the move fails, the daemon continues using that legacy directory.

As the daemon user, create an empty regular file named `FACTORY_API_KEY` with mode `0600` at the
root of the state directory. The default path is `~/.mission-control/FACTORY_API_KEY`. Symbolic
links are rejected.

Then save only the Factory key using a private editor or secret manager that preserves the file's
ownership and permissions. Keep the key out of Agent environment, shell profiles, settings JSON,
command arguments, the dashboard, and chat.

Press **Re-check** after changing the prerequisites. Setup resolves the executable without running
it and checks only for a readable key, without contacting Factory or validating the key. These
checks run without loading the Factory SDK. Remove the key file to clear the reading, and revoke
the key at Factory if it was exposed.
