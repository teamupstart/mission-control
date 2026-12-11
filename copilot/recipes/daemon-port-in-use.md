# The daemon won't start because port 7317 is in use. What now?

1. Run `make status` to find the process id listening on port 7317. It does not say which checkout started that daemon.
2. Run `lsof -a -p <pid> -d cwd` to see that daemon's checkout.
3. To replace only that daemon, stop it with `kill <pid>`, then start again. `make down` and `make up` stop the daemons of every checkout.
4. If the daemon still does not bind, run `make logs` to read the startup error.

Do not start a second daemon on another port.

Source: docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use
