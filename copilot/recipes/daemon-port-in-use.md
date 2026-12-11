# The daemon won't start because port 7317 is in use. What now?

1. Run `make status` to see whether this checkout's daemon already owns the port.
2. If it does and you want to replace it, run `make down`, then start again.
3. Run `make logs` to read the startup error.

Do not start a second daemon on another port.

Source: docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use
