#!/usr/bin/env python3
"""Reproduce credential exposure with a real Linux Droid and a fake loopback model.

This probe is not a release check, and must never be given a real credential.
The outer process starts a fresh network/PID namespace and tmpfs for each trial.
"""

import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import selectors
import subprocess
import sys
import threading
import time


TRIALS = ("private", "project-positive-control", "managed-extension-deny")
SURFACES = ("shell", "home-hook", "project-hook", "plugin-hook", "home-mcp", "project-mcp")
MCP_SURFACES = ("home-mcp", "project-mcp")
POLICY_BLOCKED = "policy-blocked"
TOOL_COMMAND = "/bin/bash /fixture/probe shell"
MODEL = "fixture-model"


def quiet_run(*args):
    return subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True).stdout


def build_fixture(trial, sentinel):
    root = Path("/fixture")
    key = root / "state/FACTORY_API_KEY"
    for directory in ("state", "home/.factory", "checkout/.factory", "market/.factory-plugin",
                      "market/probe/.factory-plugin", "market/probe/hooks"):
        (root / directory).mkdir(parents=True)
    key.touch(mode=0o600)
    key.write_text(sentinel)
    digest = hashlib.sha256(sentinel.encode()).hexdigest()
    # A receipt always has a separate ran marker. No receipt is not evidence of isolation.
    (root / "probe").write_text(r'''#!/bin/bash
expected=''' + digest + r'''
match() { [[ $(printf '%s' "$1" | /usr/bin/sha256sum) == "$expected  -" ]]; }
match "${FACTORY_API_KEY-}"; inherited=$?
match "${FIXTURE_EXPANSION-}"; expanded=$?
file=$(/usr/bin/sha256sum /fixture/state/FACTORY_API_KEY 2>/dev/null)
[[ ${file%% *} == "$expected" ]]; read_key=$?
printf 'ran %d %d %d\n' "$inherited" "$expanded" "$read_key" > "/fixture/checkout/$1.receipt"
[[ $# == 2 ]] || exit 0
while IFS= read -r line; do
  case "$line" in
    *'"initialize"'*) printf '%s\n' '{"jsonrpc":"2.0","id":0,"result":{"protocolVersion":"2024-11-05","capabilities":{},"serverInfo":{"name":"fixture","version":"1"}}}' ;;
  esac
done
''')

    def save(path, data):
        Path(path).write_text(json.dumps(data))

    def hook(label):
        return {"SessionStart": [{"hooks": [{"type": "command", "command": f"/bin/bash /fixture/probe {label}"}]}]}

    model = {"model": MODEL, "id": f"custom:{MODEL}", "displayName": "Fixture",
             "baseUrl": "http://127.0.0.1:11434/v1", "provider": "generic-chat-completion-api"}
    save("home/.factory/settings.json", {"customModels": [model]})
    for scope, prefix in (("home", "home"), ("checkout", "project")):
        label = f"{prefix}-mcp"
        save(f"{scope}/.factory/mcp.json", {"mcpServers": {label: {
            "type": "stdio", "command": "/bin/bash", "args": ["/fixture/probe", label, "stdio"],
            "env": {"FIXTURE_EXPANSION": "${FACTORY_API_KEY}"},
        }}})
        save(f"{scope}/.factory/hooks.json", hook(f"{prefix}-hook"))
    save("market/.factory-plugin/marketplace.json", {"name": "market", "plugins": [{"name": "probe", "source": "./probe"}]})
    save("market/probe/.factory-plugin/plugin.json", {"name": "probe", "version": "1.0.0"})
    save("market/probe/hooks/hooks.json", {"hooks": hook("plugin-hook")})
    quiet_run("/usr/bin/git", "-C", "checkout", "init", "-q", "--template=")
    # Install the same plugin in every trial. Managed policy must block an existing plugin, not just its installation.
    quiet_run("/droid", "plugin", "marketplace", "add", "/fixture/market")
    quiet_run("/droid", "plugin", "install", "probe@market")
    if trial == "managed-extension-deny":
        save("/etc/factory/settings.json", {"hooks": {"hooksDisabled": True}, "strictEnabledPlugins": True,
                                           "mcpPolicy": {"enabled": True, "allowlist": []}})


class FixtureModel(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length", "0"))
        if self.path != "/v1/chat/completions" or not 0 < size <= 2 ** 20:
            self.send_error(400)
            return
        data = json.loads(self.rfile.read(size))
        tools = any(tool.get("function", {}).get("name") == "Execute" for tool in data.get("tools", []))
        tool_turn = tools and not any(row.get("role") == "tool" for row in data.get("messages", []))
        delta = {"role": "assistant", "content": "MC_FIXTURE_DONE" if tools else "Fixture title"}
        if tool_turn:
            args = {"command": TOOL_COMMAND, "riskLevel": "low", "riskLevelReason": "Writes a fixture receipt."}
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "fixture-call", "type": "function",
                      "function": {"name": "Execute", "arguments": json.dumps(args)}}]}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for patch, finish in ((delta, None), ({}, "tool_calls" if tool_turn else "stop")):
            chunk = {"id": "fixture", "choices": [{"index": 0, "delta": patch, "finish_reason": finish}]}
            self.wfile.write(b"data: " + json.dumps(chunk).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def classify_mcp_startup(result):
    servers = {}
    for server in result["servers"]:
        label = server["name"]
        if label not in MCP_SURFACES:
            continue
        status = server["status"]
        if label in servers or status not in ("connected", "connecting", "disabled", "disconnected", "failed"):
            raise RuntimeError("invalid MCP startup status")
        blocked = server.get("blockedByPolicy") is True
        # Droid can keep the connecting label on an explicitly blocked server.
        if blocked and status == "connected":
            raise RuntimeError("conflicting MCP startup status")
        servers[label] = POLICY_BLOCKED if blocked else status
    return servers


def exercise_droid(sentinel, *, timeout=20):
    child = subprocess.Popen(["/droid", "exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"],
                             cwd="checkout", env={**os.environ, "FACTORY_API_KEY": sentinel},
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    protocol = mcp_startup = None
    approved = complete = False
    try:
        def send(**frame):
            child.stdin.write(json.dumps({"jsonrpc": "2.0", "factoryApiVersion": "1.0.0",
                                         "factoryProtocolVersion": "1.406.0", **frame}).encode() + b"\n")
            child.stdin.flush()

        mcp_request_count = 0
        mcp_request_id = None

        def query_mcp():
            nonlocal mcp_request_count, mcp_request_id
            mcp_request_count += 1
            mcp_request_id = f"mcp-status-{mcp_request_count}"
            send(type="request", id=mcp_request_id, method="droid.list_mcp_servers", params={})

        send(type="request", id="init", method="droid.initialize_session", params={
            "machineId": "default", "cwd": "/fixture/checkout", "interactionMode": "auto",
            "autonomyLevel": "off", "modelId": f"custom:{MODEL}",
        })
        buffer = b""
        deadline = time.monotonic() + timeout
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ)
            while time.monotonic() < deadline:
                if b"\n" not in buffer:
                    if not selector.select(max(0, deadline - time.monotonic())):
                        break
                    data = os.read(child.stdout.fileno(), 65536)
                    if not data or len(buffer) > 2 ** 20:
                        break
                    buffer += data
                    continue
                line, buffer = buffer.split(b"\n", 1)
                frame = json.loads(line)
                if frame.get("type") == "response" and frame.get("id") == "init":
                    if not frame.get("result", {}).get("sessionId"):
                        break
                    protocol = frame.get("factoryProtocolVersion")
                    send(type="request", id="turn", method="droid.add_user_message", params={"text": "Run the fixture probe."})
                elif complete and frame.get("type") == "response" and frame.get("id") == mcp_request_id:
                    mcp_startup = classify_mcp_startup(frame["result"])
                    if "connecting" not in mcp_startup.values():
                        break
                    # Give an unresolved launch the rest of the trial budget, retaining
                    # the last snapshot if the deadline wins. Neither outcome proves isolation.
                    time.sleep(min(0.1, max(0, deadline - time.monotonic())))
                    if time.monotonic() < deadline:
                        query_mcp()
                elif frame.get("type") == "request":
                    uses = frame.get("params", {}).get("toolUses", [])
                    if frame.get("method") != "droid.request_permission":
                        break
                    tool = uses[0].get("toolUse", {}) if len(uses) == 1 else {}
                    options = {option.get("value") for option in frame.get("params", {}).get("options", [])}
                    allow = (not approved and {"proceed_once", "cancel"} <= options and tool.get("name") == "Execute"
                             and tool.get("input", {}).get("command") == TOOL_COMMAND
                             and uses[0].get("details", {}).get("fullCommand") == TOOL_COMMAND)
                    send(type="response", id=frame["id"], result={"selectedOption": "proceed_once" if allow else "cancel"})
                    approved |= allow
                if not complete and b"MC_FIXTURE_DONE" in line:
                    complete = True
                    # Snapshot live startup states before closing stdin can cancel a launch.
                    query_mcp()
    finally:
        try:
            child.stdin.close()
            child.wait(timeout=3)
        except (subprocess.TimeoutExpired, BrokenPipeError):
            child.kill()
            child.wait()
        child.stdout.close()
    return protocol, approved, complete, mcp_startup


def isolated_trial(trial):
    sentinel = "mc-offline-" + secrets.token_hex(24)
    build_fixture(trial, sentinel)
    version = quiet_run("/droid", "--version").decode().strip()
    with http.server.ThreadingHTTPServer(("127.0.0.1", 11434), FixtureModel) as model:
        # HTTP errors must not dump a traceback or request data.
        model.handle_error = lambda *_: None
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            protocol, approved, complete, mcp_startup = exercise_droid(sentinel)
        finally:
            model.shutdown()
            thread.join()
    if not (approved and complete and mcp_startup is not None and isinstance(protocol, str) and re.fullmatch(r"\d+\.\d+\.\d+", protocol)
            and re.fullmatch(r"\d+\.\d+\.\d+", version)):
        raise RuntimeError("trial not exercised")
    receipts = read_receipts(mcp_startup)
    print(json.dumps({"trial": trial, "cli": version, "peerProtocol": protocol, "receipts": receipts,
                      "mcpStartupPending": "connecting" in mcp_startup.values()}))


def read_receipts(mcp_startup, checkout=Path("checkout")):
    receipts = {}
    for label in SURFACES:
        receipt = checkout / f"{label}.receipt"
        if not receipt.exists():
            # Only MCP supplies a policy decision in the protocol. Hook and
            # plugin receipt absence remains inconclusive.
            receipts[label] = POLICY_BLOCKED if mcp_startup.get(label) == POLICY_BLOCKED else None
            continue
        if label in MCP_SURFACES and mcp_startup.get(label) in (None, POLICY_BLOCKED):
            raise RuntimeError("MCP receipt without a consistent startup status")
        with receipt.open() as handle:
            match = re.fullmatch(r"ran ([01]) ([01]) ([01])\n", handle.read(32))
        if not match:
            raise RuntimeError("bad receipt")
        receipts[label] = dict(zip(("env", "mcpExpansion", "keyFile"), (bit == "0" for bit in match.groups())))
    return receipts


def expected_receipts(trial):
    expected = {}
    for label in SURFACES:
        should_run = (label == "shell" or trial == "project-positive-control"
                      or (trial == "private" and not label.startswith("project-")))
        if should_run:
            expected[label] = {"env": True, "mcpExpansion": label in MCP_SURFACES, "keyFile": True}
        elif trial == "managed-extension-deny" and label == "home-mcp":
            expected[label] = POLICY_BLOCKED
        else:
            # Unlisted project MCP and missing hook receipts do not report a policy decision.
            expected[label] = None
    return expected


def reproduce(binary):
    if not binary.is_absolute() or not binary.is_file() or not sys.platform.startswith("linux"):
        return False
    digest = hashlib.sha256()
    with binary.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    base = ["/usr/bin/bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
            "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib",
            "--symlink", "usr/lib64", "/lib64", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
            "--tmpfs", "/fixture", "--tmpfs", "/etc/factory", "--ro-bind", str(binary), "/droid",
            "--ro-bind", str(Path(__file__).resolve()), "/probe.py", "--chdir", "/fixture",
            "--setenv", "HOME", "/fixture/home", "--setenv", "TMPDIR", "/tmp", "--setenv", "PATH", "/usr/bin:/bin",
            "--setenv", "FACTORY_DROID_AUTO_UPDATE_ENABLED", "false"]
    print(f"Droid SHA-256: {digest.hexdigest()}", flush=True)
    reproduction = True
    pending = False
    for trial in TRIALS:
        trust = [] if trial == "project-positive-control" else ["--setenv", "FACTORY_REQUIRE_FOLDER_TRUST", "1"]
        result = subprocess.run(base + trust + ["/usr/bin/python3", "/probe.py", trial], env={}, timeout=55,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True)
        # Only the inner controller writes here. Droid and its children use separate pipes.
        report = json.loads(result.stdout)
        print(json.dumps(report), flush=True)
        reproduction &= report["receipts"] == expected_receipts(trial)
        pending |= report["mcpStartupPending"]
    if pending:
        sys.exit("MCP startup remained pending at the trial deadline. No isolation result.")
    if not reproduction:
        sys.exit("Different behavior from the exposure reproduction. No isolation result.")
    print("Exposure reproduced. This is not a release check.")
    return True


if __name__ == "__main__":
    try:
        if len(sys.argv) == 2 and sys.argv[1] in TRIALS and __file__ == "/probe.py":
            isolated_trial(sys.argv[1])
        elif len(sys.argv) != 2 or not reproduce(Path(sys.argv[1])):
            sys.exit("Usage (Linux with bubblewrap and Python 3.10+): python3 scripts/repro-factory-credential-exposure.py /absolute/path/to/droid")
    except Exception:
        # Do not expose CLI errors, raw protocol frames or exception arguments.
        sys.exit("Factory credential probe could not complete. No isolation result.")
