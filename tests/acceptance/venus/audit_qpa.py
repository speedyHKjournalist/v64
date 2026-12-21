"""Audit completed Venus CTS fractions independently of the live serial parser."""

import argparse
from collections import Counter
import gzip
from hashlib import sha256
import json
from pathlib import Path
import xml.etree.ElementTree as ET


def read_qpa(stream):
    """Stream case results, rejecting truncated sessions and incomplete cases."""
    name = result = None
    started = ended = False
    for raw in stream:
        line = raw.strip()
        if line == b"#beginSession":
            if started:
                raise ValueError("duplicate QPA session")
            started = True
        elif line.startswith(b"#beginTestCaseResult "):
            if not started or ended or name is not None:
                raise ValueError("unexpected case boundary")
            name = line.split()[1].decode("ascii")
            result = None
        elif line.startswith(b"<Result "):
            if name is None or result is not None:
                raise ValueError("unexpected or duplicate result")
            text = bytearray(line)
            while not text.endswith((b"</Result>", b"/>")):
                extra = next(stream, b"")
                if not extra or extra.startswith(b"#"):
                    raise ValueError(f"truncated result for {name}")
                text.extend(b"\n" + extra.rstrip())
            result = ET.fromstring(text)
        elif line == b"#endTestCaseResult":
            if name is None or result is None:
                raise ValueError(f"missing result for {name}")
            status = result.attrib["StatusCode"]
            reason = "".join(result.itertext()).strip() if status == "NotSupported" else ""
            if status == "NotSupported" and not reason:
                raise ValueError(f"missing NotSupported reason for {name}")
            yield name, status, reason
            name = result = None
        elif line == b"#endSession":
            if not started or ended or name is not None:
                raise ValueError("unexpected QPA session boundary")
            ended = True
    if not ended:
        raise ValueError("missing QPA endSession")


def audit(dirs):
    counts, reasons, files, repeated = Counter(), {}, [], {}
    wsi = {}
    common = None
    passed = set()
    for index, folder in enumerate(dirs):
        baseline = json.loads((folder / "baseline.json").read_text())
        if baseline["status"] != "passed":
            raise ValueError(f"unsuccessful baseline in {folder}")
        run = baseline["fullCTS"]
        identity = [run[k] for k in ("runtimeSha256", "configurationSha256", "binarySha256")]
        manifest = (folder / "vk-default-required.txt").read_bytes()
        if sha256(manifest).hexdigest() != run["requiredSha256"]:
            raise ValueError(f"candidate manifest changed in {folder}")
        identity.append(run["requiredSha256"])
        required = set(manifest.decode("ascii").splitlines())
        if len(required) != run["requiredCases"]:
            raise ValueError(f"candidate manifest size differs in {folder}")
        mandatory = (folder / "vk-fraction-mandatory-tests.txt").read_text().splitlines()
        if common is None:
            common = identity, mandatory
        if common != (identity, mandatory) or run["fraction"] != [index, len(dirs)]:
            raise ValueError(f"inconsistent fraction or build in {folder}")
        local, info = Counter(), {}
        qpa = folder / "vk-default.qpa.gz"
        with gzip.open(qpa) as stream, (folder / "vk-default-observed.txt").open("rb") as observed:
            for name, status, reason in read_qpa(stream):
                if observed.readline().strip() != name.encode():
                    raise ValueError(f"case ID mismatch at {name} in {folder}")
                if status not in ("NotSupported", "Pass"):
                    raise ValueError(f"unexpected status {status} for {name}")
                local[status] += 1
                if name in required:
                    if status != "Pass":
                        raise ValueError(f"required case {name} returned {status}")
                    passed.add(name)
                if name in mandatory:
                    if name in info:
                        raise ValueError(f"duplicate mandatory case {name}")
                    info[name] = status, reason
                    if index:
                        continue
                counts[status] += 1
                if name.startswith("dEQP-VK.wsi."):
                    wsi.setdefault(name.split(".")[2], Counter())[status] += 1
                if reason:
                    row = reasons.setdefault(reason, {"count": 0, "firstCase": name})
                    row["count"] += 1
            if observed.readline() or local != run["counts"] or sum(local.values()) != run["executed"]:
                raise ValueError(f"QPA totals differ from live capture in {folder}")
        if set(info) != set(mandatory) or index and info != repeated:
            raise ValueError(f"inconsistent repeated information cases in {folder}")
        repeated = info
        files.append({"fraction": index, "sha256": sha256(qpa.read_bytes()).hexdigest()})
    if not dirs or passed != required:
        raise ValueError("required cases absent from QPA")
    return {"wsi": wsi, "counts": dict(counts), "fractions": files, "reasons": reasons,
            "configurationSha256": run["configurationSha256"], "runtimeSha256": run["runtimeSha256"],
            "binarySha256": run["binarySha256"], "requiredSha256": run["requiredSha256"],
            "requiredPassed": len(passed)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    out = parser.parse_args().directory
    full = json.loads((out / "full.json").read_text())
    if full["status"] != "passed" or not full["allCaseIdsVerified"]:
        raise ValueError("requires a completed and verified parallel run")
    result = audit([out / f"fraction-{i}" for i in range(full["fractions"])])
    for field in ("runtimeSha256", "configurationSha256", "requiredSha256", "requiredPassed"):
        if full[field] != result[field]:
            raise ValueError(f"{field} differs from full.json")
    if result["counts"] != full["counts"] or sum(result["counts"].values()) != full["executed"]:
        raise ValueError("merged QPA totals differ from full.json")
    (out / "qpa-audit.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    print(result["counts"], len(result["reasons"]), "distinct NotSupported reasons")


if __name__ == "__main__":
    main()
