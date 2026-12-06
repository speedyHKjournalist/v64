# Vulkan 1.0–1.4 capability inventory

Run from the repository root with Python 3.9+ and Node.js. The first invocation
downloads SHA-256-verified inputs into `build/venus-inventory/inputs/`.
Subsequent invocations use that cache. Use `--inputs DIR` for an offline cache
containing the filenames in [sources.json](sources.json).

```sh
mkdir -p build/venus-inventory
python3 -B tests/acceptance/venus/inventory.py --fetch > build/venus-inventory/inventory.json
```

After running the Venus baseline, pass the same `GPU_OUT` directory to the
generator. The example uses the Linux runner's default output directory for
`GPU_LEVEL=venus`.

```sh
python3 -B tests/acceptance/venus/inventory.py \
  --baseline build/x64-linux/gpu-virtio_gpu-venus \
  > build/venus-inventory/inventory-with-baseline.json
```

The generator reads `baseline.json`, both full `*-vulkaninfo.txt` captures,
and both `*-vktest.txt` captures. The report preserves per-ICD device
identity, the requested API, the host exit status, input paths and hashes,
raw case results, and line numbers for linked queries and cases. It records
guest package and WebGPU adapter metadata when available. The guest's
feature struct members, limits, queue families, memory properties and format
groups join to inventory rows. An unreported query remains null. Use
separate reports for different WebGPU adapters or host runs.

## Reading the report

- `introduced` identifies the first core API declaration for an item.
  Feature requirements carry their own version and condition. Evaluate the
  obligations inherited from every version through the advertised version.
  A promoted command can have a core entry point and still require a feature
  to use it. Command aliases, wire opcode and matching handler or translator
  locations are listed with the command.
- Required limits carry the native spec table text, including its version
  markers and footnotes. The pinned LunarG profiles add machine-readable
  thresholds for each baseline. A capability can add a tighter bound to an
  inherited bound. Check conditions and comparison direction against the
  normative table.
- Format rows link the specification's cells. Conditional symbols and their
  footnotes control applicability, including selections among depth formats
  and compressed-format families. The format-bit report describes the query
  flags. The format table's image types, dimensions and usage rules still
  require behavior tests.
- `renderer` records current local declarations or code locations. `mesa`
  contains matching observations from the selected ICDs. `cases` maps the
  existing smoke tests to covered behavior. Unmapped tests and guest values
  remain visible in the runner record or as gaps. Row `evidence` is null
  until evidence is linked. A case result applies only to that case and run.
- For CTS or a separate targeted run, `--observations FILE` accepts a JSON
  object keyed by an existing row ID, with `mesa` and `evidence` fields.
  Store the raw log, run/device identifier, artifact hash, case ID and result
  with the evidence. This flag replaces both fields for the named rows.
  Keep full CTS logs and generated inventories in `build/`.

[sources.json](sources.json) pins the vendored 1.4.354 header and the
1.4.343 registry corresponding to the generated Mesa Venus protocol.
Its CTS tag provides the mustpass list and configuration rules. The
inventory indexes requirements and known test links. Release coverage
requires an applicable mustpass run and evidence for each mandatory row.

## P1 WebGPU feasibility probes

Run each configuration from the repository root. The runner checks the observed
adapter and compares every case ID and classification with the [recorded
results](p1-feasibility.json). A missing case, unexpected GPU validation error,
readback mismatch or changed classification exits nonzero. The full report,
including inputs, outputs and blocker evidence, is in
`build/venus-p1/{metal,swiftshader}.json`. Pass a case ID to reproduce one
probe in isolation. The browser setup is the same as the VX transfer tests.

```sh
make glbridge
node tests/acceptance/venus/p1.mjs metal
node tests/acceptance/venus/p1.mjs swiftshader
node tests/acceptance/venus/p1.mjs metal shaders.vulkan-memory-model
```

`native` denotes the tested WebGPU operation. `emulated` denotes a
mapping or lowering that produced the expected bytes or pixels for the listed
fixtures. `blocked` records an identified limit or missing behavior. The
individual evidence describes which path ran (Venus wire, VX translation or
standalone WebGPU). The advertised guest API and release decision are in the
[implementation plan](../../../docs/plan/virtio-gpu-vulkan-1.4-plan.md).

The four [device-scope CTS cases](../../x64/vulkan-cts/p1-memory-model.txt) are
selected from the [pinned mustpass shard](https://github.com/KhronosGroup/VK-GL-CTS/blob/0d18b347943e5e843529a05c95220e27fe30c538/external/vulkancts/mustpass/main/vk-default/memory-model.txt).
They exercise message passing and write-after-read with coherent atomic RMW
and noncoherent fence operations. On both P1 guest runs, the Venus ICD
reported API 1.1.0 and omitted `VK_KHR_vulkan_memory_model` from its device
extensions. Its device cannot enable the features required by the
[upstream support check](https://github.com/KhronosGroup/VK-GL-CTS/blob/0d18b347943e5e843529a05c95220e27fe30c538/external/vulkancts/modules/vulkan/memory_model/vktMemoryModelMessagePassing.cpp#L188-L206).
The P1 record marks these four cases unexecuted. Once the guest can enable
`vulkanMemoryModel` and `vulkanMemoryModelDeviceScope`, copy the list into
the guest and run the pinned CTS from its binary/data directory.

```sh
VK_DRIVER_FILES=/usr/share/vulkan/icd.d/virtio_icd.x86_64.json \
  ./deqp-vk --deqp-caselist-file=/tmp/p1-memory-model.txt --deqp-log-filename=p1-memory-model.qpa
```
