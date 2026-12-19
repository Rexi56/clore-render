/**
 * JS Script Animator Runtime for Alight Motion Effects (<script lang="js">).
 * Provides AM.simplexNoise, AM.triangle, AM.log, element state, env, and params.
 */

// 3D & 2D Simplex Noise (Stefan Gustavson / standard seeded permutation table)
const PERM = new Uint8Array(512);
const PERM_MOD12 = new Uint8Array(512);
(() => {
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    let seed = 1337;
    for (let i = 255; i > 0; i--) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const j = seed % (i + 1);
        const tmp = p[i];
        p[i] = p[j];
        p[j] = tmp;
    }
    for (let i = 0; i < 512; i++) {
        PERM[i] = p[i & 255];
        PERM_MOD12[i] = PERM[i] % 12;
    }
})();

const GRAD3 = [
    [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
    [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
    [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1]
];

const F2 = 0.5 * (Math.sqrt(3.0) - 1.0);
const G2 = (3.0 - Math.sqrt(3.0)) / 6.0;
const F3 = 1.0 / 3.0;
const G3 = 1.0 / 6.0;

function simplex2D(xin, yin) {
    let n0 = 0, n1 = 0, n2 = 0;
    const s = (xin + yin) * F2;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const t = (i + j) * G2;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const i1 = x0 > y0 ? 1 : 0;
    const j1 = x0 > y0 ? 0 : 1;
    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1.0 + 2.0 * G2;
    const y2 = y0 - 1.0 + 2.0 * G2;
    const ii = i & 255;
    const jj = j & 255;
    const gi0 = PERM_MOD12[ii + PERM[jj]];
    const gi1 = PERM_MOD12[ii + i1 + PERM[jj + j1]];
    const gi2 = PERM_MOD12[ii + 1 + PERM[jj + 1]];

    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 >= 0) {
        t0 *= t0;
        n0 = t0 * t0 * (GRAD3[gi0][0] * x0 + GRAD3[gi0][1] * y0);
    }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 >= 0) {
        t1 *= t1;
        n1 = t1 * t1 * (GRAD3[gi1][0] * x1 + GRAD3[gi1][1] * y1);
    }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 >= 0) {
        t2 *= t2;
        n2 = t2 * t2 * (GRAD3[gi2][0] * x2 + GRAD3[gi2][1] * y2);
    }
    return 70.0 * (n0 + n1 + n2);
}

function simplex3D(xin, yin, zin) {
    let n0 = 0, n1 = 0, n2 = 0, n3 = 0;
    const s = (xin + yin + zin) * F3;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const k = Math.floor(zin + s);
    const t = (i + j + k) * G3;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const z0 = zin - (k - t);

    let i1, j1, k1, i2, j2, k2;
    if (x0 >= y0) {
        if (y0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
        else if (x0 >= z0) { i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1; }
        else { i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1; }
    } else {
        if (y0 < z0) { i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1; }
        else if (x0 < z0) { i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1; }
        else { i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0; }
    }

    const x1 = x0 - i1 + G3;
    const y1 = y0 - j1 + G3;
    const z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2.0 * G3;
    const y2 = y0 - j2 + 2.0 * G3;
    const z2 = z0 - k2 + 2.0 * G3;
    const x3 = x0 - 1.0 + 3.0 * G3;
    const y3 = y0 - 1.0 + 3.0 * G3;
    const z3 = z0 - 1.0 + 3.0 * G3;

    const ii = i & 255;
    const jj = j & 255;
    const kk = k & 255;
    const gi0 = PERM_MOD12[ii + PERM[jj + PERM[kk]]];
    const gi1 = PERM_MOD12[ii + i1 + PERM[jj + j1 + PERM[kk + k1]]];
    const gi2 = PERM_MOD12[ii + i2 + PERM[jj + j2 + PERM[kk + k2]]];
    const gi3 = PERM_MOD12[ii + 1 + PERM[jj + 1 + PERM[kk + 1]]];

    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (t0 >= 0) {
        t0 *= t0;
        const g = GRAD3[gi0];
        n0 = t0 * t0 * (g[0] * x0 + g[1] * y0 + g[2] * z0);
    }
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (t1 >= 0) {
        t1 *= t1;
        const g = GRAD3[gi1];
        n1 = t1 * t1 * (g[0] * x1 + g[1] * y1 + g[2] * z1);
    }
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (t2 >= 0) {
        t2 *= t2;
        const g = GRAD3[gi2];
        n2 = t2 * t2 * (g[0] * x2 + g[1] * y2 + g[2] * z2);
    }
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (t3 >= 0) {
        t3 *= t3;
        const g = GRAD3[gi3];
        n3 = t3 * t3 * (g[0] * x3 + g[1] * y3 + g[2] * z3);
    }
    return 32.0 * (n0 + n1 + n2 + n3);
}

function simplexNoise(x = 0, y = 0, z) {
    const nx = Number.isFinite(x) ? x : 0;
    const ny = Number.isFinite(y) ? y : 0;
    if (z === undefined) return simplex2D(nx, ny);
    return simplex3D(nx, ny, Number.isFinite(z) ? z : 0);
}

/** Triangle wave in [-1, 1] with period 1.0, phase-aligned with sin(2*PI*x). */
function triangle(x) {
    if (!Number.isFinite(x)) return 0;
    const f = ((x % 1) + 1) % 1;
    if (f < 0.25) return 4 * f;
    if (f < 0.75) return 2 - 4 * f;
    return 4 * f - 4;
}

export function createElementState(text = '') {
    return {
        transform: {
            location: { x: 0, y: 0, z: 0 },
            scale: { x: 1, y: 1 },
            angle: 0
        },
        alpha: 1.0,
        text: text || '',
        shaderGroups: null
    };
}

export function buildScriptEnv(elapsedSeconds, fps = 60, duration = 4.0) {
    const absTime = Math.max(0, Number(elapsedSeconds) || 0);
    const dur = Math.max(0.001, Number(duration) || 4.0);
    return {
        time: (absTime % dur) / dur,
        duration: dur,
        frame: Math.round(absTime * fps),
        fps,
        absTime,
        inTime: 0,
        editMode: '',
        selected: false,
        velocity: { x: 0, y: 0 },
        scaleVelocity: 0,
        angularVelocity: 0
    };
}

export function buildScriptParams(effect, paramValues, elapsedSeconds = null) {
    const out = {};
    if (!effect || !effect.params) return out;
    for (const param of effect.params) {
        if (param.type === 'texture') continue;
        const v = paramValues[param.id] !== undefined ? paramValues[param.id] : param.defaultValue;
        if (param.type === 'point') {
            const arr = Array.isArray(v) ? v : [0, 0];
            out[param.id] = { x: arr[0] || 0, y: arr[1] || 0 };
        } else if (param.type === 'xyz') {
            const arr = Array.isArray(v) ? v : [0, 0, 0];
            out[param.id] = { x: arr[0] || 0, y: arr[1] || 0, z: arr[2] || 0 };
        } else if (param.type === 'color') {
            const arr = Array.isArray(v) ? v : [1, 1, 1, 1];
            out[param.id] = {
                r: arr[0] ?? 1,
                g: arr[1] ?? 1,
                b: arr[2] ?? 1,
                a: arr[3] ?? 1
            };
        } else if (param.type === 'switch') {
            out[param.id] = !!v;
        } else {
            let scalar = Array.isArray(v) ? v[0] : v;
            if (elapsedSeconds !== null && (param.valueType === 'hz' || param.valueType === 'rpm')) {
                const factor = param.valueType === 'rpm' ? 6.0 : 1.0;
                scalar = (Number(scalar) || 0) * factor * elapsedSeconds;
            }
            out[param.id] = scalar;
        }
    }
    return out;
}

export function createScriptAnimator(effect, log = () => {}) {
    const code = effect && effect.script && effect.script.code;
    if (!code) return null;

    const AM = {
        log: (m) => log(`[SCRIPT] ${m}`),
        simplexNoise,
        triangle
    };

    try {
        const factory = new Function(
            'AM',
            `"use strict";\n${code}\nreturn typeof animate === "function" ? animate : null;`
        );
        const animateFn = factory(AM);
        if (typeof animateFn !== 'function') {
            throw new Error(`Script pada efek ${effect.id || effect.filename} tidak mendefinisikan animate()`);
        }
        return {
            animate: (env, el, params) => animateFn(env, el, params, params)
        };
    } catch (e) {
        throw new Error(`Gagal kompilasi script ${effect.id || effect.filename}: ${e.message}`);
    }
}
