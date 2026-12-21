import assert from "node:assert/strict";

export const drivers = {
    lavapipe: { icd: "lvp", id: 13, driverID: "MESA_LLVMPIPE", deviceName: /^llvmpipe\b/, driverName: /^llvmpipe$/i },
    venus: { icd: "virtio", id: 22, driverID: "MESA_VENUS", deviceName: /^(?:v86 WebGPU|Virtio-GPU Venus \(v86 WebGPU\))$/, driverName: /^(?:Mesa )?Venus$/i },
};

export function read_cases(log, selected)
{
    const cases = log.trim().split("\n");
    assert.ok(cases.every(name => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)), "invalid or missing vktest case list");
    assert.equal(new Set(cases).size, cases.length, "duplicate case in vktest case list");
    assert.equal(new Set(selected).size, selected.length, "duplicate case in VKTEST_ONLY");
    for(const name of selected) assert.ok(cases.includes(name), "unknown vktest case: " + name);
    return selected.length ? cases.filter(name => selected.includes(name)) : cases;
}

export function read_vulkaninfo(log, driver, full = false)
{
    const field = name => {
        const matches = Array.from(log.matchAll(new RegExp("^\\s*" + name + "\\s*=\\s*(.+)$", "gm")));
        assert.equal(matches.length, 1, "expected one physical device with " + name);
        return matches[0][1].trim();
    };
    const version = /^(\d+\.\d+\.\d+)(?: \(\d+\))?$/.exec(field("apiVersion"));
    assert.ok(version, "invalid physical device apiVersion");
    const apiVersion = version[1], deviceName = field("deviceName"), driverName = field("driverName");
    assert.match(deviceName, driver.deviceName);
    assert.match(driverName, driver.driverName);
    assert.match(field("driverID"), new RegExp("^(?:VK_)?DRIVER_ID_" + driver.driverID + "$"));
    if(full)
    {
        for(const section of ["VkPhysicalDeviceFeatures", "VkPhysicalDeviceLimits", "VkQueueFamilyProperties", "FORMAT_R8G8B8A8_UNORM"])
        {
            assert.ok(log.includes(section), "vulkaninfo is missing " + section);
        }
    }
    return { apiVersion, deviceName, driverName, driverID: driver.id };
}

export function verify_vktest(log, status, identity, expected, api)
{
    assert.equal(status, 0, "vktest guest exit code");
    const lines = log.trimEnd().split("\n");
    assert.equal(lines.at(-1), "VKTEST done 0 failures", "vktest final summary");
    const marker = prefix => lines.filter(line => line.startsWith(prefix));
    assert.deepEqual(marker("VKTEST done "), ["VKTEST done 0 failures"]);
    assert.deepEqual(marker("VKTEST requested "), ["VKTEST requested Vulkan " + api]);
    assert.deepEqual(marker("VKTEST device "), [`VKTEST device ${identity.deviceName}, Vulkan ${identity.apiVersion}`]);
    assert.deepEqual(marker("VKTEST driver "), [`VKTEST driver ${identity.driverID} ${identity.driverName}`]);
    assert.deepEqual(marker("VKTEST error"), [], "vktest reported an API error");
    const cases = lines.filter(line => /^VKTEST (?:start |\S+ (?:ok|FAIL\b))/.test(line));
    assert.deepEqual(cases, expected.flatMap(name => [`VKTEST start ${name}`, `VKTEST ${name} ok`]),
        "each expected vktest case must start and pass exactly once");
}
