"""Join the Venus/lavapipe runner's verified text captures to inventory rows."""
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re


def read_value(text):
    if text in ("true", "false"):
        return text == "true"
    if re.fullmatch(r"-?(?:0x[0-9a-fA-F]+|\d+)", text):
        return int(text, 16 if "0x" in text else 10)
    if re.fullmatch(r"-?\d+\.\d+(?:[eE][-+]?\d+)?", text):
        return float(text)
    return text


def sections(text):
    """Read object, assignment and array lines from vulkaninfo's text printer."""
    root = {"children": [], "fields": {}, "elements": [], "indent": -1}
    stack = [root]
    for number, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line or re.fullmatch(r"[-=]+", line):
            continue
        indent = len(raw.expandtabs(8)) - len(raw.expandtabs(8).lstrip())
        while stack[-1]["indent"] >= indent:
            stack.pop()
        parent = stack[-1]
        header = re.fullmatch(r"([^:]+):(?:\s*count\s*=\s*\d+)?", line)
        field = re.fullmatch(r"([^=]+?)\s*=\s*(.+)", line)
        if header:
            node = {"name": header[1], "line": number, "indent": indent,
                    "children": [], "fields": {}, "elements": []}
            parent["children"].append(node)
            stack.append(node)
        elif field:
            parent["fields"][field[1].strip()] = (read_value(field[2]), number)
        else:
            parent["elements"].append(line)
    return root


def walk(node):
    for child in node["children"]:
        yield child
        yield from walk(child)


def members(node):
    fields = dict(node["fields"])
    for child in node["children"]:
        if child["elements"] or not child["fields"] and not child["children"]:
            key, sep, value = child["name"].partition(" = ")
            if sep:
                fields[key] = (read_value(value), child["line"])
                key += "Names"
            fields[key] = ([read_value(element) for element in child["elements"]], child["line"])
    for key in list(fields):
        match = re.fullmatch(r"(\w+)\[(\d+)\]", key)
        if match and match[1] not in fields:
            array = {int(index[1]): value for name, value in fields.items()
                     if (index := re.fullmatch(re.escape(match[1]) + r"\[(\d+)\]", name))}
            indices = sorted(array)
            values = [array[i][0] for i in indices]
            if indices != list(range(len(indices))):
                values = dict(zip(indices, values))
            fields[match[1]] = (values, min(array[i][1] for i in indices))
    return fields


def read_cases(text, selected):
    lines = text.splitlines()
    starts = Counter(line[13:] for line in lines if line.startswith("VKTEST start "))
    results = defaultdict(list)
    for number, line in enumerate(lines, 1):
        match = re.fullmatch(r"VKTEST ([a-z0-9-]+) (ok|FAIL(?:\s+.*)?)", line)
        if match:
            results[match[1]].append((match[2], number))
    cases = {}
    for name in selected:
        outcome = results[name]
        if starts[name] == 1 and len(outcome) == 1:
            cases[name] = dict(result=outcome[0][0], line=outcome[0][1])
        else:
            cases[name] = dict(result="started-without-unique-result" if starts[name] else "not-executed")
    return cases


def capture(path):
    data = path.read_bytes()
    return data.decode("utf-8"), {"artifact": str(path), "bytes": len(data),
                                  "sha256": hashlib.sha256(data).hexdigest()}


# vulkaninfo can print the aggregate core properties instead of the
# individual structures. Only join known equivalent members.
PROMOTED_PROPERTIES = {
    "VkPhysicalDevice" + name + "Properties": "VkPhysicalDeviceVulkan" + version + "Properties"
    for version, names in [
        ("11", ("Maintenance3", "Multiview", "Subgroup")),
        ("12", ("DescriptorIndexing", "FloatControls")),
        ("13", ("SubgroupSizeControl",)),
        ("14", ("PushDescriptor",)),
    ]
    for name in names
}


def attach_format_choices(rows, driver):
    """Combine measured format bits without treating missing queries as false."""
    def record(key, groups, require_all):
        if key not in rows:
            return
        lines, results = set(), {}
        for name, keys in groups.items():
            values = []
            for member in keys:
                row = rows.get(member, {})
                values.append((row.get("mesa") or {}).get(driver))
                source = (row.get("evidence") or {}).get(driver)
                if source:
                    lines.add(source["queryLines"])
            if not values or None in values:
                return
            results[name] = all(values) if not require_all else any(values)
        row = rows[key]
        row["mesa"] = {**(row["mesa"] or {}), driver: all(results.values()) if require_all else any(results.values())}
        row["evidence"] = {**(row["evidence"] or {}), driver: {
            "queryLines": sorted(lines), "choices": results, "cases": {}}}

    families = {family: [key for key, row in rows.items() if key.startswith("format/") and
                         any(rule.get("table") == "formats-mandatory-features-" + family
                             for rule in row.get("requirements", []))]
                for family in ("bcn", "etc", "astc")}
    record("format/compression-family", families, require_all=False)
    depth = {"depth": ("X8_D24_UNORM_PACK32", "D32_SFLOAT"),
             "depthStencil": ("D24_UNORM_S8_UINT", "D32_SFLOAT_S8_UINT")}
    record("format/depth-alternatives", {
        group: [f"format/VK_FORMAT_{name}/optimalTilingFeatures/VK_FORMAT_FEATURE_DEPTH_STENCIL_ATTACHMENT_BIT"
                for name in names] for group, names in depth.items()}, require_all=True)


def attach_baseline(path, rows, aliases):
    summary_text, summary_file = capture(path / "baseline.json")
    baseline = json.loads(summary_text)
    if baseline.get("status") == "running":
        raise ValueError(f"baseline run is still active at {path}")
    run = {key: baseline[key] for key in ("status", "hostExitCode", "startedAt", "finishedAt", "error", "webgpu")
           if key in baseline}
    run.update(summary=summary_file, requestedApi=baseline["api"], injection=baseline["injection"], drivers={})
    manifest = baseline.get("files")

    def recorded(name):
        artifact = path / name
        expected = artifact.is_file() if manifest is None else name in manifest
        if not expected:
            return None, None
        data, provenance = capture(artifact)
        if manifest is not None and provenance["bytes"] != manifest[name]["bytes"]:
            raise ValueError(f"{artifact} size differs from baseline manifest")
        return data, provenance

    _, environment = recorded("guest.txt")
    if environment:
        run["guestEnvironment"] = environment
    renderer, renderer_file = recorded("renderer.json")
    if renderer_file:
        run["renderer"] = renderer_file
        run["renderer"].update(json.loads(renderer))
    for driver, reported in baseline["drivers"].items():
        raw, info_file = recorded(f"{driver}-vulkaninfo.txt")
        test, test_file = recorded(f"{driver}-vktest.txt")
        cases = read_cases(test or "", baseline.get("cases", []))
        run["drivers"][driver] = {**reported, "vulkaninfo": info_file, "vktest": test_file, "cases": cases}
        if raw is None or reported.get("vulkaninfoStatus") != 0 or "identity" not in reported:
            continue
        nodes = list(walk(sections(raw)))
        named = {node["name"]: node for node in nodes}
        by_type = {name: members(node) for name, node in named.items() if name.startswith("VkPhysicalDevice")}
        for alias, target in aliases.items():
            if alias in by_type:
                by_type.setdefault(target, by_type[alias])
            elif target in by_type:
                by_type[alias] = by_type[target]
        queues = [dict(index=int(match[1]), **{key: value[0] for key, value in node["fields"].items()})
                  for node in nodes if (match := re.fullmatch(r"queueProperties\[(\d+)\]", node["name"]))]
        memory = {kind: [dict(index=int(match[1]), **{key: value[0] for key, value in members(node).items()})
                         for node in nodes if (match := re.fullmatch(kind + r"\[(\d+)\]", node["name"]))]
                  for kind in ("memoryHeaps", "memoryTypes")}
        extensions = {}
        if "Device Extensions" in named:
            for text in named["Device Extensions"]["elements"]:
                if match := re.fullmatch(r"(VK_\w+)\s*:\s*extension revision (\d+)", text):
                    extensions[match[1]] = int(match[2])
        format_groups = {}
        formats = []
        for node in nodes:
            if node["name"] == "Formats":
                formats = node["elements"]
            elif node["name"] == "Properties" and formats:
                for name in formats:
                    format_groups["VK_" + name.removeprefix("VK_")] = members(node)
                formats = []
            elif node["name"] == "Unsupported Formats":
                for name in node["elements"]:
                    format_groups["VK_" + name.removeprefix("VK_")] = {
                        field: ([], node["line"]) for field in
                        ("linearTilingFeatures", "optimalTilingFeatures", "bufferFeatures")
                    }

        def measured(entry):
            if entry is None:
                return None, None
            value, line = entry
            return value, line

        def feature(name, structures):
            found = {struct: by_type.get(struct, {}).get(name) for struct in structures}
            observed = {struct: value[0] for struct, value in found.items() if value is not None}
            lines = sorted({value[1] for value in found.values() if value is not None})
            return (observed, lines) if observed else (None, None)

        for key, row in rows.items():
            kind, name, *rest = key.split("/")
            value = line = None
            if kind == "device" and name == "api":
                value = reported["identity"]["apiVersion"]
                _, line = measured(by_type.get("VkPhysicalDeviceProperties", {}).get("apiVersion"))
            elif kind == "feature":
                value, line = feature(name, row["renderer"])
            elif kind == "property":
                struct, *field = name.split(".")
                if field[0] == "limits":
                    struct, field = "VkPhysicalDeviceLimits", field[1:]
                elif field[0] == "sparseProperties":
                    struct, field = "VkPhysicalDeviceSparseProperties", field[1:]
                entry = by_type.get(struct, {}).get(field[0])
                if entry is None and struct in PROMOTED_PROPERTIES:
                    member = field[0]
                    if struct == "VkPhysicalDeviceSubgroupProperties" and member != "subgroupSize":
                        member = "subgroup" + member[0].upper() + member[1:]
                    entry = by_type.get(PROMOTED_PROPERTIES[struct], {}).get(member)
                value, line = measured(entry)
            elif kind == "queue" and queues:
                value, line = queues, named["VkQueueFamilyProperties"]["line"]
            elif kind == "memory" and all(memory.values()):
                value, line = memory, named["VkPhysicalDeviceMemoryProperties"]["line"]
            elif kind == "format" and name in format_groups:
                properties = format_groups[name]
                if rest:
                    field, bit = rest
                    flags, line = measured(properties.get(field))
                    if isinstance(flags, list):
                        flag_names = {token.removeprefix("VK_").replace("FORMAT_FEATURE_2_", "FORMAT_FEATURE_")
                                      for token in flags}
                        value = bit.removeprefix("VK_").replace("FORMAT_FEATURE_2_", "FORMAT_FEATURE_") in flag_names
                elif properties:
                    value, line = {field: raw[0] for field, raw in properties.items()}, properties[next(iter(properties))][1]
            elif kind == "dxvk24":
                if name == "api":
                    value = reported["identity"]["apiVersion"]
                    _, line = measured(by_type.get("VkPhysicalDeviceProperties", {}).get("apiVersion"))
                elif name == "robustness2" and "Device Extensions" in named:
                    value = {"VK_EXT_robustness2": extensions.get("VK_EXT_robustness2")}
                    struct = "VkPhysicalDeviceRobustness2FeaturesEXT"
                    for field in ("robustBufferAccess2", "robustImageAccess2", "nullDescriptor"):
                        value[field], _ = measured(by_type.get(struct, {}).get(field))
                    line = named["Device Extensions"]["line"]
                elif (other := rows.get("feature/" + name)) is not None:
                    value, line = feature(name, other["renderer"])
            related = {case: cases[case.removeprefix("vktest/")] for case in row["cases"]
                       if case.startswith("vktest/") and case.removeprefix("vktest/") in cases}
            if value is not None:
                if row["mesa"] is None:
                    row["mesa"] = {}
                row["mesa"][driver] = value
            if value is not None or related:
                if row["evidence"] is None:
                    row["evidence"] = {}
                row["evidence"][driver] = {"queryLines": line, "cases": related}
        attach_format_choices(rows, driver)
    return run
