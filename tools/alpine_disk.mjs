#!/usr/bin/env node
// Build an x86_64 Alpine Virtual system disk with BIOS GRUB and one ext4 partition.
//   node tools/alpine_repo.mjs --set disk
//   node tools/alpine_disk.mjs [output.img]
// Requires QEMU x86_64, qemu-img and bsdtar. Set ALPINE_DISK_CACHE for both
// commands to keep the pinned ISO, DXVK inputs and signed APK repository elsewhere.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { prepare, ROOT, sha256 } from "../tests/lib/alpine_image.mjs";
import { DISK_RUNTIME_PACKAGES, disk_cache } from "./alpine_repo.mjs";

const output = path.resolve(process.argv[2] || path.join(ROOT, "../retro-gaming-site/linux/alpine-virt-3.24-x86_64.img"));
assert.ok(!fs.existsSync(output), "Output already exists: " + output);
const repo = path.join(disk_cache, "disk-repo.tar");
assert.ok(fs.existsSync(repo), "Run node tools/alpine_repo.mjs --set disk first with the same ALPINE_DISK_CACHE");
const { iso, kernel, initrd } = await prepare("x86_64-virt", undefined, disk_cache);

async function pinned(name, url, digest)
{
    const file = path.join(disk_cache, name);
    if(!fs.existsSync(file))
    {
        const response = await fetch(url);
        assert.ok(response.ok, `${url}: HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(sha256(bytes), digest, name);
        fs.writeFileSync(file, bytes);
    }
    assert.equal(sha256(fs.readFileSync(file)), digest, name);
    return file;
}

const dxvk = await pinned("dxvk-2.4.tar.gz", "https://github.com/doitsujin/dxvk/releases/download/v2.4/dxvk-2.4.tar.gz",
    "784eb023fb8da8868aa562c30ef5562989211fc9fda6bc5155d95e28049fccc7");
const license = await pinned("dxvk-2.4-LICENSE", "https://raw.githubusercontent.com/doitsujin/dxvk/v2.4/LICENSE",
    "a5cb1a6ded7d2d7e92d550ba28edd21be2d1d4044662b399887351023e30ce64");

const packages = DISK_RUNTIME_PACKAGES.join(" ");
const install = `
set -ex
mkdir -p /tmp/repo /mnt/system
tar -xf /dev/sdb -C /tmp/repo
printf '%s\n' /tmp/repo/main /tmp/repo/community > /etc/apk/repositories
apk --no-network add e2fsprogs sfdisk
printf 'label: dos\nstart=2048, type=83, bootable\n' | sfdisk /dev/sda
mkfs.ext4 -L alpine-virt /dev/sda1
modprobe ext4
mount -t ext4 /dev/sda1 /mnt/system
KERNELOPTS='console=tty0 console=ttyS0,115200 quiet nokaslr' setup-disk -m sys -k virt -B grub -b /dev/sda /mnt/system
apk --root /mnt/system --no-network --repository /tmp/repo/main --repository /tmp/repo/community add ${packages}
printf '%s\n' https://dl-cdn.alpinelinux.org/alpine/v3.24/main https://dl-cdn.alpinelinux.org/alpine/v3.24/community > /mnt/system/etc/apk/repositories
printf 'alpine\n' > /mnt/system/etc/hostname
chroot /mnt/system passwd -d root
grep -q '^ttyS0:' /mnt/system/etc/inittab || echo 'ttyS0::respawn:/sbin/getty -L ttyS0 115200 vt100' >> /mnt/system/etc/inittab
grep -qx ttyS0 /mnt/system/etc/securetty || echo ttyS0 >> /mnt/system/etc/securetty
chroot /mnt/system rc-update add localmount boot
chroot /mnt/system rc-update add mount-ro shutdown
mkdir -p /mnt/system/opt
tar -xf /dev/sdc -C /mnt/system/opt
mkdir -p /mnt/system/var/lib/v86
apk --root /mnt/system --no-network list --installed | sort > /mnt/system/var/lib/v86/installed-apks.txt
(cd /tmp/repo; sha256sum main/x86_64/APKINDEX.tar.gz community/x86_64/APKINDEX.tar.gz) > /mnt/system/var/lib/v86/apk-indexes.sha256
umount /mnt/system
e2fsck -fn /dev/sda1
echo V86_ALPINE_INSTALLED
poweroff
`;

const boot_check = `
set -ex
test "$(uname -m)" = x86_64
grep -E '^/dev/sda1 / ext4 rw,' /proc/mounts
cat /etc/alpine-release
uname -r
apk info -v linux-virt grub-bios ${packages}
test -r /usr/share/vulkan/icd.d/lvp_icd.x86_64.json
test -r /usr/share/vulkan/icd.d/virtio_icd.x86_64.json
test -x /usr/bin/vkcube
test -r /usr/lib/wine/i386-windows/winevulkan.dll
test -r /usr/lib/wine/x86_64-windows/wow64.dll
for table in /proc/net/tcp /proc/net/tcp6; do
    [ ! -r "$table" ] || awk 'NR > 1 && $4 == "0A" { print; seen=1 } END { exit seen }' "$table"
done
printf '%s\n' 'b2c451064705afa824b6b24e71b7bfa5dccbce92c326665a30482908abd6ec5c  /opt/dxvk-2.4/x32/d3d9.dll' | sha256sum -c
WINEDEBUG=-all wine --version
echo V86_ALPINE_PERSISTENCE > /root/.alpine-disk-check
sync
echo V86_ALPINE_BOOT_OK
poweroff
`;

function drive(file, id, format = "raw", snapshot = false)
{
    return ["-drive", `if=none,id=${id},format=${format},file=${file.replaceAll(",", ",,")}${snapshot ? ",snapshot=on" : ""}`];
}

async function boot(disk, format, script, done, log, extra = [])
{
    const vm = spawn(process.env.QEMU_SYSTEM_X86_64 || "qemu-system-x86_64", ["-machine", "pc", "-cpu", "max", "-m", "1536",
        "-display", "none", "-serial", "stdio", "-monitor", "none", "-nic", "none", "-no-reboot",
        ...drive(disk, "system", format), "-device", "ide-hd,drive=system,bus=ide.0,unit=0", ...extra]);
    let serial = "";
    let exit;
    let error;
    const transcript = fs.openSync(log, "w");
    const record = chunk => { serial += chunk; fs.writeSync(transcript, chunk); };
    vm.on("error", err => { error = err; });
    vm.on("close", (code, signal) => { exit = { code, signal }; });
    vm.stdin.on("error", err => { error = err; });
    vm.stdout.on("data", record);
    vm.stderr.on("data", record);

    const deadline = Date.now() + 10 * 60 * 1000;
    async function wait_for(check, what)
    {
        while(!check())
        {
            if(error) throw error;
            if(exit || Date.now() > deadline) throw new Error(`QEMU ${what}: ${JSON.stringify(exit)}\n${serial.slice(-3000)}`);
            await delay(50);
        }
    }
    try
    {
        const clean = () => serial.replace(/\r/g, "");
        await wait_for(() => /login: ?$/.test(clean()), "login");
        vm.stdin.write("root\n");
        await wait_for(() => /:~# ?(?:\x1b\[[0-9;]*[A-Za-z])*$/.test(clean()), "root shell");
        vm.stdin.write(`sh <<'V86_ALPINE_SCRIPT' || { echo V86_ALPINE_SCRIPT_FAILED=$?; poweroff; }\n${script}\nV86_ALPINE_SCRIPT\n`);
        await wait_for(() => exit, "poweroff");
        assert.equal(exit.code, 0, JSON.stringify(exit));
        assert.ok(clean().split("\n").includes(done), `Missing ${done}\n${serial.slice(-3000)}`);
    }
    finally
    {
        if(!exit) vm.kill();
        vm.stdout.off("data", record);
        vm.stderr.off("data", record);
        fs.closeSync(transcript);
    }
}

fs.mkdirSync(path.dirname(output), { recursive: true });
const temporary = fs.mkdtempSync(path.join(path.dirname(output), ".alpine-build-"));
try
{
    const disk = path.join(temporary, "system.img");
    fs.closeSync(fs.openSync(disk, "wx"));
    fs.truncateSync(disk, 8 * 1024 ** 3);
    const opt = path.join(temporary, "dxvk-2.4");
    fs.mkdirSync(path.join(opt, "x32"), { recursive: true });
    fs.copyFileSync(license, path.join(opt, "LICENSE"));
    fs.writeFileSync(path.join(opt, "x32/d3d9.dll"), execFileSync("bsdtar", ["-xOf", dxvk, "dxvk-2.4/x32/d3d9.dll"], { maxBuffer: 16 << 20 }));
    const payload = path.join(temporary, "payload.tar");
    execFileSync("bsdtar", ["--format", "ustar", "--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "-cf", payload, "-C", temporary, "dxvk-2.4"]);

    console.log("Installing Alpine Virtual from the pinned ISO and cached APK packages");
    await boot(disk, "raw", install, "V86_ALPINE_INSTALLED", path.join(disk_cache, "disk-install.log"), [
        "-kernel", kernel, "-initrd", initrd, "-append", "console=ttyS0,115200 quiet nokaslr modules=loop,squashfs,sd-mod,usb-storage",
        "-cdrom", iso,
        ...drive(repo, "repository", "raw", true), "-device", "ide-hd,drive=repository,bus=ide.0,unit=1",
        ...drive(payload, "payload", "raw", true), "-device", "ide-hd,drive=payload,bus=ide.1,unit=1",
    ]);

    console.log("Checking two BIOS boots from the disk with an isolated writable overlay");
    const overlay = path.join(temporary, "check.qcow2");
    execFileSync("qemu-img", ["create", "-q", "-f", "qcow2", "-F", "raw", "-b", disk, overlay]);
    await boot(overlay, "qcow2", boot_check, "V86_ALPINE_BOOT_OK", path.join(disk_cache, "disk-boot.log"));
    await boot(overlay, "qcow2", "set -e\ngrep -x V86_ALPINE_PERSISTENCE /root/.alpine-disk-check\npoweroff", "V86_ALPINE_PERSISTENCE",
        path.join(disk_cache, "disk-reopen.log"));

    const digest = createHash("sha256");
    for await (const chunk of fs.createReadStream(disk, { highWaterMark: 8 << 20 })) digest.update(chunk);
    fs.linkSync(disk, output);
    console.log(`${digest.digest("hex")}  ${output}`);
}
finally
{
    fs.rmSync(temporary, { recursive: true, force: true });
}
