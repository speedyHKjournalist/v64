// Clip captured Vulkan vertices in homogeneous coordinates before emitting
// point or line primitives. The retained fields match the fragment inputs.
(function(global) {
    "use strict";

    function polygonShader({ group, stride, varyings, triangle, points, largePoints, pointCoords, cull, front }) {
        const draw = largePoints ? "params.draw" : "params";
        const targetStride = stride + (pointCoords ? 2 : 0);
        const verticesPerCorner = largePoints ? 6 : points ? 1 : 2;
        const wordOffsets = v => Array.from({ length: v.width }, (_, i) => 4 + 4 * v.location + i);
        const flatWords = varyings.filter(v => v.mode === 3).flatMap(wordOffsets);
        const flat = flatWords.map(word => `        vertex.words[${word}] = provoking.words[${word}];`).join("\n");
        const smooth = varyings.filter(v => v.mode !== 3).flatMap(v => wordOffsets(v).map(word =>
            `    r.words[${word}] = bitcast<u32>(mix(bitcast<f32>(a.words[${word}]), bitcast<f32>(b.words[${word}]), ${v.mode === 2 ? "screen_t" : "t"}));`)).join("\n");
        const screen = varyings.some(v => v.mode === 2) ? "    let screen_t = select(t, t * p1.w / r.position.w, r.position.w > 0.0);" : "";
        const orientation = cull ? `
    if (n >= 3u) {
        var area = 0.0;
        for (var i = 0u; i < n; i++) {
            let p = a[i].position.xy / a[i].position.w;
            let q = a[(i + 1u) % n].position.xy / a[(i + 1u) % n].position.w;
            area += p.x * q.y - q.x * p.y;
        }
        let window_area = select(-area, area, ${draw}.w != 0u);
        let facing = window_area ${front ? "<" : ">"} 0.0;
        if ((select(2u, 1u, facing) & ${cull}u) != 0u) { n = 0u; }
    }` : "";
        const maxVertices = 9 * verticesPerCorner;
        const emit = largePoints ? `
            let corner = point_corner(i % 6u);
            var vertex = a[i / 6u];
            vertex.position = point_position(vertex.position, bitcast<f32>(vertex.words[0]), corner, params);
            write_vertex(at, vertex);${pointCoords ? `
            output[at + ${stride}u] = bitcast<u32>(corner.x);
            output[at + ${stride + 1}u] = bitcast<u32>(corner.y);` : ""}` :
            `            write_vertex(at, a[${points ? "i" : "(i / 2u + (i & 1u)) % n"}]);`;
        // The three input vertices can gain at most one vertex per clip plane.
        return `
${largePoints ? global.V86VXPoints.pointRasterization : ""}
struct Vertex { position: vec4f, words: array<u32, ${stride - 4}> }
@group(${group}) @binding(960) var<uniform> params: ${largePoints ? "PointParams" : "vec4u"};
@group(${group}) @binding(961) var<storage, read> source: array<u32>;
@group(${group}) @binding(962) var<storage, read_write> output: array<u32>;

fn load_vertex(vertex: u32) -> Vertex {
    let at = vertex * ${stride}u;
    var v: Vertex;
    v.position = bitcast<vec4f>(vec4u(source[at], source[at + 1u], source[at + 2u], source[at + 3u]));
    for (var i = 0u; i < ${stride - 4}u; i++) { v.words[i] = source[at + 4u + i]; }
    return v;
}
fn write_vertex(at: u32, v: Vertex) {
    let bits = bitcast<vec4u>(v.position);
    for (var i = 0u; i < 4u; i++) { output[at + i] = bits[i]; }
    for (var i = 0u; i < ${stride - 4}u; i++) { output[at + 4u + i] = v.words[i]; }
}
fn plane_distance(p: vec4f, plane: u32) -> f32 {
    switch plane {
        case 0u: { return p.x + p.w; }
        case 1u: { return p.w - p.x; }
        case 2u: { return p.y + p.w; }
        case 3u: { return p.w - p.y; }
        case 4u: { return p.z; }
        default: { return p.w - p.z; }
    }
}
fn intersect(a: Vertex, b: Vertex, d0: f32, d1: f32, plane: u32) -> Vertex {
    let scale = max(max(abs(d0), abs(d1)), 1e-30);
    let t = (d0 / scale) / (d0 / scale - d1 / scale);
    let p1 = b.position;
    var r = a;
    r.position = mix(a.position, p1, t);
${largePoints ? "    r.words[0] = bitcast<u32>(mix(bitcast<f32>(a.words[0]), bitcast<f32>(b.words[0]), t));" : ""}
${screen}
${smooth}
    switch plane {
        case 0u: { r.position.x = -r.position.w; }
        case 1u: { r.position.x = r.position.w; }
        case 2u: { r.position.y = -r.position.w; }
        case 3u: { r.position.y = r.position.w; }
        case 4u: { r.position.z = 0.0; }
        default: { r.position.z = r.position.w; }
    }
    return r;
}
@compute @workgroup_size(64) fn vx_polygon(@builtin(global_invocation_id) id: vec3u) {
    if (id.x >= ${draw}.x) { return; }
    let prim = id.x % ${draw}.z;
    let first = (id.x / ${draw}.z) * ${draw}.y;
    let indices = (${triangle} + vec3u(first));
    let provoking = load_vertex(indices.x);
    var a: array<Vertex, 9>;
    var b: array<Vertex, 9>;
    for (var i = 0u; i < 3u; i++) {
        var vertex = load_vertex(indices[i]);
${flat}
        a[i] = vertex;
    }
    var n = 3u;
    for (var plane = 0u; plane < 6u; plane++) {
        if (n == 0u) { break; }
        var next = 0u;
        var previous = a[n - 1u];
        var d0 = plane_distance(previous.position, plane);
        for (var i = 0u; i < n; i++) {
            let current = a[i];
            let d1 = plane_distance(current.position, plane);
            if ((d0 < 0.0 && d1 > 0.0) || (d0 > 0.0 && d1 < 0.0)) {
                b[next] = intersect(previous, current, d0, d1, plane);
                next++;
            }
            if (d1 >= 0.0) { b[next] = current; next++; }
            previous = current;
            d0 = d1;
        }
        n = next;
        for (var i = 0u; i < n; i++) { a[i] = b[i]; }
    }
    var valid = 0u;
    for (var i = 0u; i < n; i++) {
        if (a[i].position.w > 0.0) { a[valid] = a[i]; valid++; }
    }
    n = valid;
${orientation}
    let base = id.x * ${targetStride * maxVertices}u;
    let count = select(0u, n * ${verticesPerCorner}u, n >= 3u);
    for (var i = 0u; i < ${maxVertices}u; i++) {
        let at = base + i * ${targetStride}u;
        if (i < count) {
${emit}
        } else {
            output[at] = 0x40000000u;
            output[at + 1u] = 0x40000000u;
            output[at + 2u] = 0x40000000u;
            output[at + 3u] = 0x3f800000u;
        }
    }
}`;
    }

    const api = { polygonShader };
    global.V86VXPolygon = api;
    if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
