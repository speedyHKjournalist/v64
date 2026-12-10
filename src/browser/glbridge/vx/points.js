// Convert each point to a square in framebuffer coordinates after clipping
// its center in Vulkan clip space. VX draws the square in the full target
// viewport, so the original viewport's edges do not crop the point.
(function(global) {
    "use strict";

    const MAX_POINT_SIZE = 64;
    const POINT_GRANULARITY = 1 / 16;
    const pointRasterization = `
struct PointParams {
    draw: vec4u,
    viewport: vec4f,
    extent: vec4f,
}
fn point_corner(i: u32) -> vec2f {
    let corners = array<vec2f, 6>(vec2f(0, 0), vec2f(0, 1), vec2f(1, 1),
                                vec2f(0, 0), vec2f(1, 1), vec2f(1, 0));
    return corners[i];
}
fn point_position(center: vec4f, size: f32, corner: vec2f, params: PointParams) -> vec4f {
    if (!(center.w > 0.0 && all(abs(center.xy) <= vec2f(center.w)) &&
            center.z >= 0.0 && center.z <= center.w)) { return vec4f(2, 2, 2, 1); }
    let pixels = clamp(round(size / ${POINT_GRANULARITY}) * ${POINT_GRANULARITY},
        1.0, ${MAX_POINT_SIZE}.0);
    let window = params.viewport.xy + (0.5 * center.xy / center.w + vec2f(0.5)) * params.viewport.zw;
    let xy = ((window + (corner - vec2f(0.5)) * pixels) / params.extent.xy * 2.0 - vec2f(1.0)) * center.w;
    return vec4f(xy, center.z, center.w);
}
`;

    function pointShader(group, sourceStride, hasCoordinates) {
        const stride = sourceStride + (hasCoordinates ? 2 : 0);
        const coords = hasCoordinates ? `
        output[at + ${sourceStride}u] = bitcast<u32>(corner.x);
        output[at + ${sourceStride + 1}u] = bitcast<u32>(corner.y);` : "";
        return `${pointRasterization}
@group(${group}) @binding(960) var<uniform> params: PointParams;
@group(${group}) @binding(961) var<storage, read> source: array<u32>;
@group(${group}) @binding(962) var<storage, read_write> output: array<u32>;
@compute @workgroup_size(64) fn vx_points(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= params.draw.x) { return; }
    let first = id.x * ${sourceStride}u;
    let center = bitcast<vec4f>(vec4u(source[first], source[first + 1u], source[first + 2u], source[first + 3u]));
    let size = bitcast<f32>(source[first + 4u]);
    for (var vertex = 0u; vertex < 6u; vertex++) {
        let at = (id.x * 6u + vertex) * ${stride}u;
        let corner = point_corner(vertex);
        let position = bitcast<vec4u>(point_position(center, size, corner, params));
        for (var word = 0u; word < 4u; word++) { output[at + word] = position[word]; }
        for (var word = 4u; word < ${sourceStride}u; word++) { output[at + word] = source[first + word]; }
${coords}
    }
}
`;
    }

    const api = { pointRasterization, pointShader };
    global.V86VXPoints = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
