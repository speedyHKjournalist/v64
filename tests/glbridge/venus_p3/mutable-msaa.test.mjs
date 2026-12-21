import assert from "node:assert/strict";
import { test } from "node:test";
import executor from "../../../src/browser/glbridge/vx/vx_executor.js";

function fixture() {
    return Object.assign(Object.create(executor.VXExecutor.prototype), {
        objects: new Map(), transient: [],
        formats: { 50: ["bgra8unorm-srgb", "r", null, 4], 83: ["rg16float", "rf", null, 4],
            98: ["r32uint", "ir", null, 4] },
        device: { features: new Set(), createTexture({ format, size, usage }) {
            assert.equal(size[2], 1);
            return { format, usage, createView(desc) {
                assert.equal(desc.format, format);
                assert.equal(desc.baseArrayLayer, 0);
                return { texture: this };
            } };
        } },
    });
}

test("first array attachment selects the MSAA format for all layers and retires every old plane", () => {
    for(const [from, to] of [[50, 83], [50, 98], [98, 83]]) {
        const vx = fixture();
        vx.createTexture([1, from, 1, 32, 32, 1, 1, 3, 4, 0x10, 0x108]);
        const initial = vx.texture(1);
        const old = initial.layerTextures || initial.rgba32Samples.flat();
        for(const layer of [2, 0, 1]) {
            vx.createView([2 + layer, 1, 1, to, 1, 0, 1, layer, 1]);
            const view = vx.objects.get(2 + layer);
            assert.equal(view.texture.vkformat, to);
            assert.equal(view.texture, vx.texture(1));
            if(to === 98) assert.equal(view.texture.rgba32Samples[layer][0].format, "rgba8uint");
            else assert.equal(view.view.texture, vx.texture(1).layerTextures[layer]);
        }
        assert.deepEqual(vx.transient, old);
        assert.equal(new Set(vx.transient).size, 3);
    }
});
