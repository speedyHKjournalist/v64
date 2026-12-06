import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from guest_inventory import attach_baseline, members, sections, walk


class GuestInventoryTest(unittest.TestCase):
    def test_reads_unordered_and_sparse_array_indices(self):
        text = """VkPhysicalDeviceLimits:
  maxComputeWorkGroupCount[2] = 300
  maxComputeWorkGroupCount[0] = 100
  maxComputeWorkGroupCount[1] = 200
  maxComputeWorkGroupSize[10] = 10
  maxComputeWorkGroupSize[2] = 2
"""
        limits = members(next(walk(sections(text))))
        self.assertEqual(limits["maxComputeWorkGroupCount"], ([100, 200, 300], 2))
        self.assertEqual(limits["maxComputeWorkGroupSize"], ({2: 2, 10: 10}, 5))

    def test_ignores_artifacts_from_previous_runs(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            baseline = {"api": "1.1", "injection": "", "files": {}, "drivers": {},
                        "status": "failed", "hostExitCode": 1}
            manifest = path / "baseline.json"
            manifest.write_text(json.dumps(baseline))
            (path / "renderer.json").write_text("{}")
            report = attach_baseline(path, {}, {})
            self.assertEqual(report["hostExitCode"], 1)
            self.assertNotIn("renderer", report)
            manifest.write_text(json.dumps({**baseline, "status": "running"}))
            with self.assertRaisesRegex(ValueError, "still active"):
                attach_baseline(path, {}, {})
