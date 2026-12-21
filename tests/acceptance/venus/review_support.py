"""Join NotSupported reasons to a matching guest inventory for manual review."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from pathlib import Path
import re


def classify(reason, rows, extensions):
    # Keep unrecognized prose and usage combinations for explicit review.
    text = re.sub(r" at [\w.]+:\d+$", "", reason)
    ext = re.fullmatch(r"(VK_[A-Z0-9]+_\w+) (?:is )?not supported", text)
    if ext:
        name = ext[1]
        return ("check-advertised-extension" if name in extensions else "unlisted-extension", name)
    feature = re.fullmatch(r"Requested core feature is not supported: (\w+)", text)
    if not feature:
        feature = re.fullmatch(r"(?:VkPhysicalDevice\w+::)?(\w+) (?:is )?not supported", text)
    if feature:
        key = "feature/" + feature[1]
        values = (rows.get(key, {}).get("mesa") or {}).get("venus")
        if values:
            return ("check-enabled-feature" if any(values.values()) else "disabled-feature", key)
    for pattern, field, flag in [
        (r"Unsupported format for sampling: (VK_FORMAT_\w+)", "optimalTilingFeatures", "SAMPLED_IMAGE"),
        (r"Unsupported format for vertex input: (VK_FORMAT_\w+)", "bufferFeatures", "VERTEX_BUFFER"),
        (r"Unsupported depth/stencil format: (VK_FORMAT_\w+)", "optimalTilingFeatures", "DEPTH_STENCIL_ATTACHMENT"),
        (r"(VK_FORMAT_\w+) does not support blending", "optimalTilingFeatures", "COLOR_ATTACHMENT_BLEND"),
    ]:
        match = re.fullmatch(pattern, text)
        if match:
            key = "format/" + match[1]
            value = (rows.get(key, {}).get("mesa") or {}).get("venus")
            if value and isinstance(value.get(field), list):
                flags = {token.removeprefix("VK_").replace("FORMAT_FEATURE_2_", "FORMAT_FEATURE_")
                         for token in value[field]}
                bit = "FORMAT_FEATURE_" + flag + "_BIT"
                return ("check-format-usage" if bit in flags else "missing-format-bit", f"{key}/{field}/VK_{bit}")
    return ("review-context", None)


def review(report, inventory, baseline, info):
    guest = inventory["guest"]
    for artifact, data in [(guest["summary"], baseline), (guest["drivers"]["venus"]["vulkaninfo"], info)]:
        if sha256(data).hexdigest() != artifact["sha256"]:
            raise ValueError("guest capture differs from inventory")
    run = json.loads(baseline)
    if run["status"] != "passed" or run["p3Combined"]["configurationSha256"] != report["configurationSha256"]:
        raise ValueError("guest profile differs from QPA")
    extensions = set(re.findall(r"\b(VK_\w+)\s*:\s*extension revision", info.decode()))
    counts, reasons = Counter(), {}
    for reason, row in report["reasons"].items():
        group, item = classify(reason, inventory["rows"], extensions)
        counts[group] += row["count"]
        reasons[reason] = dict(row, group=group, item=item)
    if sum(counts.values()) != report["counts"].get("NotSupported", 0):
        raise ValueError("incomplete NotSupported accounting")
    return {"counts": dict(counts), "reasons": reasons, "configurationSha256": report["configurationSha256"],
            "guest": guest["summary"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("guest", type=Path)
    args = parser.parse_args()
    result = review(json.loads((args.directory / "qpa-audit.json").read_text()),
                    json.loads((args.guest / "inventory.json").read_text()),
                    (args.guest / "baseline.json").read_bytes(), (args.guest / "venus-vulkaninfo.txt").read_bytes())
    (args.directory / "support-review.json").write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    print(result["counts"])
