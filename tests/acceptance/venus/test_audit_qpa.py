import gzip
from hashlib import sha256
import io
import json
from pathlib import Path
import tempfile
import unittest

from audit_qpa import audit, read_qpa


def case(name, result, text):
    return (f'#beginTestCaseResult {name}\n<Result StatusCode="{result}">{text}</Result>\n'
            '#endTestCaseResult\n').encode()


class AuditTests(unittest.TestCase):
    def test_results(self):
        raw = case("test", "NotSupported", "A &amp; B\nnot supported")
        self.assertEqual(list(read_qpa(io.BytesIO(b"#beginSession\n" + raw + b"#endSession\n"))),
                         [("test", "NotSupported", "A & B\nnot supported")])
        for malformed in [raw, b"#beginSession\n" + raw, b"#beginSession\n#beginTestCaseResult test\n#endSession\n",
                          b"#beginSession\n" + case("test", "NotSupported", "") + b"#endSession\n"]:
            with self.assertRaises(ValueError):
                list(read_qpa(io.BytesIO(malformed)))

    def test_fraction_counts_and_identity(self):
        with tempfile.TemporaryDirectory() as root:
            dirs = [Path(root) / str(i) for i in range(2)]
            for i, folder in enumerate(dirs):
                folder.mkdir()
                (folder / "vk-fraction-mandatory-tests.txt").write_text("info\n")
                (folder / "vk-default-observed.txt").write_text(f"info\ntest{i}\n")
                data = case("info", "Pass", "OK") + case(f"test{i}", "NotSupported", f"extension {i} at test.cpp:1")
                (folder / "vk-default.qpa.gz").write_bytes(gzip.compress(b"#beginSession\n" + data + b"#endSession\n"))
                (folder / "vk-default-required.txt").write_bytes(b"info\n")
                run = dict(requiredSha256=sha256(b"info\n").hexdigest(), requiredCases=1, runtimeSha256="runtime", configurationSha256="config", binarySha256="binary",
                           fraction=[i, 2], counts={"Pass": 1, "NotSupported": 1}, executed=2)
                (folder / "baseline.json").write_text(json.dumps({"status": "passed", "fullCTS": run}))
            result = audit(dirs)
            self.assertEqual(result["counts"], {"Pass": 1, "NotSupported": 2})
            self.assertEqual(len(result["reasons"]), 2)
            self.assertEqual(result["requiredPassed"], 1)
            manifest = dirs[0] / "vk-default-required.txt"
            manifest.write_bytes(b"other\n")
            with self.assertRaisesRegex(ValueError, "manifest changed"):
                audit(dirs)
            manifest.write_bytes(b"info\n")
            with self.assertRaisesRegex(ValueError, "inconsistent fraction"):
                audit(dirs[::-1])
            (dirs[1] / "vk-default-observed.txt").write_text("info\ntest0\n")
            with self.assertRaisesRegex(ValueError, "case ID mismatch"):
                audit(dirs)

    def test_support_review_requires_matching_evidence(self):
        from review_support import review
        baseline = json.dumps(dict(status="passed", p3Combined=dict(configurationSha256="config"))).encode()
        info = b"VK_EXT_example : extension revision 1"
        guest = dict(summary=dict(sha256=sha256(baseline).hexdigest()),
                     drivers=dict(venus=dict(vulkaninfo=dict(sha256=sha256(info).hexdigest()))))
        rows = {"feature/sample": {"mesa": {"venus": {"Features": False}}},
                "format/VK_FORMAT_X": {"mesa": {"venus": {"bufferFeatures": []}}}}
        inventory = dict(guest=guest, rows=rows)
        reasons = ["VK_EXT_example is not supported at vktTestCase.cpp:1395", "sample not supported",
                   "Unsupported format for vertex input: VK_FORMAT_X", "Unrecognized"]
        report = dict(configurationSha256="config", counts=dict(NotSupported=4),
                      reasons={name: dict(count=1) for name in reasons})
        result = review(report, inventory, baseline, info)
        self.assertEqual(result["counts"], {"check-advertised-extension": 1, "disabled-feature": 1,
                                            "missing-format-bit": 1, "review-context": 1})
        with self.assertRaisesRegex(ValueError, "capture differs"):
            review(report, inventory, baseline, info + b"changed")
        report["configurationSha256"] = "other"
        with self.assertRaisesRegex(ValueError, "profile differs"):
            review(report, inventory, baseline, info)
