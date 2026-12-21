// Read the renderer's declarations without a guest or WebGPU device.
import * as info from "../../../src/graphics_adapters/virtio_gpu/venus_device_info.js";
import { COMMANDS, VK_XML_VERSION, WIRE_FORMAT_VERSION } from
    "../../../src/graphics_adapters/virtio_gpu/venus_protocol.js";

const { structures, formats } = JSON.parse(await new Promise(resolve => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
}));
const queries = {};
for(const [name, { sType, fields, kind }] of Object.entries(structures))
{
    let result;
    if(name === "VkPhysicalDeviceFeatures") result = info.features();
    else if(name === "VkPhysicalDeviceProperties") result = info.properties();
    else
    {
        const query = { pNext: { sType } };
        (kind === "feature" ? info.features2 : info.properties2)(query);
        result = query.pNext;
    }
    queries[name] = Object.fromEntries(fields.map(field => [field, result[field] ?? null]));
}

console.log(JSON.stringify({
    apiVersion: info.VK_API_VERSION,
    venusRegistryVersion: VK_XML_VERSION,
    wireFormatVersion: WIRE_FORMAT_VERSION,
    wireCommands: Object.fromEntries(Object.entries(COMMANDS).map(([id, [name]]) => [name, Number(id)])),
    queries,
    formats: Object.fromEntries(Object.entries(formats).map(([name, value]) => [
        name, info.format_properties(value),
    ])),
    queues: info.QUEUE_FAMILIES,
    memory: info.memory_properties(null),
    extensions: info.DEVICE_EXTENSIONS,
}));
