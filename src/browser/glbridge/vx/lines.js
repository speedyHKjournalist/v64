// Expand each covered Bresenham fragment into a pixel-sized quad.
(function(global) {
    "use strict";

    function lineShader(group, stride, varyings, strip, provokingLast, depthClamp = false) {
        const attributes = varyings.flatMap(v => Array.from({ length: v.width }, (_, i) => {
            const word = `${8 + 4 * v.location + i}u`;
            const a = `source[first + ${word}]`, b = `source[second + ${word}]`;
            const value = v.mode === 3 || v.kind !== "f" ? provokingLast ? b : a :
                `bitcast<u32>(mix(bitcast<f32>(${a}), bitcast<f32>(${b}), ${v.mode === 2 ? "linear_t" : "perspective_t"}))`;
            return `        output[at + ${word}] = ${value};`;
        })).join("\n");
        return `
struct Params {
    draw: vec4u,
    viewport: vec4f,
    extent: vec4f,
}
@group(${group}) @binding(960) var<uniform> params: Params;
@group(${group}) @binding(961) var<storage, read> source: array<u32>;
@group(${group}) @binding(962) var<storage, read_write> output: array<u32>;

fn position(at: u32) -> vec4f {
    return bitcast<vec4f>(vec4u(source[at], source[at + 1u], source[at + 2u], source[at + 3u]));
}

fn clip(a: vec4f, b: vec4f) -> vec2f {
    let distances_a = array<f32, 6>(a.w + a.x, a.w - a.x, a.w + a.y, a.w - a.y, a.z, a.w - a.z);
    let distances_b = array<f32, 6>(b.w + b.x, b.w - b.x, b.w + b.y, b.w - b.y, b.z, b.w - b.z);
    var bounds = vec2f(0, 1);
    for (var i = 0u; i < ${depthClamp ? 4 : 6}u; i++) {
        let da = distances_a[i];
        let db = distances_b[i];
        if (da < 0.0 && db < 0.0) { return vec2f(1, 0); }
        if (da < 0.0) { bounds.x = max(bounds.x, da / (da - db)); }
        if (db < 0.0) { bounds.y = min(bounds.y, da / (da - db)); }
    }
    return bounds;
}

fn diamond(a: vec2f, b: vec2f, center: vec2f) -> bool {
    let shift = vec2f(0.000244140625, 0.00000762939453125);
    let u = a - center - shift;
    let v = b - center - shift;
    let start = vec2f(u.x + u.y, u.x - u.y);
    let end = vec2f(v.x + v.y, v.x - v.y);
    if (all(abs(end) < vec2f(0.5))) { return false; }
    let delta = end - start;
    var bounds = vec2f(0, 1);
    for (var i = 0u; i < 2u; i++) {
        if (delta[i] == 0.0) {
            if (abs(start[i]) >= 0.5) { return false; }
        } else {
            let t = (vec2f(-0.5, 0.5) - start[i]) / delta[i];
            bounds = vec2f(max(bounds.x, min(t.x, t.y)), min(bounds.y, max(t.x, t.y)));
        }
    }
    return bounds.x < bounds.y;
}

@compute @workgroup_size(64) fn vx_lines(@builtin(global_invocation_id) id: vec3u) {
    let columns = u32(params.extent.z);
    if (id.x >= columns || id.y >= params.draw.x) { return; }
    let segment = id.y % params.draw.z;
    let instance = id.y / params.draw.z;
    let first = (instance * params.draw.y + segment * ${strip ? 1 : 2}u) * ${stride}u;
    let second = first + ${stride}u;
    let original_a = position(first);
    let original_b = position(second);
    let bounds = clip(original_a, original_b);
    let a = mix(original_a, original_b, bounds.x);
    let b = mix(original_a, original_b, bounds.y);
    var pixel = vec2f(-1);
    var perspective_t = 0f;
    var linear_t = 0f;
    var inv_w = 1f;
    var ndc_z = 0f;
    if (${strip ? "source[first + 6u] == 0u && source[second + 6u] == 0u && " : ""}bounds.x < bounds.y && min(a.w, b.w) > 0.0) {
        let window_a = params.viewport.xy + (0.5 * a.xy / a.w + vec2f(0.5)) * params.viewport.zw;
        let window_b = params.viewport.xy + (0.5 * b.xy / b.w + vec2f(0.5)) * params.viewport.zw;
        let d = window_b - window_a;
        let x_major = abs(d.x) >= abs(d.y);
        let major = f32(id.x) + 0.5;
        let axes = select(d.yx, d, x_major);
        let start = select(window_a.yx, window_a, x_major);
        if (axes.x != 0.0 && major >= min(start.x, start.x + axes.x) - 0.5 && major <= max(start.x, start.x + axes.x) + 0.5) {
            let cross = floor(start.y + (major - start.x) * axes.y / axes.x) + 0.5;
            for (var row = -1; row <= 1; row++) {
                let coords = vec2f(major, cross + f32(row));
                let center = select(coords.yx, coords, x_major);
                if (all(center >= vec2f(0)) && all(center < params.extent.xy) && diamond(window_a, window_b, center)) {
                    pixel = floor(center);
                    let t = dot(center - window_a, d) / dot(d, d);
                    let left = (1.0 - t) / a.w;
                    let right = t / b.w;
                    inv_w = left + right;
                    perspective_t = (left * bounds.x + right * bounds.y) / inv_w;
                    linear_t = select(t, perspective_t * original_b.w * inv_w, original_a.w * original_b.w > 0.0);
                    let depth = mix(a.z / a.w, b.z / b.w, t);
                    ndc_z = ${depthClamp ? "clamp(depth, 0.0, 1.0)" : "depth"};
                    break;
                }
            }
        }
    }
    let corners = array<vec2f, 6>(vec2f(0, 0), vec2f(0, 1), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(1, 0));
    for (var vertex = 0u; vertex < 6u; vertex++) {
        let at = ((id.y * columns + id.x) * 6u + vertex) * ${stride}u;
        var p = vec4f(2, 2, 2, 1);
        if (pixel.x >= 0.0 && inv_w > 0.0) {
            let xy = (pixel + corners[vertex]) / params.extent.xy * 2.0 - vec2f(1);
            p = vec4f(xy, ndc_z, 1.0) / inv_w;
        }
        let bits = bitcast<vec4u>(p);
        for (var word = 0u; word < 4u; word++) { output[at + word] = bits[word]; }
${attributes}
    }
}
`;
    }

    global.V86VXLines = { lineShader };
})(typeof globalThis !== "undefined" ? globalThis : this);
