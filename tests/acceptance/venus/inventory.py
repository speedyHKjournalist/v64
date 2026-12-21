#!/usr/bin/env python3
"""Generate a Vulkan requirements index with renderer declarations and guest evidence."""
import argparse
from collections import defaultdict
import hashlib
import json
from pathlib import Path
import re
import subprocess
from urllib.request import urlopen
from xml.etree import ElementTree

from guest_inventory import attach_baseline

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
SOURCES = json.loads((HERE / "sources.json").read_text())
DEVICE = "src/graphics_adapters/virtio_gpu/"
SPEC = SOURCES["spec"]["repository"] + "/blob/" + SOURCES["spec"]["commit"] + "/"
DXVK = SOURCES["dxvk"]["repository"] + "/blob/" + SOURCES["dxvk"]["commit"] + "/"
VERSIONS = [f"1.{minor}" for minor in range(5)]


def inputs(directory, fetch):
    files = {}
    for source in SOURCES.values():
        for name, (path, digest) in source.get("files", {}).items():
            local = directory / name
            if not local.exists() and fetch:
                url = source["repository"].replace("github.com", "raw.githubusercontent.com")
                url += f"/{source['commit']}/{path}"
                with urlopen(url, timeout=60) as response:
                    data = response.read()
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError(f"sha256 mismatch at {url}")
                local.parent.mkdir(parents=True, exist_ok=True)
                local.write_bytes(data)
            files[name] = local.read_bytes()
            if hashlib.sha256(files[name]).hexdigest() != digest:
                raise ValueError(f"sha256 mismatch for {local}")
    return files


def is_vulkan(node):
    return "vulkan" in node.get("api", "vulkan").split(",")


def registry_names(tree, tag):
    return {
        node.get("name") or node.findtext("proto/name") or node.findtext("name"): node
        for node in tree.findall(tag) if is_vulkan(node)
    }


def core_blocks(tree):
    for feature in tree.findall("feature"):
        version = feature.get("number")
        if version in VERSIONS and is_vulkan(feature):
            for block in feature.findall("require"):
                if is_vulkan(block):
                    yield version, block


def enum_values(tree):
    values, aliases = {}, {}
    groups = [(group, None) for group in tree.findall("enums")]
    groups += [(block, None) for _, block in core_blocks(tree)]
    groups += [
        (block, ext.get("number")) for ext in tree.findall("extensions/extension")
        if "vulkan" in ext.get("supported", "").split(",")
        for block in ext.findall("require") if is_vulkan(block)
    ]
    for group, extnumber in groups:
        for item in group.findall("enum"):
            if not is_vulkan(item):
                continue
            name = item.get("name")
            if "alias" in item.attrib:
                aliases[name] = item.get("alias")
            elif "bitpos" in item.attrib:
                values[name] = 1 << int(item.get("bitpos"))
            elif "offset" in item.attrib:
                value = 1_000_000_000 + (int(item.get("extnumber", extnumber)) - 1) * 1000
                values[name] = (-1 if item.get("dir") == "-" else 1) * (value + int(item.get("offset")))
            elif re.fullmatch(r"[-+]?(?:[0-9]+|0x[\da-fA-F]+)", item.get("value", "")):
                values[name] = int(item.get("value"), 0)
    for alias, target in aliases.items():
        while target in aliases:
            target = aliases[target]
        if target in values:
            values[alias] = values[target]
    return values


def flatten(data, prefix=()):
    for name, value in data.items():
        path = (*prefix, name)
        if isinstance(value, dict):
            yield from flatten(value, path)
        else:
            yield path, value


def format_tables(source):
    """Read the fixed source's numbered format columns and preserve table conditions."""
    pattern = r"^\[\[(formats-(?:mandatory-features-[^\]]+|requiring-sampler-ycbcr-conversion))\]\]\s*\n(.*?^\|====\n.*?)^\|===="
    for section in re.finditer(pattern, source, re.M | re.S):
        anchor, table = section.groups()
        headers = re.findall(r"^(\d+)\+>\| ename:(VK_FORMAT_FEATURE_\w+)", table, re.M)
        bits = {int(index) - 1: name for index, name in headers}
        notes = list(re.finditer(r"^\d+\+\|\s*(.*?)(?=^\d+\+\||\Z)", table, re.M | re.S))
        pattern = r"^ *\| +ename:(VK_FORMAT_\w+)[^|\n]*(\|[^\n]*(?:\n(?:(?: *\|(?! +ename:VK_FORMAT_)|ifdef::[^\n]+\[\{sym\d\}\]).*))*)"
        for match in re.finditer(pattern, table, re.M):
            name, record = match.groups()
            line_number = source.count("\n", 0, section.start(2) + match.start()) + 1
            group = (name, f"{SPEC}chapters/formats.adoc#L{line_number}", anchor)
            cells = record.split("|")[1:]
            for index, cell in enumerate(cells):
                marker = re.search(r"\{sym\d\}", cell)
                if marker is None:
                    continue
                bit = bits[index]
                guard = re.search(r"ifdef::([^\[]+)\[", cell)
                conditions = [guard[1]] if guard else []
                # The column has unconditional symbols, but the bit itself
                # is guarded in formats.adoc and defined only by this extension.
                if bit == "VK_FORMAT_FEATURE_2_COPY_IMAGE_INDIRECT_DST_BIT_KHR":
                    conditions.append("VK_KHR_copy_memory_indirect")
                if marker[0] != "{sym1}":
                    for note in notes:
                        if marker[0] in note[1]:
                            line = source.count("\n", 0, section.start(2) + note.start()) + 1
                            conditions.append(f"{SPEC}chapters/formats.adoc#L{line}")
                    if not conditions:
                        conditions.append(f"Table caveats in {anchor}")
                field = "bufferFeatures" if re.search(r"VERTEX_BUFFER|TEXEL_BUFFER", bit) else "optimalTilingFeatures"
                yield group, marker[0], bit, field, conditions


def limit_tables(source):
    types = source.split("[[limits-types]]", 1)[1].split("|====", 2)[1]
    features = dict(re.findall(r"^\|[^|\n]*\|\s*pname:(\w+)\s*\|\s*(.*)$", types, re.M))
    start = source.index("[[limits-required]]")
    table = source[start:].split("|====", 2)[1]
    pattern = r"^\| (?:slink:(\w+)::)?pname:(\w+)\s*\|([^|]+)\|([^|]+)\|([^\n]+)"
    for item in re.finditer(pattern, table, re.M):
        struct, name, unsupported, supported, limit_type = item.groups()
        line = source.count("\n", 0, source.index("|====", start) + len("|====") + item.start()) + 1
        condition = features.get(name, "")
        yield struct, name, {
            "class": "conditional" if condition not in ("", "-") or unsupported.strip() != "-" else "core",
            "if": condition if condition not in ("", "-") else None,
            "unsupported": unsupported.strip(),
            "supported": " ".join(supported.split()),
            "type": limit_type.strip(),
            "spec": f"{SPEC}chapters/limits.adoc#L{line}",
        }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inputs", type=Path, default=ROOT / "build/venus-inventory/inputs")
    parser.add_argument("--fetch", action="store_true", help="download missing pinned input files")
    parser.add_argument("--baseline", type=Path, help="GPU_OUT directory of the Venus/lavapipe baseline")
    parser.add_argument("--observations", type=Path, help="additional evidence mapped by row ID")
    args = parser.parse_args()
    files = inputs(args.inputs, args.fetch)
    header = ROOT / "third_party/vulkan/vulkan_core.h"
    if hashlib.sha256(header.read_bytes()).hexdigest() != SOURCES["headers"]["vendoredCoreHeaderSha256"]:
        raise ValueError(f"sha256 mismatch for {header}")
    tree = ElementTree.fromstring(files["vk.xml"])
    wire = ElementTree.fromstring(files["venus-vk.xml"])
    wire_commands = registry_names(wire, "commands/command")
    commands = registry_names(tree, "commands/command")
    types = registry_names(tree, "types/type")
    values = enum_values(tree)
    versions = defaultdict(dict)
    mandatory = defaultdict(list)
    for version, block in core_blocks(tree):
        for tag in ("command", "type", "enum"):
            for item in block.findall(tag):
                if is_vulkan(item):
                    versions[tag].setdefault(item.get("name"), (version, block.get("comment")))
        for item in block.findall("feature"):
            if is_vulkan(item):
                entry = {"version": version, "if": block.get("depends"), "structure": item.get("struct")}
                mandatory[item.get("name")].append(entry)

    structures = {}
    for name, node in types.items():
        if node.get("category") != "struct" or "alias" in node.attrib:
            continue
        members = {member.findtext("name"): member for member in node.findall("member") if is_vulkan(member)}
        extends = node.get("structextends", "").split(",")
        if name in ("VkPhysicalDeviceFeatures", "VkPhysicalDeviceProperties") or "VkPhysicalDeviceFeatures2" in extends or "VkPhysicalDeviceProperties2" in extends:
            kind = "feature" if name == "VkPhysicalDeviceFeatures" or "VkPhysicalDeviceFeatures2" in extends else "property"
            stype = values.get(members["sType"].get("values")) if "sType" in members else None
            if "sType" in members and stype is None:
                continue
            structures[name] = {"kind": kind, "sType": stype, "fields": [m for m in members if m not in ("sType", "pNext")]}

    formats = {node.get("name"): values[node.get("name")] for node in tree.findall("formats/format")}
    format_versions = {node.get("name"): "1.0" for node in tree.findall("enums[@name='VkFormat']/enum") if is_vulkan(node)}
    format_versions.update({name: version for name, (version, _) in versions["enum"].items() if name in formats})
    model = json.loads(subprocess.run(
        ["node", str(HERE / "model-inventory.mjs")], check=True, capture_output=True, text=True,
        input=json.dumps({"structures": structures, "formats": formats}),
    ).stdout)
    if model["venusRegistryVersion"] != ((1 << 22) | (4 << 12) | 343):
        raise ValueError("Venus wire registry version drifted from the pinned XML")
    code = defaultdict(list)
    for path in sorted((ROOT / DEVICE).glob("venus*.js")):
        if path.name == "venus_protocol.js":
            continue
        for number, line in enumerate(path.read_text().splitlines(), 1):
            match = re.match(r'\s*(?:case )?"(vk\w+)":', line)
            if match:
                code[match[1]].append(f"{path.relative_to(ROOT)}:{number}")

    rows = {}
    def row(key, kind, version, spec, rule, local, implementation, **extra):
        if key in rows:
            raise ValueError(f"duplicate capability: {key}")
        rows[key] = dict(kind=kind, introduced=version, spec=spec, requirements=rule,
                         renderer=local, implementation=implementation, cases=[], mesa=None,
                         evidence=None, **extra)

    aliases = defaultdict(list)
    for name, command in commands.items():
        if "alias" in command.attrib:
            aliases[command.get("alias")].append(name)
    authored = json.loads((HERE / "requirements.json").read_text())
    for name, (version, comment) in versions["command"].items():
        spellings = [name, *aliases[name]]
        sites = [site for spelling in spellings for site in code.get(spelling, [])]
        gates = authored["commandConditions"].get(name)
        classification = "conditional" if gates else "core"
        row(f"command/{name}", "command", version,
            f"{SPEC}appendices/versions.adoc#versions-{version}",
            [{"class": classification, "if": gates}], {
                "venusOpcodes": {spelling: model["wireCommands"][spelling] for spelling in spellings if spelling in model["wireCommands"]},
                "wireRegistryNames": [spelling for spelling in spellings if spelling in wire_commands],
            }, sites, aliases=aliases[name], registryGroup=comment,
            scope=commands[name].get("queues"),
            parameters=[param.findtext("type") for param in commands[name].findall("param")
                        if is_vulkan(param)])

    type_aliases = defaultdict(list)
    for name, node in types.items():
        if "alias" in node.attrib:
            type_aliases[node.get("alias")].append(name)
    wire_types = registry_names(wire, "types/type")
    header_xml = (SOURCES["headers"]["repository"] + "/blob/"
                  + SOURCES["headers"]["commit"] + "/registry/vk.xml")
    for name, (version, _) in versions["type"].items():
        node = types.get(name)
        if node is None or node.get("category") != "struct":
            continue
        aliases_of_type = type_aliases[name]
        row(f"structure/{name}", "structure", version, header_xml,
            [{"class": "indexed"}], {
                "wireRegistryNames": [t for t in [name, *aliases_of_type] if t in wire_types],
            }, [], aliases=aliases_of_type, pNextFor=node.get("structextends", "").split(",")
            if node.get("structextends") else [], members=[
                [item.findtext("name"), item.findtext("type")]
                for item in node.findall("member") if is_vulkan(item)
            ])

    features = defaultdict(dict)
    for name, structure in structures.items():
        if structure["kind"] == "feature" and name in versions["type"]:
            for field in structure["fields"]:
                features[field][name] = model["queries"][name][field]
    for name, declarations in features.items():
        version = min(versions["type"][struct][0] for struct in declarations)
        rules = [{"version": req["version"], "class": "conditional" if req["if"] else "core",
                  "if": req["if"], "structure": req["structure"]} for req in mandatory[name]]
        if name == "hostImageCopy":
            rules.append({"version": "1.4", "class": "conditional",
                          "if": "A graphics queue family exists and there is no additional transfer-capable family"})
        row(f"feature/{name}", "feature", version, f"{SPEC}chapters/features.adoc#features-{name}",
            rules or [{"class": "optional"}], declarations,
            [DEVICE + "venus_device_info.js#features2", DEVICE + "venus_vk.js#vkCreateDevice"])

    limits = defaultdict(list)
    for struct, name, rule in limit_tables(files["limits.adoc"].decode()):
        limits[struct, name].append(rule)
    property_rules = defaultdict(list)
    profile_json = json.loads(files["VP_LUNARG_minimum_requirements.json"])
    for version in VERSIONS:
        profile = "VP_LUNARG_minimum_requirements_" + version.replace(".", "_")
        for capability in profile_json["profiles"][profile]["capabilities"]:
            for path, expected in flatten(profile_json["capabilities"][capability].get("properties", {})):
                property_rules[path].append({"version": version, "profile": profile,
                                             "capability": capability, "value": expected})
    for name, structure in structures.items():
        if structure["kind"] == "property" and name in versions["type"]:
            for field in structure["fields"]:
                if name == "VkPhysicalDeviceProperties" and field == "limits":
                    for member in types["VkPhysicalDeviceLimits"].findall("member/name"):
                        property_rules.setdefault((name, field, member.text), [])
                elif limits.get((name, field)) or limits.get((None, field)):
                    property_rules.setdefault((name, field), [])
    for path, rules in property_rules.items():
        struct, field, *nested = path
        declaration = model["queries"][struct][field]
        for subfield in nested:
            declaration = (declaration or {}).get(subfield)
        leaf = types["VkPhysicalDeviceLimits"].findall("member") if field == "limits" else types[struct].findall("member")
        member = next((node for node in leaf if node.findtext("name") == path[-1]), None)
        spec_rules = limits.get((struct, path[-1]), []) + limits.get((None, path[-1]), [])
        row("property/" + ".".join(path), "property",
            rules[0]["version"] if rules else versions["type"][struct][0],
            f"{SPEC}chapters/limits.adoc#limits-{path[-1]}",
            spec_rules + [{"class": "profile", **rule} for rule in rules]
            or [{"class": "indexed"}], declaration,
            [DEVICE + "venus_device_info.js#properties2"],
            limitType=member.get("limittype") if member is not None else None)

    for (name, link, anchor), symbol, bit, field, guards in format_tables(files["formats.adoc"].decode()):
        if name not in format_versions or name not in formats:
            continue
        version = format_versions[name]
        key = f"format/{name}/{field}/{bit}"
        value = bool(model["formats"][name][field] & values[bit])
        rule = {"class": "core" if symbol == "{sym1}" and not guards else "conditional",
                "table": anchor, "symbol": symbol, "if": guards}
        row(key, "format", version, link, [rule], value, [DEVICE + "venus_device_info.js#format_properties"])
        if bit == "VK_FORMAT_FEATURE_SAMPLED_IMAGE_BIT" and anchor != "formats-requiring-sampler-ycbcr-conversion":
            for suffix in ("SRC", "DST"):
                transfer = f"VK_FORMAT_FEATURE_TRANSFER_{suffix}_BIT"
                row(f"format/{name}/{field}/{transfer}", "format", max(version, "1.1"),
                    f"{SPEC}chapters/formats.adoc#features-required-format-support", [rule],
                    bool(model["formats"][name][field] & values[transfer]),
                    [DEVICE + "venus_device_info.js#format_properties"])
    for name in sorted(formats.keys() & format_versions.keys()):
        row(f"format/{name}", "format", format_versions[name],
            f"{SPEC}chapters/formats.adoc#features-required-format-support",
            [{"class": "indexed", "see": f"format/{name}/"}], model["formats"][name],
            [DEVICE + "venus_device_info.js#format_properties"])

    for group, tag in (("spirvcapabilities", "spirvcapability"), ("spirvextensions", "spirvextension")):
        for item in tree.findall(f"{group}/{tag}"):
            enables = [entry.attrib for entry in item.findall("enable")]
            core = [entry["version"].replace("VK_VERSION_", "").replace("_", ".") for entry in enables if "version" in entry]
            row(f"{tag}/{item.get('name')}", tag, min(core) if core else None,
                f"{SPEC}appendices/spirvenv.adoc#spirvenv-{'capabilities' if tag == 'spirvcapability' else 'extensions'}-table",
                [{"class": "core" if "version" in entry else "conditional", **entry} for entry in enables],
                None, ["src/browser/glbridge/vx/naga/src/lib.rs"])

    for key, kind, version, source, rule, locator in authored["requirements"]:
        spec = (DXVK if kind == "dxvk" else SPEC) + source
        classification = "application" if kind == "dxvk" else ("conditional" if rule.get("if") else "core")
        local = model
        for component in locator or []:
            local = local.get(component) if isinstance(local, dict) else None
        sites = {"device": "properties", "memory": "memory_properties", "queue": "QUEUE_FAMILIES",
                 "format": "format_properties"}
        row(key, kind, version, spec, [{"class": classification, **rule}], local if locator else None,
            [DEVICE + "venus_device_info.js#" + sites[kind]] if kind in sites else [])
    for key, ids in authored["cases"].items():
        rows[key]["cases"] += ids
    alias_targets = {alias: target for target, names in type_aliases.items() for alias in names}
    guest = attach_baseline(args.baseline, rows, alias_targets) if args.baseline else None
    if args.observations:
        observed = json.loads(args.observations.read_text())
        for key, observation in observed.items():
            rows[key]["mesa"] = observation["mesa"]
            rows[key]["evidence"] = observation["evidence"]

    print(json.dumps({"sources": SOURCES,
                      "renderer": {key: model[key] for key in ("apiVersion", "venusRegistryVersion", "wireFormatVersion")},
                      "guest": guest,
                      "rows": rows}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
