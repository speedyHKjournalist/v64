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

    def test_promoted_properties_keep_original_query_lines(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            baseline = {"api": "1.4", "injection": "", "status": "passed",
                        "drivers": {"venus": {"vulkaninfoStatus": 0, "identity": {}}}}
            (path / "baseline.json").write_text(json.dumps(baseline))
            (path / "venus-vulkaninfo.txt").write_text("""VkPhysicalDeviceVulkan11Properties:
  subgroupSize = 1
  subgroupQuadOperationsInAllStages = false
VkPhysicalDeviceVulkan14Properties:
  maxPushDescriptors = 32
VkPhysicalDevicePushDescriptorProperties:
  maxPushDescriptors = 64
""")
            fields = ["SubgroupProperties.subgroupSize", "SubgroupProperties.quadOperationsInAllStages",
                      "PushDescriptorProperties.maxPushDescriptors", "OtherProperties.maxPushDescriptors"]
            rows = {"property/VkPhysicalDevice" + field: dict(cases=[], mesa=None, evidence=None) for field in fields}
            attach_baseline(path, rows, {})
            size, quad, push, missing = rows.values()
            self.assertEqual(size["mesa"]["venus"], 1)
            self.assertEqual(quad["mesa"]["venus"], False)
            self.assertEqual(quad["evidence"]["venus"]["queryLines"], 3)
            self.assertEqual(push["mesa"]["venus"], 64)
            self.assertIsNone(missing["mesa"])

    def test_indirect_copy_column_requires_extension(self):
        from inventory import format_tables
        source = """[[formats-mandatory-features-8bit]]
.Example
|====
1+>| ename:VK_FORMAT_FEATURE_2_COPY_IMAGE_INDIRECT_DST_BIT_KHR
| ename:VK_FORMAT_R8_UNORM | {sym1}
|====
"""
        row, = format_tables(source)
        self.assertEqual(row[-1], ["VK_KHR_copy_memory_indirect"])

    def test_format_alternatives_require_complete_groups(self):
        from guest_inventory import attach_format_choices
        compression = "format/compression-family"
        depth = "format/depth-alternatives"
        rows = {key: dict(mesa=None, evidence=None) for key in (compression, depth)}
        for family in ("bcn", "etc", "astc"):
            for bit in range(2):
                rows[f"format/{family}/{bit}"] = dict(mesa={"venus": bit == 0},
                    requirements=[{"table": "formats-mandatory-features-" + family}])
        for name in ("X8_D24_UNORM_PACK32", "D32_SFLOAT", "D24_UNORM_S8_UINT", "D32_SFLOAT_S8_UINT"):
            key = f"format/VK_FORMAT_{name}/optimalTilingFeatures/VK_FORMAT_FEATURE_DEPTH_STENCIL_ATTACHMENT_BIT"
            rows[key] = dict(mesa={"venus": name == "D32_SFLOAT"})
        attach_format_choices(rows, "venus")
        self.assertFalse(rows[compression]["mesa"]["venus"])
        self.assertFalse(rows[depth]["mesa"]["venus"])
        rows["format/bcn/1"]["mesa"]["venus"] = True
        rows[key]["mesa"]["venus"] = True
        attach_format_choices(rows, "venus")
        self.assertTrue(rows[compression]["mesa"]["venus"])
        self.assertTrue(rows[depth]["mesa"]["venus"])
        attach_format_choices(rows, "unknown")
        self.assertNotIn("unknown", rows[depth]["mesa"])
