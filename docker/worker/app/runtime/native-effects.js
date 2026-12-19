/**
 * Fallback shader & JS script implementations for Alight Motion effects that
 * run natively in the mobile app and ship without inline GLSL/JS in XML.
 */

const REPEAT_COMMON_GLSL = `
vec2 l2s(vec2 v) {
    return (vec4(v, 0.0, 1.0) * acLayerToScreen).xy;
}

float acHash11(float p) {
    p = fract(p * 0.1031);
    p *= p + 33.33;
    p *= p + p;
    return fract(p);
}

vec2 acHash21(float p) {
    vec3 p3 = fract(vec3(p) * vec3(0.1031, 0.1030, 0.0973));
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.xx + p3.yz) * p3.zy);
}

float rangeWeight(int idx, int n, float startP, float endP, float phaseP, float easeInP, float easeOutP, float overlapP, int shapeP, bool invertP, bool randP, float seedP) {
    float fn = max(1.0, float(n - 1));
    float t = n > 1 ? float(idx) / fn : 0.0;
    if (randP) {
        t = acHash11(float(idx) * 13.37 + seedP * 97.13 + 1.0);
    }
    float span = max(0.001, endP - startP);
    float width = span * (1.0 + max(0.0, overlapP) * 0.25);
    float u = fract((t - startP - phaseP) / max(0.001, width));
    // Keep non-wrapping ramp within [start, end] when within bounds
    float rawU = (t - phaseP - startP) / span;
    u = clamp(rawU, 0.0, 1.0);
    if (shapeP == 1) {
        u = (rawU >= 0.0 && rawU <= 1.0) ? 1.0 : 0.0;
    } else if (shapeP == 2) {
        u = u * u * (3.0 - 2.0 * u);
    } else if (shapeP == 3) {
        u = 1.0 - abs(2.0 * u - 1.0);
    }
    if (easeInP > 0.01) u = pow(u, 1.0 + easeInP * 2.0);
    else if (easeInP < -0.01) u = 1.0 - pow(1.0 - u, 1.0 - easeInP * 2.0);
    if (easeOutP > 0.01) u = 1.0 - pow(1.0 - u, 1.0 + easeOutP * 2.0);
    if (invertP) u = 1.0 - u;
    return clamp(u, 0.0, 1.0);
}

vec4 sampleCopy(vec2 st, vec2 deltaUv, float angleDeg, float sc, float al, vec4 tint, float tintMix, bool altTint, int idx) {
    if (sc <= 0.005 || al <= 0.001) return vec4(0.0);
    float aspect = acLayerSize.x / max(1.0, acLayerSize.y);
    float minPx = min(acLayerSize.x, acLayerSize.y);
    float drawSc = minPx > 0.0 ? max(sc, 2.0 / max(1.0, minPx)) : sc;
    float subDim = sc < drawSc ? (sc / drawSc) * (sc / drawSc) : 1.0;
    vec2 p = st - deltaUv - 0.5;
    p.x *= aspect;
    float rad = -angleDeg * 0.0174533;
    float cs = cos(rad);
    float sn = sin(rad);
    p = mat2(cs, -sn, sn, cs) * p;
    p /= max(0.001, drawSc);
    p.x /= aspect;
    p += 0.5;
    float inside = step(0.0, p.x) * step(p.x, 1.0) * step(0.0, p.y) * step(p.y, 1.0);
    vec2 suv = l2s(p);
    float sInside = step(0.0, suv.x) * step(suv.x, 1.0) * step(0.0, suv.y) * step(suv.y, 1.0);
    vec4 c = texture2DCv(inputImg.texture, suv) * inside * sInside;
    float m = clamp(tintMix, 0.0, 1.0);
    if (altTint && (idx - 2 * (idx / 2)) == 1) m = 0.0;
    if (m > 0.001 && c.a > 0.001) {
        vec3 baseRgb = c.rgb / c.a;
        vec3 mixedRgb = mix(baseRgb, tint.rgb, m);
        c.rgb = mixedRgb * c.a;
    }
    return c * clamp(al, 0.0, 1.0) * subDim;
}
`;

const SHADERS = {
    'com.alightcreative.effects.repeat': {
        precision: 'high',
        code: `
vec2 l2s(vec2 v) {
    return (vec4(v, 0.0, 1.0) * acLayerToScreen).xy;
}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) {
        gl_FragColor = vec4(0.0);
        return;
    }
    float aspect = acLayerSize.x / max(1.0, acLayerSize.y);
    vec4 acc = vec4(0.0);
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        float fi = float(i);
        vec2 deltaUv = (offset * fi * acSceneScale) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        float sc = pow(max(0.001, scale), fi);
        float al = pow(clamp(alpha, 0.0, 1.0), fi);
        float rad = -(angle * fi) * 0.0174533;
        vec2 p = st - deltaUv - 0.5;
        p.x *= aspect;
        float cs = cos(rad);
        float sn = sin(rad);
        p = mat2(cs, -sn, sn, cs) * p;
        p /= sc;
        p.x /= aspect;
        p += 0.5;
        float inside = step(0.0, p.x) * step(p.x, 1.0) * step(0.0, p.y) * step(p.y, 1.0);
        vec2 suv = l2s(p);
        float sInside = step(0.0, suv.x) * step(suv.x, 1.0) * step(0.0, suv.y) * step(suv.y, 1.0);
        vec4 c = texture2DCv(inputImg.texture, suv) * inside * sInside * al;
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.repeat.line': {
        precision: 'high',
        code: `${REPEAT_COMMON_GLSL}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) { gl_FragColor = vec4(0.0); return; }
    vec4 acc = vec4(0.0);
    float denom = max(1.0, float(n - 1));
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        float frac = (n > 1) ? (float(i) / denom - 0.5) : 0.0;
        float w = rangeWeight(i, n, start, end, phase, easeIn, easeOut, overlap, shape, invert, randomOrder, seed);
        vec2 basePos = position * frac;
        vec2 totalOffs = ((basePos + offset * w) * acSceneScale) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        float ang = angle * w;
        float sc = mix(1.0, scale, w);
        float al = mix(1.0, alpha, w);
        vec4 c = sampleCopy(st, totalOffs, ang, sc, al, fillColor, blend * 0.5 * w, colorAltCopies, i);
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.repeat.grid': {
        precision: 'high',
        code: `${REPEAT_COMMON_GLSL}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) { gl_FragColor = vec4(0.0); return; }
    int cols = int(ceil(sqrt(float(n))));
    int rows = int(ceil(float(n) / max(1.0, float(cols))));
    vec4 acc = vec4(0.0);
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        int row = i / cols;
        int col = i - row * cols;
        float fx = cols > 1 ? float(col) / float(cols - 1) - 0.5 : 0.0;
        float fy = rows > 1 ? float(row) / float(rows - 1) - 0.5 : 0.0;
        float stag = ((row - 2 * (row / 2)) == 1) ? stagger : 0.0;
        float w = rangeWeight(i, n, start, end, phase, easeIn, easeOut, overlap, shape, invert, randomOrder, seed);
        vec2 basePos = vec2(position.x * fx + stag, position.y * fy);
        vec2 totalOffs = ((basePos + offset * w) * acSceneScale) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        vec4 c = sampleCopy(st, totalOffs, angle * w, mix(1.0, scale, w), mix(1.0, alpha, w), fillColor, blend * 0.5 * w, colorAltCopies, i);
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.repeat.radial': {
        precision: 'high',
        code: `${REPEAT_COMMON_GLSL}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) { gl_FragColor = vec4(0.0); return; }
    vec4 acc = vec4(0.0);
    float denom = max(1.0, float(n));
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        float deg = startAngle + (sweep / denom) * float(i);
        float rad = deg * 0.0174533;
        vec2 circlePos = vec2(cos(rad), sin(rad)) * radius;
        float w = rangeWeight(i, n, start, end, phase, easeIn, easeOut, overlap, shape, invert, randomOrder, seed);
        vec2 totalOffs = ((circlePos + offset * w) * acSceneScale) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        float ang = orientation + deg + angle * w;
        float sc = baseScale * mix(1.0, scale, w);
        vec4 c = sampleCopy(st, totalOffs, ang, sc, mix(1.0, alpha, w), fillColor, blend * 0.5 * w, colorAltCopies, i);
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.repeat.scatter': {
        precision: 'high',
        code: `${REPEAT_COMMON_GLSL}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) { gl_FragColor = vec4(0.0); return; }
    vec4 acc = vec4(0.0);
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        vec2 h = acHash21(float(i) * 19.19 + scatterSeed * 131.7 + floor(evolution) * 0.13);
        vec2 h2 = acHash21(float(i) * 19.19 + scatterSeed * 131.7 + (floor(evolution) + 1.0) * 0.13);
        vec2 rnd = mix(h, h2, fract(evolution));
        float a = rnd.x * 6.2831853;
        float r = sqrt(rnd.y) * radius;
        vec2 scatterPos = vec2(cos(a), sin(a)) * r;
        float w = rangeWeight(i, n, start, end, phase, easeIn, easeOut, overlap, shape, invert, randomOrder, seed);
        vec2 totalOffs = ((scatterPos + offset * w) * acSceneScale) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        vec4 c = sampleCopy(st, totalOffs, angle * w, mix(1.0, scale, w), mix(1.0, alpha, w), fillColor, blend * 0.5 * w, colorAltCopies, i);
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.repeat.path': {
        precision: 'high',
        code: `${REPEAT_COMMON_GLSL}
void main() {
    vec2 st = acLayerNorm;
    int n = int(clamp(count, 0.0, 80.0));
    if (n <= 0) { gl_FragColor = vec4(0.0); return; }
    vec4 acc = vec4(0.0);
    float denom = max(1.0, float(n - 1));
    for (int i = 0; i < 80; i++) {
        if (i >= n) break;
        float p = mix(startPos, endPos, n > 1 ? float(i) / denom : 0.0) + pathPhase;
        float rad = p * 6.2831853;
        vec2 pathPos = vec2(cos(rad), sin(rad)) * (acLayerSize * 0.35);
        float w = rangeWeight(i, n, start, end, phase, easeIn, easeOut, overlap, shape, invert, randomOrder, seed);
        vec2 totalOffs = (pathPos + (offset * w * acSceneScale)) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
        float ang = (tangent ? p * 360.0 : 0.0) + angle * w;
        vec4 c = sampleCopy(st, totalOffs, ang, mix(1.0, scale, w), mix(1.0, alpha, w), fillColor, blend * 0.5 * w, colorAltCopies, i);
        acc = acc + c * (1.0 - acc.a);
    }
    gl_FragColor = acc;
}`
    },

    'com.alightcreative.effects.drawing.progress': {
        precision: 'medium',
        code: `
void main() {
    // Trim stroke sepanjang path ditangani langsung saat rasterisasi vektor di scene-renderer.js.
    gl_FragColor = texture2DCv(inputImg.texture, acScreenNorm);
}`
    },

    'com.alightcreative.effects.drawing.strokecolor': {
        precision: 'medium',
        code: `
void main() {
    vec4 tex = texture2DCv(inputImg.texture, acScreenNorm);
    gl_FragColor = vec4(color.rgb * tex.a, tex.a * color.a);
}`
    },

    'com.alightcreative.effects.drawing.stroketaper': {
        precision: 'high',
        code: `
void main() {
    vec2 st = acLayerNorm;
    float s = clamp(start, 0.0, 1.0);
    float e = clamp(end, 0.0, 1.0);
    float tIn = s > 0.001 ? smoothstep(0.0, s, st.x) : 1.0;
    float tOut = e < 0.999 ? (1.0 - smoothstep(e, 1.0, st.x)) : 1.0;
    float taper = mix(1.0, tIn * tOut, clamp(squeeze / 100.0 + 0.5, 0.0, 1.0));
    float yOffs = (st.y - 0.5) / max(0.05, taper) + 0.5;
    float inside = step(0.0, yOffs) * step(yOffs, 1.0);
    vec2 suv = (vec4(st.x, yOffs, 0.0, 1.0) * acLayerToScreen).xy;
    gl_FragColor = texture2DCv(inputImg.texture, suv) * inside;
}`
    },

    'com.alightcreative.effects.textspacing': {
        precision: 'high',
        code: `
void main() {
    vec2 st = acLayerNorm - 0.5;
    st.x /= max(0.25, 1.0 + letterspacing);
    st.y /= max(0.25, linespacing);
    st += 0.5;
    float inside = step(0.0, st.x) * step(st.x, 1.0) * step(0.0, st.y) * step(st.y, 1.0);
    vec2 suv = (vec4(st, 0.0, 1.0) * acLayerToScreen).xy;
    gl_FragColor = texture2DCv(inputImg.texture, suv) * inside;
}`
    },

    'com.alightcreative.effects.texttransform': {
        precision: 'high',
        code: `
float acHash(float p) {
    p = fract(p * 0.1031); p *= p + 33.33; p *= p + p; return fract(p);
}
void main() {
    vec2 st = acLayerNorm;
    int cells = component == 2 ? 4 : (component == 3 ? 3 : 8);
    float fCells = float(cells);
    float idx = floor(st.x * fCells);
    float t = idx / max(1.0, fCells - 1.0);
    if (randomOrder) t = acHash(idx * 17.3 + seed * 51.7 + 1.0);
    float lo = start + phase;
    float hi = end + phase;
    float span = max(0.001, hi - lo);
    float inSpan = step(lo, t) * step(t, hi);
    float pos = clamp((t - lo) / span, 0.0, 1.0);
    float ov = clamp(overlap, 0.0, 1.0) * 0.5;
    float u = 0.0;
    if (shape == 0) {
        u = ov > 0.001
            ? smoothstep(lo - ov, lo + ov, t) * (1.0 - smoothstep(hi - ov, hi + ov, t))
            : inSpan;
    } else if (shape == 1) {
        u = inSpan * sin(pos * 3.14159265);
    } else {
        u = inSpan * (1.0 - abs(2.0 * pos - 1.0));
    }
    if (easeIn > 0.01) u = pow(u, 1.0 + easeIn * 1.5);
    else if (easeIn < -0.01) u = 1.0 - pow(1.0 - u, 1.0 - easeIn * 1.5);
    if (easeOut > 0.01 && shape != 0) u = 1.0 - pow(1.0 - u, 1.0 + easeOut * 1.5);

    vec2 pivot = anchor == 1 ? vec2((idx + 0.5) / fCells, 0.5) : vec2(0.5);
    vec2 p = st - pivot - (offset * u) / max(acLayerSize, vec2(1.0)) * vec2(1.0, -1.0);
    float aspect = acLayerSize.x / max(1.0, acLayerSize.y);
    p.x *= aspect;
    float rad = -(angle * u) * 0.0174533;
    float cs = cos(rad); float sn = sin(rad);
    p = mat2(cs, -sn, sn, cs) * p;
    float sc = max(0.05, 1.0 + scale * u);
    p.x /= max(0.05, sc * (1.0 + stretch * u));
    p.y /= sc;
    p.x /= aspect;
    p += pivot;
    float inside = step(0.0, p.x) * step(p.x, 1.0) * step(0.0, p.y) * step(p.y, 1.0);
    vec2 suv = (vec4(p, 0.0, 1.0) * acLayerToScreen).xy;
    vec4 tex = texture2DCv(inputImg.texture, suv) * inside;
    if (useFillColor && tex.a > 0.001) {
        vec3 rgb = mix(tex.rgb / tex.a, fillColor.rgb, u);
        tex.rgb = rgb * tex.a;
    }
    gl_FragColor = tex * clamp(1.0 + alpha * u, 0.0, 1.0);
}`
    },

    'com.alightcreative.effect.morphpath': {
        precision: 'high',
        code: `
void main() {
    vec2 st = acLayerNorm - 0.5;
    float p = clamp(progress, 0.0, 1.0);
    float r = length(st);
    float a = atan(st.y, st.x);
    float wave = 1.0 + 0.15 * sin(a * 4.0 + p * 6.2831853) * p;
    st *= wave;
    st += 0.5;
    float inside = step(0.0, st.x) * step(st.x, 1.0) * step(0.0, st.y) * step(st.y, 1.0);
    vec2 suv = (vec4(st, 0.0, 1.0) * acLayerToScreen).xy;
    gl_FragColor = texture2DCv(inputImg.texture, suv) * inside;
}`
    },

    'com.alightcreative.effect.growparts': {
        precision: 'high',
        code: `
void main() {
    vec2 st = acLayerNorm;
    float p = clamp(progress, 0.0, 1.0);
    if (p <= 0.001) {
        gl_FragColor = texture2DCv(inputImg.texture, acScreenNorm);
        return;
    }
    float cells = max(1.0, float(depth));
    vec2 cid = floor(st * cells);
    vec2 center = (cid + 0.5) / cells;
    vec2 local = (st - center) / max(0.01, p) + center;
    float inside = step(cid.x / cells, local.x) * step(local.x, (cid.x + 1.0) / cells)
                 * step(cid.y / cells, local.y) * step(local.y, (cid.y + 1.0) / cells);
    vec2 suv = (vec4(local, 0.0, 1.0) * acLayerToScreen).xy;
    gl_FragColor = texture2DCv(inputImg.texture, suv) * inside;
}`
    },

    'com.alightcreative.effects.repeat.echokf': {
        precision: 'medium',
        code: `
void main() {
    gl_FragColor = texture2DCv(inputImg.texture, acScreenNorm);
}`
    }
};

const SCRIPTS = {
    'com.alightcreative.effect.movealongpath': `
function animate(env, el, p) {
    var rad = p.progress * Math.PI * 2.0;
    var r = 120.0 + (p.inset || 0);
    el.transform.location.x += Math.cos(rad) * r + (p.offset ? p.offset.x : 0);
    el.transform.location.y += Math.sin(rad) * r + (p.offset ? p.offset.y : 0);
    if (p.tangent) el.transform.angle += (p.progress * 360.0) + (p.angle || 0);
    else el.transform.angle += (p.angle || 0);
    return el;
}`,
    'com.alightcreative.effect.movealongpath2': null,
    'com.alightcreative.effect.movealongpath3': null,

    'com.alightcreative.effect.shakeparts': `
function animate(env, el, p) {
    var evo = (p.evolution || 0) + env.absTime;
    el.transform.location.x += AM.simplexNoise(evo, 17.3) * (p.magnitude || 0);
    el.transform.location.y += AM.simplexNoise(evo + 101.7, 53.9) * (p.magnitude || 0);
    return el;
}`,

    'com.alightcreative.effects.parenthelper': `
function animate(env, el, p) {
    if (p.autoRotate == 1) {
        el.transform.angle += (el.transform.location.x * 0.1) + (p.radiusAdjust || 0);
    } else if (p.autoRotate == 2) {
        el.transform.angle += (el.transform.location.y * 0.1) + (p.radiusAdjust || 0);
    }
    return el;
}`,

    'com.alightcreative.effects.timequant': `
function animate(env, el, p) {
    return el;
}`
};
SCRIPTS['com.alightcreative.effect.movealongpath2'] = SCRIPTS['com.alightcreative.effect.movealongpath'];
SCRIPTS['com.alightcreative.effect.movealongpath3'] = SCRIPTS['com.alightcreative.effect.movealongpath'];

function ensureInputTextureParam(effect) {
    const hasTex = (effect.params || []).some((p) => p.type === 'texture');
    if (hasTex) return;
    effect.params.unshift({
        type: 'texture',
        id: 'inputImg',
        label: 'inputImg',
        srcType: 'content',
        downsample: 1,
        defaultValue: 0,
        min: null,
        max: null,
        step: 0.01,
        valueType: null,
        choices: []
    });
}

export function applyNativeEffectFallback(effect) {
    if (!effect) return false;
    const id = effect.id || '';
    const shaderDef = SHADERS[id] || null;
    const scriptCode = SCRIPTS[id] || null;

    if (shaderDef) {
        ensureInputTextureParam(effect);
        const frag = {
            type: 'fragment',
            group: '0',
            precision: shaderDef.precision || 'high',
            code: shaderDef.code.trim()
        };
        effect.shaders = [frag];
        effect.shader = frag;
    }

    if (scriptCode) {
        effect.script = {
            lang: 'js',
            external: null,
            code: scriptCode.trim()
        };
    }

    return Boolean(effect.shader || (effect.script && effect.script.code));
}
