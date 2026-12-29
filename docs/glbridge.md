# Graphics proxy quick start

## 1. What is the graphics proxy?

A custom virtio device (`v86gl`) receives the graphics commands of the Windows
guest's driver and passes them to a renderer in the browser, which uses WebGPU.
Neither is part of v86 itself: both are in the graphics bundle
`build/glbridge/libv86-webgpu.js` (`make glbridge`), and v86 hosts the device
through its `virtio_devices` API
(see [custom-virtio-devices.md](custom-virtio-devices.md)).

- [`src/browser/glbridge/v86gl_device.js`](../src/browser/glbridge/v86gl_device.js):
  the device, next to the CPU (the page, or the CPU worker)
- [`src/browser/glbridge/graphics_proxy.js`](../src/browser/glbridge/graphics_proxy.js):
  the renderer's side, with the hooks v86 calls around saves and restores

Load the bundle after `libv86.js` and turn the proxy on:

```html
<script src="libv86.js"></script>
<script src="libv86-webgpu.js"></script>
```

```js
new V86({
    screen_container: document.getElementById("screen_container"),
    graphics_adapter: "bochs_vga",   // the display hardware; required
    graphics_proxy: true,            // or options, e.g. { onError }
    // ...
});
```

In `index.html` or `debug.html`, enable **Enable graphics proxy (WebGPU)**.

With `cpu_worker: true` the device runs in the CPU worker, which loads it from
`v86gl-device.js` beside `libv86-webgpu.js` (`make glbridge` builds both;
deploy them together, or pass `graphics_proxy: { workerScript }`). Across the
worker boundary at most 8 batches (32 MiB) are in flight; the guest waits for
the renderer beyond that.

Desktop GL's state, validation, errors, object identities, display lists,
selection/feedback and shader compiler/link metadata belong to `GLShadow`
beside the CPU. They do not require a synchronous page-renderer answer. The
page owns GPU resources and rendering; pixel reads, visibility and backend
shader validation complete through bounded asynchronous replies. Both CPU
modes use the same 257-record protocol. The GLSL 1.10/1.20 checker is
`glslang.wasm`; deploy it beside both graphics bundles together with the
manifest's workers and `vx_naga.wasm`.

The guest DLL owns WGL/thread/context rules, client pointers and encoding.
Large uploads are split into bounded chunks. It does not synthesize a successful
query after transport failure or replay an ambiguously accepted command.

The private virtio feature bit 1 (`D3D_OWNER_ARENAS`) gives DirectX processes
independent 16 MiB arenas. With that feature negotiated, the last word of the
24-byte REGISTER/SUBMIT/UNREGISTER request is a stable nonzero owner token.
Each positive owner accepts one D9WG envelope per submission. Physical ranges
must not overlap. Owner zero keeps the existing OpenGL-compatible arena and
request layout; drivers negotiating only bit 0 continue to work unchanged.
Repeated registration of the same positive owner/range is idempotent.

A write-back generation belongs to a physical arena lease, separately from the
stable owner token. Queue reset revokes all write leases while retaining logical
owners and GPU sessions. UNREGISTER still retires an owner after such a reset,
even if it has not registered again. Device snapshot v4 saves both the active
arenas and logical owners, regenerates write leases on restore, and reads the
older v2/v3 single-arena states. Malformed/overlapping restored arenas are
rejected before replacing live leases.

## 2. Get the driver and DLLs

Sources and binaries are in
[retro-gaming-site/glbridge](https://github.com/speedyHKjournalist/retro-gaming-site/tree/main/glbridge):

- `v86gl_driver/v86gl.sys` (the sole driver binary; it uses the virtio transport)
- `openglproxy/opengl32.dll`
- `ddrawproxy/ddraw.dll`
- `d3d8proxy/d3d8.dll`
- `d3d9proxy/d3d9.dll`

## 3. Install the driver in Windows 2000/XP

Copy `v86gl.sys` to `C:\WINDOWS\system32\drivers`. When updating, close the game and run
`sc stop v86gl` before replacing the file.

Run these commands as Administrator:

```bat
sc create v86gl type= kernel start= demand binPath= C:\WINDOWS\system32\drivers\v86gl.sys

sc qc v86gl
sc start v86gl
```

The DirectX runtime first requests the optional MAP_D3D_BUFFER IOCTL (0x808),
falling back to the existing MAP_BUFFER only when the driver reports an
unsupported operation. Busy/allocation errors stay visible. The updated driver
shares one DirectX arena per process and gives legacy OpenGL its own owner-zero
arena. File objects hold mapping references; CLEANUP releases the last one and
CLOSE finishes idempotent file-context cleanup. A process-exit notification revokes user
mappings before address-space deletion, including when a duplicated device
handle remains in another process. Foreign cleanup attaches to the original
live process before unmapping.

Driver builds require Clang for the small i686 SEH mapping boundary, plus the
existing MinGW tools. The resulting driver imports only HAL/ntoskrnl, including
XP's `_except_handler3`. A user-mapping allocation exception returns an ordinary
allocation failure; the following map can retry. `d3d_multi_owner_xp.mjs` builds
and loads the current driver/DLLs in RAM sector overlays and tests concurrent
owners, process kill, surviving duplicated handles and foreign final cleanup;
`--map-exception` adds an allocation exception to that same SEH boundary.

The current build scripts target XP; Windows 2000 compatibility is unverified.

## 4. Install the graphics DLLs

Copy the DLLs needed by the game into the same folder as its `.exe`:
`opengl32.dll` for OpenGL, `ddraw.dll` for DirectDraw, `d3d8.dll` for Direct3D 8,
or `d3d9.dll` for Direct3D 9.

Keep Windows' system `opengl32.dll` and its dllcache copy intact. F6's local
deployment verifies their hashes and installs only the driver and application
copies. File size cannot identify this release: the old gl4es Cube DLL and the
new proxy both happen to be 145408 bytes. Use the deployment SHA256 and guest
probe, as recorded in `retro-gaming-site/tests/acceptance/deployments/opengl-webgpu-F6.json`.

## 5. Build the driver and DLLs

Install the 32-bit MinGW-w64 toolchain (`i686-w64-mingw32-gcc`, `objdump`, and
`windres`), including its DDK headers and kernel import libraries.
From the `retro-gaming-site` repository root, run:

```sh
sh glbridge/v86gl_driver/build.sh
sh glbridge/openglproxy/build.sh
sh glbridge/ddrawproxy/build.sh
sh glbridge/d3d8proxy/build.sh
sh glbridge/d3d9proxy/build.sh
```


## 6. Tested games and applications

The following games and applications have been tested with the graphics proxy:

- **OpenGL:** GLView 2.6.0, Warcraft III (OpenGL mode), Cube 2 Sauerbraten,
  Tremulous GPP1 (Quake 3 engine), and the D3D8 textured cube through guest
  WineD3D 1.7.52. The [C–G acceptance record](opengl-webgpu-acceptance.md)
  describes both CPU modes, full-VM cold restore, process switching, paired
  timings, the two GLView shader corrections and the test-only ATCS flare map.
- **DirectDraw:** 3DMark 99 MAX, Diablo II.
- **Direct3D 7:** 3DMark 2000.
- **Direct3D 8:** 3DMark 2001 SE, MapleStory v083.
- **Direct3D 9:** 3DMark06, KartRider, Warcraft III, Grand Theft Auto: San Andreas, Need for Speed: Most Wanted (2005).

### Direct3D 9 game checks on XP

Use the sibling `retro-gaming-site` checkout with the current guest proxy,
`windowsxp/windowsxp_multidisk_C_4G.img` and the selected `game/*.img`.
The runner serves the disks read-only. Changes to the driver, app-local DLL,
game settings and saves live in the VM's RAM overlay.

```sh
make build/libv86.js build/cpu-worker.js build/v86.wasm glbridge
node tools/d3d_guest_review.mjs
node tests/glbridge/d3d_game_browser_runner.mjs oblivion
# Or run this separately for The Sands of Time
node tests/glbridge/d3d_game_browser_runner.mjs sandoftime
```

Both checks wait for manual input via Chrome DevTools. The runner writes its
local debugging endpoint to `build/d3d-review/game-<name>/control.json`.

- **Oblivion** uses `D9WG_DISABLE_GHOSTING=1` to keep XP from covering the
  fullscreen intro and taking focus. The test sets `bDoHighDynamicRange=0`
  under `[BlurShaderHDR]` in the player's Oblivion.ini. The game's default
  enables HDR while its 533-shader package lacks the HDR programs, leaving
  only the HUD visible. Start a new game, create a character and check that
  the prison cell is visible and responds to movement.
- **Prince of Persia: The Sands of Time** requires `PrinceOfPersia.exe`.
  Choose Yes at the unsupported adapter warning. Create a profile and start
  a new game. Walk through the doorway and check movement in the courtyard.

Call `captureD9WG()` on the test page once the playable scene is visible.
It samples 32 presents, stops the VM and checks the back buffer. Menus and
movies can also pass the pixel check, so verify the scene before capture.
The resulting journal can take several GiB. Remove the generated game
directory after reviewing the results.

## 7. Save and restore graphics state

`save_state()` and `save_state_stream(write)` store the graphics checkpoint as
the `v86gl` device's host state in v11. The emulator pauses the guest, drains
accepted submissions and readbacks, and waits for the GPU. `restore_state()`,
`restore_state_stream(source)`, and `initial_state` all use the same validation
and reconstruction path. GPU resources are staged before guest RAM changes.
A restore rejected during graphics preflight keeps the current state and run
status. A failure during installation leaves the CPU stopped. Audio pauses
during the operation and resumes with the restored SB16 sampling rate.

The `v86gl-resources` checkpoint contains the live GL and D3D object graphs and
the contents of their GPU resources, including mip levels, layers, depth and
stencil, and individual multisample values. Typed views keep their backing
storage and resource references keep their identity. D3D8 and DirectDraw
share the D9WG executor with D3D9 and retain their own session and handle
namespaces. Cached shader translations and GPU bindings are rebuilt as
needed. Unfinished occlusion queries continue from their accumulated value.
GPU results require compatible WebGPU formats and features on the destination.
GLSL programs are rebuilt from preprocessed sources while uniform values and
locations survive. The GL CPU shadow and its frozen capabilities travel with
the virtio device state. Save waits for any retained IOCTL that still needs a
GPU result.

The compositor's last presented pixels are saved separately from unfinished
back buffers. Restore shows the saved image when the guest's window was visible.
Historical Draw, Present, and guest DMA responses are never executed. A desktop
with no live proxy owner or resources keeps an empty proxy slot, and its base
display adapter supplies the desktop.
`graphics_checkpoint_browser_test.html` checks the presented and unpresented
pixels separately and issues new drawing and query commands after restoration.

The stream uses v11 records. GPU readbacks use bounded slices and the proxy
archive stores byte parts instead of one contiguous checkpoint. The CPU Worker
exchanges those parts as immutable Blobs. `save_state_stream(write)` waits for
each output chunk before producing the next. The ArrayBuffer API collects the
entire output. The worker and in-page loaders accept a File or Blob for
`initial_state`.

Older archives containing independent GL resources and no command history
remain readable. A legacy archive with only control barriers restores as an
empty proxy. Loading a snapshot that depends on a VGS2 or embedded command
journal reports that the game must be booted from its original disks and saved
again. The legacy `v86gl_pci.js` device slot is still recognized during preflight.

Set `graphics_proxy: { recordGraphicsJournal: true }` for diagnostic captures.
This recording is separate from VM checkpoints. Browser builds compress
diagnostic pages in `graphics_journal_worker.js`; `make glbridge` builds it
alongside `libv86-webgpu.js`. `graphicsJournalMemoryBytes` controls its RAM
cache budget (default 64 MiB). Pages beyond that budget can spill temporarily
to IndexedDB.

## Display

The guest desktop and the graphics proxy share one canvas. A WebGPU compositor
(`src/browser/glbridge/webgpu_compositor.js`) takes over the screen canvas:
the VGA/SVGA picture is one texture, and each OpenGL, Direct3D 8 and Direct3D 9
output (and each extra D3D9 swap chain) is a window layer placed where the
guest reports its window, clipped to its visible part. A window that is
hidden, minimised, or entirely covered by other windows (`D9WG_WINDOW_OCCLUDED`)
is not drawn, so a video or dialog the game shows in another window is visible;
one covered in part -- a message box, the Alt+Tab switcher -- is drawn only
where it shows (`D9WG_WINDOW_REGION`). Every proxy reports this (OpenGL through
the `WINDOW_STATE` control record), from WinEvent hooks rather than only on
Present, and being covered holds across Presents until the guest reports the
window uncovered.
If WebGPU cannot start, the screen falls back to a 2D canvas without the proxy.
Screenshots (`screen_make_screenshot`) read the composed picture. There is no
separate overlay canvas any more; see `docs/display-design.md`.

A canvas keeps the first kind of context it hands out. When the screen canvas
already went to the other kind -- an earlier emulator in the same container
drew on it in 2D or WebGPU, or WebGPU took it and then failed to start -- the
screen replaces it with a fresh copy (same attributes, same place). Listeners
the page attached to the old element do not move with it.

Regression checks:

```sh
make test-glbridge
node tools/gl_behavior_coverage.cjs
node tools/gen_gl_coverage.cjs
node tests/glbridge/mutations.mjs --audit
make glbridge-gpu-tests
make display-browser-tests
node tests/glbridge/gl_multipass_browser_runner.js graphics_checkpoint_browser_test.html
node tests/glbridge/gl_multipass_browser_runner.js graphics_vga_browser_test.html
node tests/glbridge/gl_multipass_browser_runner.js graphics_journal_perf_test.html
```

The browser test checks actual GPU pixels for all four APIs after restoring in
both the same and a new emulator instance, including unfinished D3D8 drawing.
