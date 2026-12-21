// Nearest reconstruction of eight-bit 4:2:0 into a filterable color view.
(function(global) {
    "use strict";

    function conversionShader(planes, model, range, components) {
        const channel = (swizzle, i) => ["0.0", "1.0", "raw.r", "raw.g", "raw.b", "raw.a"][swizzle - 1] || "raw." + "rgba"[i];
        const mapped = components.map(channel).join(", ");
        const coefficients = [[0.2126, 0.0722], [0.299, 0.114], [0.2627, 0.0593]][model - 2];
        const expansion = range ? "vec3f((255.0 * c.r - 128.0) / 224.0, (255.0 * c.g - 16.0) / 219.0, (255.0 * c.b - 128.0) / 224.0)" :
            "c.rgb - vec3f(128.0 / 255.0, 0.0, 128.0 / 255.0)";
        let convert = "return c;";
        if (model === 1) convert = `return vec4f(${expansion}, c.a);`;
        if (coefficients) {
            const [kr, kb] = coefficients;
            const kg = 1 - kr - kb;
            convert = `let e = ${expansion};
    return vec4f(e.g + ${2 * (1 - kr)} * e.r,
        e.g - ${2 * kr * (1 - kr) / kg} * e.r - ${2 * kb * (1 - kb) / kg} * e.b,
        e.g + ${2 * (1 - kb)} * e.b, c.a);`;
        }
        return `
@group(0) @binding(0) var luma: texture_2d<f32>;
@group(0) @binding(1) var cb: texture_2d<f32>;
${planes === 3 ? "@group(0) @binding(2) var cr: texture_2d<f32>;" : ""}
@group(0) @binding(3) var output: texture_storage_2d<rgba16float, write>;
fn convert(raw: vec4f) -> vec4f {
    let c = vec4f(${mapped});
    ${convert}
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
    if (any(id.xy >= textureDimensions(output))) { return; }
    let coordinate = vec2i(id.xy);
    let chroma = coordinate / 2;
    let low = textureLoad(cb, chroma, 0);
    let red = ${planes === 3 ? "textureLoad(cr, chroma, 0).r" : "low.g"};
    let green = textureLoad(luma, coordinate, 0).r;
    textureStore(output, coordinate, convert(vec4f(red, green, low.r, 1.0)));
}
`;
    }

    global.V86VXYcbcr = { conversionShader };
})(typeof globalThis !== "undefined" ? globalThis : this);
