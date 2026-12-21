#!/bin/sh
# Runs inside the installed Alpine x86_64 qualification guest.
set -eu
run=/tmp/dxvk-gt1
mkdir -p "$run/game" "$run/logs" /mnt/3dmark06
echo mount >"$run/phase"
mount -t vfat -o ro /dev/sdb1 /mnt/3dmark06
test -r /mnt/3dmark06/3DMark06.exe
for file in /mnt/3dmark06/*; do ln -s "$file" "$run/game/"; done
cd "$run/game"
modprobe sr_mod
for dll in OpenAL32.dll wrap_oal.dll d3dx9_28.dll; do tar -xOf /dev/sr0 "$dll" >"$dll"; done
printf '%s\n' \
    '1797d150a2e23af4f390f5c33eb598c6f58d0454011d74941f5316add900bbdd  OpenAL32.dll' \
    'a4e46e6d09c4b0966824a2f6628ebf738e813672692a52a0d63d982e1030ef4f  wrap_oal.dll' \
    'f3e391b5f1c1f9637cabf2b812b6f5d65e4776c89d779f506f6b643cc563176d  d3dx9_28.dll' | sha256sum -c
printf '%s\n' 'b2c451064705afa824b6b24e71b7bfa5dccbce92c326665a30482908abd6ec5c  /opt/dxvk-2.4/x32/d3d9.dll' | sha256sum -c
printf '%s\n' 'a8270172b9356e5e4870658a54a2b06ef5545c4c771b0c456aa5d490b0f0a8a3  3DMark06.exe' | sha256sum -c
wine --version

echo weston >"$run/phase"
export XDG_RUNTIME_DIR="$run/xdg"
mkdir -m 700 "$XDG_RUNTIME_DIR"
export LIBSEAT_BACKEND=seatd
seatd -g video >"$run/logs/seatd.log" 2>&1 &
sleep 1
export WAYLAND_DISPLAY=wayland-dxvk
weston --backend=drm --renderer=pixman --shell=desktop --idle-time=0 --continue-without-input \
    --socket="$WAYLAND_DISPLAY" >"$run/logs/weston.log" 2>&1 &
for i in $(seq 30); do
    [ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ] || break
    sleep 1
done
if [ ! -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]; then
    cat "$run/logs/seatd.log" "$run/logs/weston.log"
    exit 1
fi
export VK_DRIVER_FILES="/usr/share/vulkan/icd.d/${1}_icd.x86_64.json"
echo vulkaninfo >"$run/phase"
vulkaninfo --summary

export WINEPREFIX="$run/wine"
export WINEDLLOVERRIDES='d3d9,d3dx9_28=n;mscoree,mshtml='
export WINEDEBUG=err+all,trace+loaddll
export DXVK_LOG_LEVEL=info DXVK_LOG_PATH="$run/logs"
echo registry >"$run/phase"
# UL Solutions publishes this legacy key at https://benchmarks.ul.com/legacy-benchmarks.
WINEDEBUG=err+all wine reg add 'HKLM\Software\Futuremark\3DMark06' /v KeyCode /t REG_SZ \
    /d 3DM06-YKL9-C7R6-73WW-AAPA-VHKW /reg:32 /f
ln -s /opt/dxvk-2.4/x32/d3d9.dll d3d9.dll
echo benchmark >"$run/phase"
timeout "$2" wine ./3DMark06.exe -nosysteminfo &
benchmark_pid=$!
echo select-gt1 >"$run/phase"
WINEDEBUG=-all timeout "$2" wine "$run/ui.exe" &
selector_pid=$!
while kill -0 "$benchmark_pid" 2>/dev/null && kill -0 "$selector_pid" 2>/dev/null; do sleep 1; done
if ! kill -0 "$benchmark_pid" 2>/dev/null; then
    kill "$selector_pid" 2>/dev/null || true
    wait "$benchmark_pid"
    echo "3DMark06 exited before Return to Proxycon was selected"
    exit 1
fi
wait "$selector_pid"
echo render-gt1 >"$run/phase"
WINEDEBUG=-all timeout "$2" wine "$run/ui.exe" save
wait "$benchmark_pid"
