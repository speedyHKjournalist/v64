import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";

const sha256 = data => createHash("sha256").update(data).digest("hex");
const release = "VK-GL-CTS-0d18b347943e5e843529a05c95220e27fe30c538/external/vulkancts/mustpass/main";
const archiveDigest = "962633b543da7257a6e60bb6a63707511510cda59b4cd19c06236458babea45a";
const masterDigest = "172a92c1772597de24fc9cb0a53af0e63b6bf70e3eda7f9337d0761a667d4284";
const mandatoryFile = "vk-fraction-mandatory-tests.txt";
const mandatoryDigest = "d7487c6a24b1ce6afd87b779fed5bcece6d6935081ab9f3e1b816d1f6adce91b";
const expectedCount = 3215124;
const expectedDigest = "61bfdcc27092b664088a09288a28e948e7708706b6bfa2e06605222c1667b60e";

function checked(command, args)
{
    const result = spawnSync(command, args, { env: { ...process.env, LC_ALL: "C" } });
    assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message || command);
}

export async function runtime_fingerprint(root, media, wasm, releaseBuild, memorySize)
{
    const digest = createHash("sha256");
    const source = path.join(root, "src");
    const js = releaseBuild ? ["build/libv86.mjs", "build/v86-virtio-gpu.js"] :
        fs.readdirSync(source, { recursive: true }).filter(file => file.endsWith(".js")).sort().map(file => "src/" + file);
    for(const name of [...js, "bios/seabios.bin", "bios/vgabios.bin"])
        digest.update(name + "\0" + sha256(fs.readFileSync(path.join(root, name))));
    if(wasm) digest.update(sha256(fs.readFileSync(wasm)));
    else for(const name of ["v86.wasm", "v86-debug.wasm"])
    {
        const file = path.join(root, "build", name);
        if(fs.existsSync(file)) digest.update(name + "\0" + sha256(fs.readFileSync(file)));
    }
    digest.update(String(memorySize));
    for(const file of media)
    {
        const hash = createHash("sha256");
        for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk);
        digest.update(hash.digest());
    }
    return digest.digest("hex");
}

export function mustpass_media(archive, out, shared)
{
    assert.equal(sha256(fs.readFileSync(archive)), archiveDigest, "Vulkan CTS source archive");
    if(shared)
    {
        assert.match(shared, /^mustpass-media-[a-zA-Z0-9]{6}$/);
        const source = path.resolve(out, "..", shared);
        assert.ok(fs.lstatSync(source).isDirectory());
        const mediaFile = name => {
            const file = path.join(source, name);
            assert.ok(fs.lstatSync(file).isFile());
            return file;
        };
        const link = name => {
            const target = path.join(out, name);
            fs.linkSync(mediaFile(name), target);
            return target;
        };
        const expected = link("vk-default-expected.txt");
        const mandatory = fs.readFileSync(link(mandatoryFile));
        assert.equal(sha256(mandatory), mandatoryDigest);
        assert.equal(sha256(fs.readFileSync(expected)), expectedDigest);
        // A new hard link changes ctime on all existing links, invalidating
        // the local disk identity of guests already using this read-only CD.
        return { iso: mediaFile("vk-default.iso"), expected, mandatory: mandatory.toString().trimEnd().split("\n") };
    }
    const dir = fs.mkdtempSync(path.join(out, "mustpass-"));
    const iso = path.join(out, "vk-default.iso");
    const expected = path.join(out, "vk-default-expected.txt");
    try
    {
        checked("bsdtar", ["-xf", archive, "-C", dir, "--strip-components", "5", release + "/vk-default.txt", release + "/vk-default", release + "/" + mandatoryFile]);
        const master = fs.readFileSync(path.join(dir, "vk-default.txt"));
        assert.equal(sha256(master), masterDigest, "vk-default.txt");
        // Never truncate media linked from another fraction.
        for(const file of [iso, expected, path.join(out, mandatoryFile)])
        {
            if(fs.existsSync(file)) assert.equal(fs.lstatSync(file).nlink, 1, "shared CTS media");
        }
        const fd = fs.openSync(expected, "w");
        try
        {
            for(const name of master.toString().trimEnd().split("\n"))
            {
                assert.match(name, /^vk-default\/[\w/-]+\.txt$/);
                const list = fs.readFileSync(path.join(dir, name));
                assert.equal(list.at(-1), 10, "unseparated mustpass lists");
                fs.writeFileSync(fd, list);
            }
        }
        finally { fs.closeSync(fd); }
        const mandatory = fs.readFileSync(path.join(dir, mandatoryFile));
        assert.equal(sha256(mandatory), mandatoryDigest);
        fs.writeFileSync(path.join(out, mandatoryFile), mandatory);
        checked("bsdtar", ["--format", "iso9660", "-cf", iso, "-C", dir, "vk-default.txt", "vk-default", mandatoryFile]);
        return { iso, expected, mandatory: mandatory.toString().trimEnd().split("\n") };
    }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// The full QPA outgrows the guest tmpfs. Receive it directly on a second UART.
// Concatenated gzip members keep the log recoverable across a VM failure.
export function receive_mustpass(emulator, out, record, checkpoint, required = new Set(), repeated = [])
{
    const observed = path.join(out, "vk-default-observed.txt");
    const cases = fs.openSync(observed, "w"), log = fs.openSync(path.join(out, "vk-default.qpa.gz"), "w");
    const buffer = Buffer.alloc(65536);
    const reasons = new Map(), passedRequired = new Set();
    const repeatedResults = new Map(repeated.map(name => [name, null]));
    record.expectedCases = expectedCount;
    record.requiredCases = required.size;
    // Equal counts can mask different candidate selections across workers.
    const selection = [...required].sort().map(id => id + "\n").join("");
    record.requiredSha256 = sha256(selection);
    fs.writeFileSync(path.join(out, "vk-default-required.txt"), selection);
    let used = 0, tail = "", name, status, reason, ended = false, completed = 0;
    function flush()
    {
        if(!used) return;
        const bytes = buffer.subarray(0, used);
        fs.writeFileSync(log, gzipSync(bytes, { level: 1 }));
        const lines = (tail + bytes.toString("latin1")).split("\n");
        tail = lines.pop();
        used = 0;
        for(const raw of lines)
        {
            const line = raw.trim();
            if(line.startsWith("#beginTestCaseResult "))
            {
                if(name) record.failures.push({ name, status: "Incomplete" });
                name = line.slice("#beginTestCaseResult ".length);
                status = reason = undefined;
            }
            else if(line.startsWith('<Result StatusCode="'))
            {
                status = line.split('"')[1];
                if(status === "NotSupported") reason = line.slice(line.indexOf(">") + 1).replace(/<\/Result>$/, "");
            }
            else if(line === "#endTestCaseResult" || line.startsWith("#terminateTestCaseResult"))
            {
                if(line !== "#endTestCaseResult" || !status) status = "Incomplete";
                record.counts[status] = (record.counts[status] || 0) + 1;
                if(status === "NotSupported")
                {
                    const site = reason?.match(/ at ([\w.]+:\d+)/)?.[1] || name?.split(".")[1] || "unknown";
                    if(!reasons.has(site)) reasons.set(site, { count: 0, firstCase: name, firstReason: reason });
                    reasons.get(site).count++;
                }
                if(required.has(name) && status === "Pass") passedRequired.add(name);
                if(repeatedResults.has(name))
                {
                    if(repeatedResults.get(name)) record.failures.push({ name, status: "Duplicate" });
                    repeatedResults.set(name, status);
                }
                if(!name || status !== "Pass" && (status !== "NotSupported" || required.has(name)))
                    record.failures.push({ name, status });
                fs.writeSync(cases, name + "\n");
                completed++;
                if(completed % 512 === 0)
                {
                    record.executed = completed;
                    record.requiredPassed = passedRequired.size;
                    record.lastCase = name;
                    checkpoint();
                }
                name = undefined;
            }
            else if(line === "#endSession") ended = true;
        }
    }
    const onByte = byte => {
        buffer[used++] = byte;
        if(used === buffer.length) flush();
    };
    emulator.add_listener("serial1-output-byte", onByte);
    return {
        close() {
            emulator.remove_listener("serial1-output-byte", onByte);
            flush();
            if(name) record.failures.push({ name, status: "Incomplete" });
            record.endSession = ended;
            record.executed = completed;
            record.requiredPassed = passedRequired.size;
            record.notSupportedSummary = "vk-default-not-supported.json";
            fs.writeFileSync(path.join(out, record.notSupportedSummary), JSON.stringify(Object.fromEntries(reasons), null, 2) + "\n");
            fs.closeSync(log);
            fs.closeSync(cases);
        },
        verify(expected) {
            assert.ok(ended, "QPA endSession missing: " + JSON.stringify(record.failures.slice(-2)));
            assert.equal(record.failures.length, 0, JSON.stringify(record.failures.slice(0, 5)));
            if(repeated.length)
            {
                for(const [id, result] of repeatedResults) assert.ok(result, "missing mandatory fraction test " + id);
                assert.ok(completed > repeated.length, "fraction contains only the repeated information cases");
                record.fractionInfoResults = Object.fromEntries(repeatedResults);
                record.passedCandidateCases = [...passedRequired].sort();
                return;
            }
            assert.equal(completed, expectedCount, "full mustpass case count");
            for(const file of [expected, observed]) checked("sort", ["-o", file, file]);
            checked("cmp", ["-s", expected, observed]);
            record.allCaseIdsVerified = true;
            assert.equal(passedRequired.size, required.size, "candidate regressions must pass in the official master");
        },
    };
}

// The official splitter repeats these information cases in every fraction.
// Sort the exact multiset, so a duplicate ordinary case cannot hide a missing one.
export function valid_required_manifest(dir, run)
{
    const manifest = path.join(dir, "vk-default-required.txt");
    return !!run.requiredSha256 && fs.existsSync(manifest) &&
        sha256(fs.readFileSync(manifest)) === run.requiredSha256;
}

export function verify_fractions(dirs, out)
{
    const statuses = {}, expected = path.join(dirs[0], "vk-default-expected.txt");
    assert.equal(sha256(fs.readFileSync(expected)), expectedDigest, "canonical expanded vk-default case list");
    const extra = path.join(dirs[0], mandatoryFile);
    assert.equal(sha256(fs.readFileSync(extra)), mandatoryDigest);
    const passedCandidate = new Set();
    let common, total = 0, info;
    for(const [index, dir] of dirs.entries())
    {
        const result = JSON.parse(fs.readFileSync(path.join(dir, "baseline.json")));
        const { fullCTS: run, ycbcrSnapshot: snapshot } = result;
        assert.equal(result.status, "passed", dir);
        assert.deepEqual(run.fraction, [index, dirs.length]);
        assert.ok(run.fractionComplete && run.endSession && run.guestExitCode === 0 && !run.failures.length);
        assert.equal(run.identity.apiVersion, "1.4.0");
        assert.equal(snapshot.negotiatedApi, "1.4.0");
        assert.equal(snapshot.timeline, 3);
        assert.match(run.configurationSha256, /^[0-9a-f]{64}$/);
        assert.equal(run.configurationSha256, snapshot.configurationSha256);
        assert.match(run.runtimeSha256, /^[0-9a-f]{64}$/);
        assert.ok(valid_required_manifest(dir, run), "missing or modified candidate list in " + dir);
        const identity = [run.identity, run.configurationSha256, run.binarySha256, run.runtimeSha256, run.requiredCases, run.requiredSha256];
        common ??= identity;
        assert.deepEqual(identity, common, "fractions used different builds or devices");
        info ??= run.fractionInfoResults;
        assert.deepEqual(run.fractionInfoResults, info);
        for(const id of run.passedCandidateCases) passedCandidate.add(id);
        for(const [key, count] of Object.entries(run.counts)) statuses[key] = (statuses[key] || 0) + count;
        total += run.executed;
    }
    const repeated = fs.readFileSync(extra, "utf8").trimEnd().split("\n");
    assert.deepEqual(Object.keys(info).sort(), repeated.sort());
    assert.equal(total, expectedCount + (dirs.length - 1) * repeated.length);
    assert.equal(passedCandidate.size, common[4], "required candidate cases missing from fractions");
    const selected = [...passedCandidate].sort().map(id => id + "\n").join("");
    assert.equal(sha256(selected), common[5], "candidate pass IDs differ from the required list");
    for(const id of repeated) statuses[info[id]] -= dirs.length - 1;
    const temp = fs.mkdtempSync(path.join(out, "verify-"));
    try
    {
        const sorted = path.join(temp, "observed"), reference = path.join(temp, "expected");
        checked("sort", ["-o", sorted, ...dirs.map(dir => path.join(dir, "vk-default-observed.txt"))]);
        checked("sort", ["-o", reference, expected, ...Array(dirs.length - 1).fill(extra)]);
        checked("cmp", ["-s", sorted, reference]);
    }
    finally { fs.rmSync(temp, { recursive: true, force: true }); }
    return { complete: true, executed: expectedCount, repeatedExecutions: total - expectedCount, counts: statuses,
        configurationSha256: common[1], runtimeSha256: common[3], requiredSha256: common[5], requiredPassed: passedCandidate.size,
        allCaseIdsVerified: true, snapshots: dirs.length };
}
