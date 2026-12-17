"""Offline receipt-contract tests. Run with python3 test/factory-credential-receipts.test.py."""

from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest


probe = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/repro-factory-credential-exposure.py"))
classify = probe["classify_mcp_startup"]
expected = probe["expected_receipts"]
read_receipts = probe["read_receipts"]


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

    def test_pending_and_contradictory_mcp_statuses_do_not_pass(self):
        with self.assertRaisesRegex(RuntimeError, "still pending"):
            classify({"servers": [{"name": "home-mcp", "status": "connecting"}]})
        with self.assertRaisesRegex(RuntimeError, "conflicting"):
            classify({"servers": [{"name": "home-mcp", "status": "connected", "blockedByPolicy": True}]})
        self.receipt("home-mcp", mcp=True)
        with self.assertRaisesRegex(RuntimeError, "without a consistent"):
            read_receipts({"home-mcp": probe["POLICY_BLOCKED"]}, self.checkout)


if __name__ == "__main__":
    unittest.main()
