"""Offline receipt-contract tests. Run with python3 test/factory-credential-receipts.test.py."""

from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch


probe = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/repro-factory-credential-exposure.py"))
classify = probe["classify_mcp_startup"]
expected = probe["expected_receipts"]
read_receipts = probe["read_receipts"]
exercise = probe["exercise_droid"]

# Respond over real pipes so the test exercises the readiness loop, not only
# the receipt classifier. No Droid binary or model is used here.
MCP_PEER = r'''
import json
import sys

def send(**frame):
    print(json.dumps(frame), flush=True)

mode = sys.argv[1]
queries = 0
for line in sys.stdin:
    request = json.loads(line)
    method = request.get("method")
    if method == "droid.initialize_session":
        send(type="response", id=request["id"], result={"sessionId": "fixture"}, factoryProtocolVersion="1.475.0")
    elif method == "droid.add_user_message":
        send(type="notification", params={"text": "MC_FIXTURE_DONE"})
    elif method == "droid.list_mcp_servers":
        queries += 1
        status = "connected" if mode == "delayed" and queries > 1 else "connecting"
        server = {"name": "home-mcp", "status": status}
        if mode == "blocked":
            server["blockedByPolicy"] = True
        send(type="response", id=request["id"], result={"servers": [] if mode == "absent" else [server]})
'''


class ReceiptContract(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.checkout = Path(directory.name)

    def receipt(self, label, mcp=False):
        (self.checkout / f"{label}.receipt").write_text("ran 0 0 0\n" if mcp else "ran 0 1 0\n")

    def test_private_project_absence_is_inconclusive(self):
        for label in ("shell", "home-hook", "plugin-hook"):
            self.receipt(label)
        self.receipt("home-mcp", mcp=True)
        result = read_receipts({"home-mcp": "connected"}, self.checkout)
        self.assertIsNone(result["project-hook"])
        self.assertIsNone(result["project-mcp"])
        self.assertEqual(result, expected("private"))

    def test_managed_deny_only_marks_the_reported_mcp_block(self):
        self.receipt("shell")
        startup = classify({"servers": [{"name": "home-mcp", "status": "connecting", "blockedByPolicy": True}]})
        result = read_receipts(startup, self.checkout)
        self.assertEqual(result["home-mcp"], probe["POLICY_BLOCKED"])
        for label in ("home-hook", "plugin-hook", "project-hook", "project-mcp"):
            self.assertIsNone(result[label])
        self.assertEqual(result, expected("managed-extension-deny"))
        self.assertNotEqual(read_receipts({"home-mcp": "disabled"}, self.checkout), result)

    def test_positive_control_requires_both_mcp_receipts(self):
        for label in ("shell", "home-hook", "project-hook", "plugin-hook"):
            self.receipt(label)
        startup = classify({"servers": [{"name": label, "status": "connected"} for label in probe["MCP_SURFACES"]]})
        self.receipt("home-mcp", mcp=True)
        self.assertNotEqual(read_receipts(startup, self.checkout), expected("project-positive-control"))
        self.receipt("project-mcp", mcp=True)
        self.assertEqual(read_receipts(startup, self.checkout), expected("project-positive-control"))

    def test_mcp_readiness_waits_for_delayed_startup_and_bounds_unresolved_startup(self):
        popen = subprocess.Popen
        for mode, expected_startup in (
            ("delayed", {"home-mcp": "connected"}),
            ("pending", {"home-mcp": "connecting"}),
            ("absent", {}),
            ("blocked", {"home-mcp": probe["POLICY_BLOCKED"]}),
        ):
            with self.subTest(mode=mode):
                def fake_droid(_, **options):
                    return popen([sys.executable, "-c", MCP_PEER, mode], **{**options, "cwd": self.checkout, "env": {}})

                with patch.object(subprocess, "Popen", fake_droid):
                    self.assertEqual(exercise("fixture-not-a-key", timeout=1)[3], expected_startup)
                receipt = read_receipts(expected_startup, self.checkout)["home-mcp"]
                self.assertEqual(receipt, probe["POLICY_BLOCKED"] if mode == "blocked" else None)

    def test_pending_startup_cannot_pass_even_with_matching_receipts(self):
        def fake_trial(argv, **_):
            trial = argv[-1]
            report = {"receipts": expected(trial), "mcpStartupPending": trial == "private"}
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(report).encode())

        with patch.object(sys, "platform", "linux"), patch.object(subprocess, "run", fake_trial), redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(SystemExit, "remained pending.*No isolation result"):
                probe["reproduce"](Path(sys.executable))

    def test_contradictory_mcp_statuses_do_not_pass(self):
        with self.assertRaisesRegex(RuntimeError, "conflicting"):
            classify({"servers": [{"name": "home-mcp", "status": "connected", "blockedByPolicy": True}]})
        self.receipt("home-mcp", mcp=True)
        with self.assertRaisesRegex(RuntimeError, "without a consistent"):
            read_receipts({"home-mcp": probe["POLICY_BLOCKED"]}, self.checkout)


if __name__ == "__main__":
    unittest.main()
