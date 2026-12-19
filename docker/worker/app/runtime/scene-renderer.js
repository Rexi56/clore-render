/**
 * WebGL renderer for Alight Motion scenes (preset/project XML).
 *
 * Each layer is rasterized on a 2D canvas with its transform baked in (full
 * composition size), pushed through its effect chain using FBO ping-pong, and
 * finally composited onto the scene framebuffer. Effects run in screen space
 * (acScreenNorm = v_texCoord); effects that sample the layers below them
 * (`lift`, blend effects) get the accumulated scene texture bound to `comp`.
 */
import {
    buildFragmentShaderSource,
    buildVertexShaderSource,
    getUniformNames
} from './gl-runtime.js';
import { createScriptAnimator, createElementState } from './script-runtime.js';
import { evalChannelInto, evalScalar } from './scene-parser.js';

const IDENTITY_MAT3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

/**
 * AM menyimpan `property name="size"` sebagai SETENGAH bentang layer (half-extent),
 * jadi bentang penuh = 2 x size. Dibuktikan dari preset: layer foto 540x960 +
 * scale 0.6667 -> 2*540*0.6667 = 720 = lebar comp; layer video 480.567x480.567
 * + scale (0.749, 1.332) -> 720x1280 = penuh frame. Karena itu x2 selalu dipakai
 * (heuristik lama "size ~ setengah frame" gagal di project dynamicResolution
 * yang comp-nya 720x1280 tapi export-nya 1080x1920).
 */
function detectSizeScale(scene) {
    return 2;
}
const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/**
 * Matriks 2D gaya canvas [a,b,c,d,e,f]:
 *   x' = a*x + c*y + e,  y' = b*x + d*y + f
 * Hasil = A * B, jadi titik dikenai B dulu lalu A - sama seperti CTM canvas
 * (CTM_baru = CTM_lama * node saat ctx.translate/rotate/scale dipanggil).
 */
function mat2x3MulInto(out, A, B) {
    const r0 = A[0] * B[0] + A[2] * B[1];
    const r1 = A[1] * B[0] + A[3] * B[1];
    const r2 = A[0] * B[2] + A[2] * B[3];
    const r3 = A[1] * B[2] + A[3] * B[3];
    const r4 = A[0] * B[4] + A[2] * B[5] + A[4];
    const r5 = A[1] * B[4] + A[3] * B[5] + A[5];
    out[0] = r0; out[1] = r1; out[2] = r2; out[3] = r3; out[4] = r4; out[5] = r5;
}

const CONTENT_PX = [1, 1];
const MAT_ACC = new Float64Array([1, 0, 0, 1, 0, 0]);
const MAT_NODE = new Float64Array(6);

/**
 * Isi ruang koordinat layer untuk uniform shader.
 *
 * Alight Motion memberi efek dua ruang: acScreenNorm (0..1 di seluruh layar)
 * dengan tekstur input juga di ruang layar, dan acLayerNorm (0..1 di kotak
 * konten layer) dengan acLayerToScreen yang memetakan layer -> layar. Banyak
 * efek geometris (tiles, mirror, bend, polar, kaleidoscope, outline, ...)
 * memakai acLayerNorm lalu memetakannya balik lewat acLayerToScreen/l2s(),
 * jadi keduanya harus nyata, bukan identitas.
 *
 * @param m matriks canvas px [a,b,c,d,e,f] dari koordinat lokal layer (origin di
 *          pusat konten, sumbu y ke bawah) ke piksel kanvas.
 * @param w,h ukuran konten layer di kanvas (px)
 * @param W,H ukuran target render (px)
 */
function buildLayerSpace(out, m, w, h, W, H) {
    const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5];

    // n (0..1 konten, y ke atas) -> uv layar (y ke atas).
    // p = ((n.x-0.5)*w, (0.5-n.y)*h) lalu dipetakan matriks kanvas, dan
    // canvasY -> uv.y = 1 - canvasY/H.
    const A00 = (a * w) / W;
    const A10 = (-c * h) / W;
    const A20 = (-a * w / 2 + c * h / 2 + e) / W;
    const A01 = (-b * w) / H;
    const A11 = (d * h) / H;
    const A21 = 1 - (-b * w / 2 + d * h / 2 + f) / H;

    // Semua shader AM memakai konvensi VEKTOR-BARIS: `vec4(v,0.,1.) * acLayerToScreen`.
    // Di GLSL, `v * M` menghitung out.j = dot(v, M[j]) (M[j] = KOLOM ke-j), jadi
    // elemen M[kolom j][baris i] harus berisi koefisien v_i untuk output j.
    // Akibatnya matriksnya disimpan TRANSPOSE dari susunan matematisnya, dan
    // translasi ada di indeks 3 dan 7 (bukan 12/13). Salah susun di sini bikin
    // acLayerNorm kehilangan translasi -> efek tile/mirror/flip jadi bergaris.
    let ts = out.toScreen;
    ts[0] = A00; ts[1] = A10; ts[2] = 0; ts[3] = A20;
    ts[4] = A01; ts[5] = A11; ts[6] = 0; ts[7] = A21;
    ts[8] = 0;   ts[9] = 0;   ts[10] = 1; ts[11] = 0;
    ts[12] = 0;  ts[13] = 0;  ts[14] = 0; ts[15] = 1;

    let det = A00 * A11 - A10 * A01;
    if (Math.abs(det) < 1e-12) det = det < 0 ? -1e-12 : 1e-12;
    const S00 = A11 / det, S01 = -A01 / det;
    const S10 = -A10 / det, S11 = A00 / det;

    let tl = out.toLayer;
    tl[0] = S00; tl[1] = S10; tl[2] = 0; tl[3] = -(S00 * A20 + S10 * A21);
    tl[4] = S01; tl[5] = S11; tl[6] = 0; tl[7] = -(S01 * A20 + S11 * A21);
    tl[8] = 0;   tl[9] = 0;   tl[10] = 1; tl[11] = 0;
    tl[12] = 0;  tl[13] = 0;  tl[14] = 0; tl[15] = 1;

    // acLayerSize: ukuran konten layer (tanpa skala transform) dalam px kanvas.
    // Efek seperti stripes / checker / s3d-extrude memakai acLayerSize untuk
    // rasio aspek & frekuensi pola, sedangkan transform skala ada di acLayerToScreen.
    out.sizePx[0] = w;
    out.sizePx[1] = h;
    // Ukuran & pusat layer di ruang ter-normalisasi layar.
    out.sizeNorm[0] = Math.hypot(A00, A01);
    out.sizeNorm[1] = Math.hypot(A10, A11);
    // acLayerCenter dipakai AM sesudah acScreenNorm dibalik jadi y-ke-bawah
    // (mis. blocknoise/checker: acScreenNorm.y -> 1-acScreenNorm.y), jadi satuannya
    // piksel layar y-ke-bawah = f, bukan H-f.
    out.centerPx[0] = e;
    out.centerPx[1] = f;
    out.centerNorm[0] = e / W;
    out.centerNorm[1] = 1 - f / H;
    out.valid = true;
}

/** Warna 0..1 -> string rgba, tanpa alokasi array per frame. */
function cssColor(c) {
    const r = Math.round(Math.max(0, Math.min(1, c[0] || 0)) * 255);
    const g = Math.round(Math.max(0, Math.min(1, c[1] || 0)) * 255);
    const b = Math.round(Math.max(0, Math.min(1, c[2] || 0)) * 255);
    const a = c[3] === undefined ? 1 : Math.max(0, Math.min(1, c[3]));
    return `rgba(${r},${g},${b},${a.toFixed(3)})`;
}

// Mode blend AM -> faktor (src, dst). Angkanya sama dengan konstanta WebGL
// standar; dipakai tabel konstan supaya tidak membuat array baru tiap frame.
const BLEND_FACTORS = {
    normal: [770, 771],          // SRC_ALPHA, ONE_MINUS_SRC_ALPHA
    add: [770, 1],               // SRC_ALPHA, ONE
    plus: [770, 1],
    'linear-dodge': [770, 1],
    screen: [1, 769],            // ONE, ONE_MINUS_SRC_COLOR
    multiply: [774, 771],        // DST_COLOR, ONE_MINUS_SRC_ALPHA
    mask: [0, 770],              // ZERO, SRC_ALPHA (mengisi alpha scene dengan bentuk layer mask)
    'mask-fill': [770, 771],
    'mask-exclude': [0, 771],     // ZERO, ONE_MINUS_SRC_ALPHA (memotong alpha)
    exclude: [0, 771],
    'dst-in': [0, 770],
    'dst-out': [0, 771]
};

const GLSL_TYPE_FOR_PARAM = {
    spinner: 'float',
    slider: 'float',
    float: 'float',
    switch: 'bool',
    selector: 'int',
    point: 'vec2',
    xyz: 'vec3',
    'hue-disc': 'vec3',
    color: 'vec4',
    orient: 'mat4'
};

export class SceneRenderer {
    constructor(canvas, logCallback = console.log, options = {}) {
        this.canvas = canvas;
        this.log = logCallback;
        // Semua pass menggambar quad full-screen, jadi MSAA (antialias), depth,
        // dan stencil tidak ada gunanya dan bikin framebuffer default lebih berat.
        const attrs = {
            alpha: options.opaque === true ? false : true,
            antialias: false,
            depth: false,
            stencil: false,
            preserveDrawingBuffer: false,
            powerPreference: 'high-performance'
        };
        this.gl2 = canvas.getContext('webgl2', attrs) || null;
        this.gl = this.gl2 || canvas.getContext('webgl', attrs);
        if (!this.gl) throw new Error('WebGL tidak didukung di browser ini.');
        this.webglVersion = this.gl2 ? 2 : 1;
        this.log(`[WEBGL] Backend: WebGL${this.webglVersion} (GLSL ES ${this.webglVersion >= 2 ? '3.00' : '1.00'})`);

        this.scene = null;
        this.images = new Map();
        this.videos = new Map();
        this.programs = new Map();
        this.failedEffects = new Set();
        this.targets = new Map();

        this.effectsEnabled = true;
        this._plans = new WeakMap();
        this._paramScratch = [0, 0, 0, 0];
        this._sizeScratch = [0, 0];
        this._matScratch = new Float32Array(16);
        this._texSlots = { input: null, comp: null };
        this._layerSpace = {
            toScreen: new Float32Array(16),
            toLayer: new Float32Array(16),
            sizePx: [0, 0], sizeNorm: [0, 0],
            centerPx: [0, 0], centerNorm: [0, 0],
            valid: false
        };
        this.mediaScale = 1;
        this.sizeScale = 2;
        this.autoSizeScale = 2;
        this.workHeight = 480;
        this.workWidth = 270;
        this.baseWidth = 270;
        this.baseHeight = 480;
        this.timeMs = 0;
        this.stats = { layers: 0, passes: 0 };

        this.raster = document.createElement('canvas');
        this.rasterCtx = this.raster.getContext('2d');

        this._initGL();
    }

    // ---------------------------------------------------------------- GL setup

    _initGL() {
        const gl = this.gl;
        this.positionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);

        this.texCoordBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);

        this.placeholderTexture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.placeholderTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([30, 30, 40, 255]));
        this._texParams();

        this.blitProgram = this._program(this._plainVertex(), this._plainFragment());
        this.blitUniforms = this._uniforms(this.blitProgram);
        this.blitAttribs = this._attribs(this.blitProgram);
    }

    _plainVertex() {
        return this.webglVersion >= 2
            ? `#version 300 es
precision highp float;
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;
uniform mat3 u_transform;
void main() {
    vec3 pos = u_transform * vec3(a_position, 1.0);
    gl_Position = vec4(pos.xy, 0.0, 1.0);
    v_texCoord = a_texCoord;
}
`
            : `precision highp float;
attribute vec2 a_position;
attribute vec2 a_texCoord;
varying vec2 v_texCoord;
uniform mat3 u_transform;
void main() {
    vec3 pos = u_transform * vec3(a_position, 1.0);
    gl_Position = vec4(pos.xy, 0.0, 1.0);
    v_texCoord = a_texCoord;
}
`;
    }

    _plainFragment() {
        return this.webglVersion >= 2
            ? `#version 300 es
precision highp float;
in vec2 v_texCoord;
out vec4 acFragColor;
uniform sampler2D u_image;
uniform float u_alpha;
void main() {
    vec4 c = texture(u_image, v_texCoord);
    acFragColor = vec4(c.rgb, c.a * u_alpha);
}
`
            : `precision highp float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_alpha;
void main() {
    vec4 c = texture2D(u_image, v_texCoord);
    gl_FragColor = vec4(c.rgb, c.a * u_alpha);
}
`;
    }

    _texParams() {
        const gl = this.gl;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }

    _shader(type, source) {
        const gl = this.gl;
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const info = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            throw new Error(info.split('\n')[0]);
        }
        return shader;
    }

    _program(vsSource, fsSource) {
        const gl = this.gl;
        const vs = this._shader(gl.VERTEX_SHADER, vsSource);
        const fs = this._shader(gl.FRAGMENT_SHADER, fsSource);
        const program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(program);
            gl.deleteProgram(program);
            throw new Error(info.split('\n')[0]);
        }
        return program;
    }

    _uniforms(program) {
        const gl = this.gl;
        const out = {};
        const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < count; i++) {
            const info = gl.getActiveUniform(program, i);
            if (info) out[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(program, info.name);
        }
        return out;
    }

    _attribs(program) {
        const gl = this.gl;
        return {
            a_position: gl.getAttribLocation(program, 'a_position'),
            a_texCoord: gl.getAttribLocation(program, 'a_texCoord')
        };
    }

    _bindQuad(attribs) {
        const gl = this.gl;
        if (attribs.a_position >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
            gl.enableVertexAttribArray(attribs.a_position);
            gl.vertexAttribPointer(attribs.a_position, 2, gl.FLOAT, false, 0, 0);
        }
        if (attribs.a_texCoord >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, this.texCoordBuffer);
            gl.enableVertexAttribArray(attribs.a_texCoord);
            gl.vertexAttribPointer(attribs.a_texCoord, 2, gl.FLOAT, false, 0, 0);
        }
    }

    /** FBO + texture pair of a given size (cached per size). */
    _targetsFor(w, h, prefix = '') {
        const key = prefix + w + 'x' + h;
        let entry = this.targets.get(key);
        if (entry) return entry;
        const gl = this.gl;
        const make = () => {
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            this._texParams();
            const fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            return { tex, fbo };
        };
        entry = { make, w, h, a: make(), b: make() };
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        this.targets.set(key, entry);
        return entry;
    }

    // ------------------------------------------------------------ state setup

    setScene(scene) {
        this.scene = scene;
        this.autoSizeScale = detectSizeScale(scene);
        this.sizeScale = this.autoSizeScale;
        this.log(`[SCENE] Satuan ukuran layer: x${this.sizeScale}${this.sizeScale === 2 ? ' (AM menyimpan size dalam satuan proxy 1/2)' : ''}`);
        this.setResolution(this.workHeight);
    }

    setResolution(height) {
        this.workHeight = Math.max(180, Math.round(height));
        this.workWidth = this.scene
            ? Math.max(2, Math.round((this.scene.width / this.scene.height) * this.workHeight))
            : this.workHeight;
        this.canvas.width = this.workWidth;
        this.canvas.height = this.workHeight;
        this.raster.width = this.workWidth;
        this.raster.height = this.workHeight;
        this.baseWidth = this.workWidth;
        this.baseHeight = this.workHeight;
        this.log(`[SCENE] Resolusi render: ${this.workWidth}x${this.workHeight}`);
    }

    setImages(map) {
        this.images = map;
    }

    setVideos(map) {
        this.videos = map || new Map();
    }

    _videoTargetSec(layer, localSeconds, vid) {
        const dur = vid && Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
        let sec = ((layer.inTime || 0) / 1000) + Math.max(0, localSeconds) * (layer.speed || 1);
        if (dur > 0) sec = ((sec % dur) + dur) % dur;
        return Math.max(0, sec);
    }

    /** Seeks all fillVideo elements needed at `timeMs` (used on scrub & export). */
    async prepareVideos(timeMs) {
        if (!this.scene || !this.videos || !this.videos.size) return;
        const tasks = [];
        const collect = (sc, localMs) => {
            for (const layer of sc.layers || []) {
                if (layer._hidden || layer.hidden) continue;
                const lt = sc === this.scene ? this._quantizeLayerTime(layer, localMs) : localMs;
                const u = this._layerU(layer, lt);
                if (u === null) continue;
                const localSec = (lt - layer.startTime) / 1000;
                if (layer.fillVideo && !layer.fillImage) {
                    const vid = this.videos.get(layer.fillVideo);
                    if (vid && vid.readyState >= 1) {
                        if (!vid.paused) try { vid.pause(); } catch {}
                        const target = this._videoTargetSec(layer, localSec, vid);
                        if (Math.abs(vid.currentTime - target) > 0.015) {
                            tasks.push(new Promise((resolve) => {
                                let done = false;
                                const finish = () => {
                                    if (done) return;
                                    done = true;
                                    vid.removeEventListener('seeked', finish);
                                    vid.removeEventListener('error', finish);
                                    resolve();
                                };
                                vid.addEventListener('seeked', finish, { once: true });
                                vid.addEventListener('error', finish, { once: true });
                                setTimeout(finish, 200);
                                try { vid.currentTime = target; } catch { finish(); }
                            }));
                        }
                    }
                }
                if (layer.tag === 'embedScene' && layer.scene) {
                    const span = (layer.endTime - layer.startTime) || layer.scene.totalTime || 1;
                    collect(layer.scene, (localSec * 1000 / span) * layer.scene.totalTime);
                }
            }
        };
        collect(this.scene, timeMs);
        if (tasks.length) await Promise.all(tasks);
    }

    /** Keeps active fillVideo elements playing smoothly during live preview. */
    syncPlayingVideos(timeMs, isPlaying) {
        if (!this.scene || !this.videos || !this.videos.size) return;
        const active = new Set();
        const visit = (sc, localMs) => {
            for (const layer of sc.layers || []) {
                if (layer._hidden || layer.hidden) continue;
                const u = this._layerU(layer, localMs);
                if (u === null) continue;
                const localSec = (localMs - layer.startTime) / 1000;
                if (layer.fillVideo && !layer.fillImage) {
                    const vid = this.videos.get(layer.fillVideo);
                    if (vid && vid.readyState >= 1) {
                        active.add(vid);
                        if (isPlaying) {
                            const target = this._videoTargetSec(layer, localSec, vid);
                            const rate = Math.max(0.1, Math.min(4, layer.speed || 1));
                            if (vid.playbackRate !== rate) vid.playbackRate = rate;
                            if (Math.abs(vid.currentTime - target) > 0.25) {
                                try { vid.currentTime = target; } catch {}
                            }
                            if (vid.paused) vid.play().catch(() => {});
                        }
                    }
                }
                if (layer.tag === 'embedScene' && layer.scene) {
                    const span = (layer.endTime - layer.startTime) || layer.scene.totalTime || 1;
                    visit(layer.scene, (localSec * 1000 / span) * layer.scene.totalTime);
                }
            }
        };
        if (isPlaying) visit(this.scene, timeMs);
        for (const vid of this.videos.values()) {
            if ((!isPlaying || !active.has(vid)) && !vid.paused) {
                try { vid.pause(); } catch {}
            }
        }
    }

    /** Compiles every effect used by the scene. `fetchDefinition(id)` is async. */
    async loadEffectLibrary(effectIds, fetchDefinition) {
        this.programs.clear();
        this.failedEffects.clear();
        // Lokasi uniform/program bisa berubah -> semua binding harus dibuat ulang.
        this._plans = new WeakMap();
        let ok = 0;
        const queue = [...effectIds];
        const queued = new Set(queue);
        while (queue.length) {
            const id = queue.shift();
            if (this.programs.has(id) || this.failedEffects.has(id)) continue;
            try {
                const definition = await fetchDefinition(id);
                this.programs.set(id, { ...this._compileEffect(definition), definition });
                ok++;
                for (const p of definition.passes || []) {
                    if (p.effect && !queued.has(p.effect)) {
                        queued.add(p.effect);
                        queue.push(p.effect);
                    }
                }
            } catch (e) {
                this.failedEffects.add(id);
                this.log(`[SCENE] Efek ${id} dilewati: ${String(e.message).split('\n')[0]}`);
            }
        }
        this.log(`[SCENE] ${ok} program efek siap, ${this.failedEffects.size} efek dilewati.`);
    }

    _compileEffect(definition) {
        const shaders = definition.shaders && definition.shaders.length
            ? definition.shaders
            : (definition.shader ? [definition.shader] : []);
        const animator = definition.script && definition.script.code
            ? createScriptAnimator(definition, this.log)
            : null;

        if (shaders.length) {
            const options = { webglVersion: this.webglVersion };
            const byGroup = new Map();
            const order = [];
            for (const group of shaders) {
                const key = String(group.group);
                if (byGroup.has(key)) continue;
                // Uniform di-rename berbeda per group (isinya beda), jadi semua
                // binding dihitung ulang untuk tiap varian shader.
                const variant = { ...definition, shader: group };
                try {
                    const program = this._program(
                        buildVertexShaderSource(variant, () => {}, options),
                        buildFragmentShaderSource(variant, () => {}, options)
                    );
                    byGroup.set(key, {
                        program,
                        uniforms: this._uniforms(program),
                        attribs: this._attribs(program),
                        uniformNames: getUniformNames(variant),
                        definition: variant
                    });
                    order.push(key);
                } catch (e) {
                    this.log('[SCENE] Shader group ' + key + ' dari ' + definition.id + ' dilewati: ' + String(e.message).split('\n')[0]);
                }
            }
            if (!byGroup.size) throw new Error('semua shader group gagal dikompilasi.');
            const first = byGroup.get(order[0]);
            return { ...first, programsByGroup: byGroup, groupOrder: order, animator };
        }
        if (animator) {
            const program = this._program(this._plainVertex(), this._plainFragment());
            return {
                program,
                uniforms: this._uniforms(program),
                attribs: this._attribs(program),
                uniformNames: new Map(),
                programsByGroup: null,
                groupOrder: [],
                animator
            };
        }
        throw new Error('efek native (tanpa shader/script) belum bisa dipreview.');
    }

    // ------------------------------------------------------------- rasterizing

    _drawMedia(ctx, img, x, y, w, h, mode) {
        if (!img) {
            ctx.fillStyle = 'rgba(70,70,90,0.6)';
            ctx.fillRect(x, y, w, h);
            return;
        }
        const iw = img.videoWidth || img.naturalWidth || img.width || 1;
        const ih = img.videoHeight || img.naturalHeight || img.height || 1;
        if (mode === 'stretch') {
            ctx.drawImage(img, x, y, w, h);
            return;
        }
        const scale = mode === 'fit' ? Math.min(w / iw, h / ih) : Math.max(w / iw, h / ih);
        const sw = Math.min(iw, w / scale);
        const sh = Math.min(ih, h / scale);
        ctx.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, x, y, w, h);
    }

    /** Path bentuk layer (.rect default, .roundrect, .circle/.ellipse, .triangle, .star). */
    _shapePath(ctx, layer, w, h, radius, k = 1, u = 0) {
        const type = layer.shapeType || '.rect';
        ctx.beginPath();
        if (type === '.circle' || type === '.ellipse') {
            ctx.ellipse(0, 0, Math.max(0.5, w / 2), Math.max(0.5, h / 2), 0, 0, Math.PI * 2);
        } else if (type === '.roundrect' && radius > 0.5) {
            const r = Math.min(radius, Math.min(w, h) / 2);
            const x = -w / 2;
            const y = -h / 2;
            ctx.moveTo(x + r, y);
            ctx.lineTo(x + w - r, y);
            ctx.arcTo(x + w, y, x + w, y + r, r);
            ctx.lineTo(x + w, y + h - r);
            ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
            ctx.lineTo(x + r, y + h);
            ctx.arcTo(x, y + h, x, y + h - r, r);
            ctx.lineTo(x, y + r);
            ctx.arcTo(x, y, x + r, y, r);
            ctx.closePath();
        } else if (type === '.triangle') {
            const sp = layer.shapeProps || {};
            if (Array.isArray(sp.p1) && sp.p1.length >= 2 && Array.isArray(sp.p2) && sp.p2.length >= 2 && Array.isArray(sp.p3) && sp.p3.length >= 2) {
                ctx.moveTo(sp.p1[0] * k, sp.p1[1] * k);
                ctx.lineTo(sp.p2[0] * k, sp.p2[1] * k);
                ctx.lineTo(sp.p3[0] * k, sp.p3[1] * k);
            } else {
                ctx.moveTo(-w / 2, h / 2);
                ctx.lineTo(0, -h / 2);
                ctx.lineTo(w / 2, h / 2);
            }
            if (sp.closed !== false) ctx.closePath();
        } else if (type === '.star') {
            const sp = layer.shapeProps || {};
            const pts = Math.max(3, Math.round(sp.pointCount || 5));
            const outerR = Math.max(1, (sp.outerRadius || 100) * k);
            const innerR = Math.max(0.5, (sp.innerRadius || 50) * k);
            const offs = ((sp.offsetAngle || 0) - 90) * (Math.PI / 180);
            for (let i = 0; i < pts * 2; i++) {
                const r = (i % 2 === 0) ? outerR : innerR;
                const a = offs + (i * Math.PI) / pts;
                const px = Math.cos(a) * r;
                const py = Math.sin(a) * r;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.closePath();
        } else if (type === '.plus') {
            const sp = layer.shapeProps || {};
            const hw = w / 2;
            const hh = h / 2;
            const stemFrac = Math.max(0.02, Math.min(1, (sp.stemSize !== undefined ? sp.stemSize : 30) / 100));
            const hs = Math.min(hw, hh) * stemFrac;
            ctx.moveTo(-hs, -hh);
            ctx.lineTo(hs, -hh);
            ctx.lineTo(hs, -hs);
            ctx.lineTo(hw, -hs);
            ctx.lineTo(hw, hs);
            ctx.lineTo(hs, hs);
            ctx.lineTo(hs, hh);
            ctx.lineTo(-hs, hh);
            ctx.lineTo(-hs, hs);
            ctx.lineTo(-hw, hs);
            ctx.lineTo(-hw, -hs);
            ctx.lineTo(-hs, -hs);
            ctx.closePath();
        } else if (type === '.poly' || type === '.polygon' || type === '.pentagon' || type === '.hexagon' || type === '.heptagon' || type === '.octagon') {
            const sp = layer.shapeProps || {};
            const defaultSides = type === '.pentagon' ? 5 : (type === '.hexagon' ? 6 : (type === '.heptagon' ? 7 : (type === '.octagon' ? 8 : 6)));
            const sides = Math.max(3, Math.round(sp.sideCount || sp.pointCount || sp.sides || defaultSides));
            const rx = sp.radius ? Math.max(1, sp.radius * k) : Math.max(1, w / 2);
            const ry = sp.radius ? Math.max(1, sp.radius * k) : Math.max(1, h / 2);
            const offs = ((sp.offsetAngle || 0) - 90) * (Math.PI / 180);
            for (let i = 0; i < sides; i++) {
                const a = offs + (i * Math.PI * 2) / sides;
                const px = Math.cos(a) * rx;
                const py = Math.sin(a) * ry;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.closePath();
        } else if (type === '.diamond' || type === '.rhombus') {
            ctx.moveTo(0, -h / 2);
            ctx.lineTo(w / 2, 0);
            ctx.lineTo(0, h / 2);
            ctx.lineTo(-w / 2, 0);
            ctx.closePath();
        } else if (type === '.arrow') {
            const sp = layer.shapeProps || {};
            const hw = w / 2;
            const hh = h / 2;
            const headLen = Math.min(w * 0.85, Math.max(w * 0.2, (sp.headLength !== undefined ? sp.headLength : 45) / 100 * w));
            const stemH = Math.min(hh, Math.max(1, (sp.stemSize !== undefined ? sp.stemSize : 35) / 100 * hh));
            const neckX = hw - headLen;
            ctx.moveTo(-hw, -stemH);
            ctx.lineTo(neckX, -stemH);
            ctx.lineTo(neckX, -hh);
            ctx.lineTo(hw, 0);
            ctx.lineTo(neckX, hh);
            ctx.lineTo(neckX, stemH);
            ctx.lineTo(-hw, stemH);
            ctx.closePath();
        } else if (type === '.heart') {
            const hw = w / 2;
            const hh = h / 2;
            ctx.moveTo(0, hh * 0.85);
            ctx.bezierCurveTo(-hw * 1.1, hh * 0.2, -hw * 1.05, -hh * 0.75, -hw * 0.45, -hh * 0.85);
            ctx.bezierCurveTo(-hw * 0.12, -hh * 0.9, 0, -hh * 0.5, 0, -hh * 0.35);
            ctx.bezierCurveTo(0, -hh * 0.5, hw * 0.12, -hh * 0.9, hw * 0.45, -hh * 0.85);
            ctx.bezierCurveTo(hw * 1.05, -hh * 0.75, hw * 1.1, hh * 0.2, 0, hh * 0.85);
            ctx.closePath();
        } else if (type === '.ring' || type === '.donut') {
            const sp = layer.shapeProps || {};
            const rx = Math.max(1, w / 2);
            const ry = Math.max(1, h / 2);
            const innerFrac = Math.max(0.05, Math.min(0.95, (sp.innerRadius !== undefined ? sp.innerRadius : (sp.thickness !== undefined ? 100 - sp.thickness : 55)) / 100));
            ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2, false);
            ctx.moveTo(rx * innerFrac, 0);
            ctx.ellipse(0, 0, rx * innerFrac, ry * innerFrac, 0, 0, Math.PI * 2, true);
            ctx.closePath();
        } else if (type === '.pie' || type === '.arc' || type === '.semicircle') {
            const sp = layer.shapeProps || {};
            const rx = Math.max(1, w / 2);
            const ry = Math.max(1, h / 2);
            const startDeg = sp.startAngle !== undefined ? sp.startAngle : (type === '.semicircle' ? 180 : 0);
            const endDeg = sp.endAngle !== undefined ? sp.endAngle : (type === '.semicircle' ? 360 : (sp.sweepAngle !== undefined ? startDeg + sp.sweepAngle : 270));
            ctx.moveTo(0, 0);
            ctx.ellipse(0, 0, rx, ry, 0, startDeg * (Math.PI / 180), endDeg * (Math.PI / 180), false);
            ctx.closePath();
        } else if (type === '.parallelogram') {
            const sp = layer.shapeProps || {};
            const skew = Math.max(-0.45, Math.min(0.45, (sp.skew !== undefined ? sp.skew : 20) / 100)) * w;
            ctx.moveTo(-w / 2 + skew, -h / 2);
            ctx.lineTo(w / 2, -h / 2);
            ctx.lineTo(w / 2 - skew, h / 2);
            ctx.lineTo(-w / 2, h / 2);
            ctx.closePath();
        } else if (type === '.trapezoid') {
            const sp = layer.shapeProps || {};
            const inset = Math.max(0, Math.min(0.45, (sp.inset !== undefined ? sp.inset : 20) / 100)) * w;
            ctx.moveTo(-w / 2 + inset, -h / 2);
            ctx.lineTo(w / 2 - inset, -h / 2);
            ctx.lineTo(w / 2, h / 2);
            ctx.lineTo(-w / 2, h / 2);
            ctx.closePath();
        } else if (type === '.crescent' || type === '.moon') {
            const rx = Math.max(1, w / 2);
            const ry = Math.max(1, h / 2);
            ctx.arc(0, 0, Math.min(rx, ry), -Math.PI * 0.5, Math.PI * 0.5, true);
            ctx.bezierCurveTo(rx * 0.35, ry * 0.45, rx * 0.35, -ry * 0.45, 0, -Math.min(rx, ry));
            ctx.closePath();
        } else if (type === '.lightning' || type === '.bolt') {
            const hw = w / 2;
            const hh = h / 2;
            ctx.moveTo(hw * 0.15, -hh);
            ctx.lineTo(-hw * 0.55, hh * 0.08);
            ctx.lineTo(-hw * 0.05, hh * 0.08);
            ctx.lineTo(-hw * 0.2, hh);
            ctx.lineTo(hw * 0.55, -hh * 0.1);
            ctx.lineTo(hw * 0.05, -hh * 0.1);
            ctx.closePath();
        } else if (type === '.burst' || type === '.gear') {
            const sp = layer.shapeProps || {};
            const pts = Math.max(4, Math.round(sp.pointCount || sp.teeth || (type === '.gear' ? 8 : 12)));
            const outerR = Math.max(1, Math.min(w, h) / 2);
            const innerR = outerR * (type === '.gear' ? 0.72 : 0.65);
            for (let i = 0; i < pts * 2; i++) {
                const r = (i % 2 === 0) ? outerR : innerR;
                const a = (i * Math.PI) / pts - Math.PI / 2;
                const px = Math.cos(a) * r;
                const py = Math.sin(a) * r;
                if (i === 0) ctx.moveTo(px, py);
                else ctx.lineTo(px, py);
            }
            ctx.closePath();
        } else if (type === '.line') {
            const sp = layer.shapeProps || {};
            const p1 = (sp.p1Channel && sp.p1Channel.kfs && sp.p1Channel.kfs.length)
                ? evalChannelInto(sp.p1Channel, u, this._paramScratch).slice(0, 2)
                : (Array.isArray(sp.p1) && sp.p1.length >= 2 ? sp.p1 : [-w / (2 * (k || 1)), 0]);
            const p2 = (sp.p2Channel && sp.p2Channel.kfs && sp.p2Channel.kfs.length)
                ? evalChannelInto(sp.p2Channel, u, this._paramScratch).slice(0, 2)
                : (Array.isArray(sp.p2) && sp.p2.length >= 2 ? sp.p2 : [w / (2 * (k || 1)), 0]);
            ctx.moveTo(p1[0] * k, p1[1] * k);
            ctx.lineTo(p2[0] * k, p2[1] * k);
        } else {
            ctx.rect(-w / 2, -h / 2, w, h);
        }
    }

    /** Ukuran konten layer di piksel kanvas (px). Buffer dipakai ulang. */
    _contentPx(layer, size) {
        const k = this.workHeight / ((layer._scene || this.scene).height);
        CONTENT_PX[0] = Math.max(1, size[0] * k);
        CONTENT_PX[1] = Math.max(1, size[1] * k);
        return CONTENT_PX;
    }

    _wrapTextLines(ctx, text, maxW) {
        const rawLines = String(text).split(/\r?\n/);
        if (!(maxW > 0)) return rawLines;
        const out = [];
        for (const para of rawLines) {
            const words = para.trim() ? para.trim().split(/\s+/) : [''];
            let line = '';
            for (const word of words) {
                const test = line ? line + ' ' + word : word;
                if (line && ctx.measureText(test).width > maxW) {
                    out.push(line);
                    line = word;
                } else {
                    line = test;
                }
            }
            out.push(line);
        }
        return out;
    }

    _strokeParams(layer, u) {
        const st = layer.stroke;
        if (!st) return null;
        const size = (st.sizeChannel && st.sizeChannel.kfs && st.sizeChannel.kfs.length)
            ? evalScalar(st.sizeChannel, u)
            : st.size;
        if (!(size > 0)) return null;
        const col = (st.colorChannel && st.colorChannel.kfs && st.colorChannel.kfs.length)
            ? evalChannelInto(st.colorChannel, u, this._paramScratch)
            : st.color;
        return { size, color: col };
    }

    _evalFillColor(layer, u) {
        const ch = layer.fillColorChannel;
        if (ch && ch.kfs && ch.kfs.length) {
            return evalChannelInto(ch, u, this._paramScratch);
        }
        return layer.fillColor;
    }

    _strokeCurrentPath(ctx, layer, u, k) {
        const st = this._strokeParams(layer, u);
        if (!st) return;
        const m = ctx.getTransform();
        const baseScale = ctx._baseScale || 1;
        const sx = Math.hypot(m.a, m.b) / baseScale;
        const sy = Math.hypot(m.c, m.d) / baseScale;
        const minS = Math.min(sx, sy);
        if (minS < 1e-3) return;
        const collapse = minS < 0.05 ? (minS / 0.05) : 1;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.strokeStyle = cssColor(st.color);
        ctx.lineWidth = st.size * k * baseScale * collapse;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.restore();
    }

    _rasterizeText(layer, text, ctx, k, u = 0) {
        const content = (text !== undefined && text !== null) ? String(text) : (layer.textContent || '');
        if (!content) return;
        // AM font size ~2.65x canvas px relative to wrapWidth
        const fontPx = Math.max(4, (layer.fontSize || 24) * 2.65 * k);
        const famRaw = (layer.fontFamily || '').replace(/\.[^.]+$/, '');
        const weight = layer.fontWeight
            || (/black|heavy/i.test(famRaw) ? '900' : (/bold|extrabold/i.test(famRaw) ? '700' : '600'));
        const style = (layer.fontStyle === 'italic' || /italic|oblique/i.test(famRaw)) ? 'italic ' : '';
        const familyList = famRaw
            ? `"${famRaw.replace(/"/g, '')}", "Inter", system-ui, sans-serif`
            : '"Inter", system-ui, sans-serif';

        ctx.save();
        const baseScale = ctx._baseScale || 1;
        ctx.font = `${style}${weight} ${fontPx.toFixed(2)}px ${familyList}`;
        ctx.textAlign = layer.textAlign === 'left' ? 'left' : (layer.textAlign === 'right' ? 'right' : 'center');
        ctx.textBaseline = 'middle';
        const maxW = layer.wrapWidth > 0 ? layer.wrapWidth * k : 0;
        const lines = this._wrapTextLines(ctx, content, maxW);
        const lineH = fontPx * 1.18;
        const totalH = lines.length * lineH;
        const x = ctx.textAlign === 'left' ? -maxW / 2 : (ctx.textAlign === 'right' ? maxW / 2 : 0);

        const fillCol = this._evalFillColor(layer, u);
        const fillAlpha = fillCol[3] === undefined ? 1 : fillCol[3];
        const st = this._strokeParams(layer, u);

        const applyShadow = (on) => {
            if (on && layer.shadow) {
                ctx.shadowColor = cssColor(layer.shadow.color);
                ctx.shadowBlur = Math.max(1, (layer.shadow.size || 8) * k * baseScale);
                ctx.shadowOffsetX = 1.5 * k * baseScale;
                ctx.shadowOffsetY = 3.5 * k * baseScale;
            } else {
                ctx.shadowColor = 'transparent';
                ctx.shadowBlur = 0;
                ctx.shadowOffsetX = 0;
                ctx.shadowOffsetY = 0;
            }
        };

        const hasZeroAlphaEmoji = fillAlpha <= 0.002 && /\p{Extended_Pictographic}/u.test(content);
        const ttFx = (!hasZeroAlphaEmoji && this.effectsEnabled && layer.effects)
            ? layer.effects.find((e) => !e.hidden && e.id === 'com.alightcreative.effects.texttransform')
            : null;

        if (st && !ttFx) {
            applyShadow(true);
            ctx.strokeStyle = cssColor(st.color);
            ctx.lineWidth = st.size * k * 2;
            ctx.lineJoin = 'round';
            ctx.miterLimit = 2;
            for (let i = 0; i < lines.length; i++) {
                const y = -totalH / 2 + lineH * (i + 0.5);
                ctx.strokeText(lines[i], x, y);
            }
            applyShadow(false);
        } else if (!ttFx) {
            applyShadow(true);
        }

        // AM keeps bitmap color emojis visible even when text fillColor alpha is 0 (#00bebebe).
        if (hasZeroAlphaEmoji) {
            const re = /(\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*)/gu;
            const baseFont = ctx.font;
            const emojiFont = `${style}${weight} ${fontPx.toFixed(2)}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla", ${familyList}`;
            const toColorEmoji = (s) => (!/\uFE0E/.test(s) && !s.endsWith('\uFE0F') ? `${s}\uFE0F` : s);
            ctx.textAlign = 'left';
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const y = -totalH / 2 + lineH * (i + 0.5);
                const segments = [];
                let lw = 0;
                let last = 0;
                re.lastIndex = 0;
                let m;
                while ((m = re.exec(line)) !== null) {
                    if (m.index > last) {
                        const txt = line.slice(last, m.index);
                        ctx.font = baseFont;
                        const w = ctx.measureText(txt).width;
                        segments.push({ emoji: false, text: txt, w });
                        lw += w;
                    }
                    const em = toColorEmoji(m[0]);
                    ctx.font = emojiFont;
                    const w = ctx.measureText(em).width;
                    segments.push({ emoji: true, text: em, w });
                    lw += w;
                    last = re.lastIndex;
                }
                if (last < line.length) {
                    const txt = line.slice(last);
                    ctx.font = baseFont;
                    const w = ctx.measureText(txt).width;
                    segments.push({ emoji: false, text: txt, w });
                    lw += w;
                }
                let cx = layer.textAlign === 'left' ? x : (layer.textAlign === 'right' ? x - lw : x - lw / 2);
                for (const seg of segments) {
                    if (seg.emoji) {
                        ctx.font = emojiFont;
                        ctx.fillStyle = '#ffffff';
                        ctx.fillText(seg.text, cx, y);
                    }
                    cx += seg.w;
                }
                ctx.font = baseFont;
            }
        } else {
            if (ttFx) {
                const ttStart = this._effectParamVal(ttFx, 'start', u, 0);
                const ttEnd = this._effectParamVal(ttFx, 'end', u, 1);
                const ttPhase = this._effectParamVal(ttFx, 'phase', u, 0);
                const ttComp = Math.round(this._effectParamVal(ttFx, 'component', u, 1));
                const ttAnchor = Math.round(this._effectParamVal(ttFx, 'anchor', u, 0));
                const ttAngle = this._effectParamVal(ttFx, 'angle', u, 0);
                const ttScale = this._effectParamVal(ttFx, 'scale', u, 0);
                const ttStretch = this._effectParamVal(ttFx, 'stretch', u, 0);
                const ttAlpha = this._effectParamVal(ttFx, 'alpha', u, 0);
                const ttEaseIn = this._effectParamVal(ttFx, 'easeIn', u, 0);
                const ttEaseOut = this._effectParamVal(ttFx, 'easeOut', u, 0);
                const ttOverlap = this._effectParamVal(ttFx, 'overlap', u, 0);
                const ttShape = Math.round(this._effectParamVal(ttFx, 'shape', u, 0));
                const ttRand = !!this._effectParamVal(ttFx, 'randomOrder', u, 0);
                const ttSeed = this._effectParamVal(ttFx, 'seed', u, 0);
                const ttUseFill = !!this._effectParamVal(ttFx, 'useFillColor', u, 0);

                const offP = ttFx.params.find((p) => p.id === 'offset');
                const ttOff = offP ? evalChannelInto(offP.channel, u, [0, 0]) : [0, 0];
                const colP = ttFx.params.find((p) => p.id === 'fillColor');
                const ttFillCol = colP ? evalChannelInto(colP.channel, u, [0, 1, 0, 1]) : [0, 1, 0, 1];

                // Build list of components (0/1 = letter, 2 = word, 3 = line)
                const items = [];
                for (let li = 0; li < lines.length; li++) {
                    const line = lines[li];
                    const y = -totalH / 2 + lineH * (li + 0.5);
                    const totalLineW = ctx.measureText(line).width;
                    const lineLeft = ctx.textAlign === 'left' ? x : (ctx.textAlign === 'right' ? x - totalLineW : x - totalLineW / 2);

                    if (ttComp === 3) {
                        items.push({ text: line, cx: lineLeft + totalLineW / 2, y, left: lineLeft });
                    } else if (ttComp === 2) {
                        const reWord = /\S+/g;
                        let wm;
                        while ((wm = reWord.exec(line)) !== null) {
                            const preW = ctx.measureText(line.slice(0, wm.index)).width;
                            const wordW = ctx.measureText(wm[0]).width;
                            items.push({ text: wm[0], cx: lineLeft + preW + wordW / 2, y, left: lineLeft + preW });
                        }
                    } else {
                        const chars = Array.from(line);
                        let acc = '';
                        for (let ci = 0; ci < chars.length; ci++) {
                            const ch = chars[ci];
                            const preW = ctx.measureText(acc).width;
                            acc += ch;
                            const nextW = ctx.measureText(acc).width;
                            const cw = nextW - preW;
                            if (!/\s/.test(ch)) {
                                items.push({ text: ch, cx: lineLeft + preW + cw / 2, y, left: lineLeft + preW });
                            }
                        }
                    }
                }

                const nItems = items.length;
                if (nItems > 0) {
                    let order = items.map((_, idx) => idx);
                    if (ttRand && nItems > 1) {
                        const keyed = order.map((idx) => {
                            const h = Math.abs(Math.sin(idx * 12.9898 + ttSeed * 78.233) * 43758.5453) % 1;
                            return { idx, h };
                        });
                        keyed.sort((a, b) => a.h - b.h);
                        const rank = new Array(nItems);
                        keyed.forEach((it, r) => { rank[it.idx] = r; });
                        order = rank;
                    }

                    const lo = ttStart + ttPhase;
                    const hi = ttEnd + ttPhase;
                    const span = Math.max(0.001, hi - lo);
                    const ov = Math.min(0.25, (Math.max(0, Math.min(10, ttOverlap)) * 0.5) / Math.max(2, nItems));
                    const smoothstep = (a, b, v) => {
                        const s = Math.max(0, Math.min(1, (v - a) / Math.max(1e-6, b - a)));
                        return s * s * (3 - 2 * s);
                    };

                    const baseAlpha = ctx.globalAlpha;
                    ctx.textAlign = 'left';
                    for (let i = 0; i < nItems; i++) {
                        const it = items[i];
                        const t = nItems <= 1 ? 0.5 : order[i] / (nItems - 1);
                        let w = 0;
                        if (hi <= lo + 1e-5) {
                            w = 0;
                        } else if (ttShape === 0) {
                            if (ov > 0.001) {
                                const cLo = lo * (1 + 2 * ov) - ov;
                                const cHi = hi * (1 + 2 * ov) - ov;
                                w = smoothstep(cLo - ov, cLo + ov, t) * (1 - smoothstep(cHi - ov, cHi + ov, t));
                            } else {
                                w = (t >= lo && t <= hi) ? 1 : 0;
                            }
                        } else {
                            const inSpan = (t >= lo && t <= hi) ? 1 : 0;
                            const pos = Math.max(0, Math.min(1, (t - lo) / span));
                            w = ttShape === 1 ? inSpan * Math.sin(pos * Math.PI) : inSpan * (1 - Math.abs(2 * pos - 1));
                        }
                        if (ttEaseIn > 0.01) w = Math.pow(w, 1 + ttEaseIn * 1.5);
                        else if (ttEaseIn < -0.01) w = 1 - Math.pow(1 - w, 1 - ttEaseIn * 1.5);
                        if (ttEaseOut > 0.01 && ttShape !== 0) w = 1 - Math.pow(1 - w, 1 + ttEaseOut * 1.5);

                        const compAlpha = Math.max(0, Math.min(1, 1 + ttAlpha * w));
                        if (compAlpha <= 0.002) continue;

                        ctx.save();
                        ctx.globalAlpha = baseAlpha * compAlpha;
                        const px = ttAnchor === 1 ? it.cx : 0;
                        const py = ttAnchor === 1 ? it.y : 0;
                        ctx.translate(px + ttOff[0] * k * w, py - ttOff[1] * k * w);
                        if (Math.abs(ttAngle * w) > 1e-4) ctx.rotate((ttAngle * w) * Math.PI / 180);
                        const sc = Math.max(0.05, 1 + ttScale * w);
                        const sx = Math.max(0.05, sc * (1 + ttStretch * w));
                        if (Math.abs(sx - 1) > 1e-4 || Math.abs(sc - 1) > 1e-4) ctx.scale(sx, sc);
                        ctx.translate(-px, -py);

                        if (ttUseFill) {
                            const mixCol = [
                                fillCol[0] + (ttFillCol[0] - fillCol[0]) * w,
                                fillCol[1] + (ttFillCol[1] - fillCol[1]) * w,
                                fillCol[2] + (ttFillCol[2] - fillCol[2]) * w,
                                fillCol[3] === undefined ? 1 : fillCol[3]
                            ];
                            ctx.fillStyle = cssColor(mixCol);
                        } else {
                            ctx.fillStyle = cssColor(fillCol);
                        }
                        if (st) {
                            applyShadow(true);
                            ctx.strokeStyle = cssColor(st.color);
                            ctx.lineWidth = st.size * k * 2;
                            ctx.lineJoin = 'round';
                            ctx.miterLimit = 2;
                            ctx.strokeText(it.text, it.left, it.y);
                            applyShadow(false);
                        } else {
                            applyShadow(true);
                        }
                        ctx.fillText(it.text, it.left, it.y);
                        ctx.restore();
                    }
                }
            } else {
                ctx.fillStyle = cssColor(fillCol);
                for (let i = 0; i < lines.length; i++) {
                    const y = -totalH / 2 + lineH * (i + 0.5);
                    ctx.fillText(lines[i], x, y);
                }
            }
        }
        ctx.restore();
    }

    /** Draws a layer's own content (no transform) into ctx. */
    _rasterizeLayer(layer, size, ctx, el = null, depth = 0, u = 0) {
        if (layer.tag === 'nullobj') return;   // container transform, tidak punya isi
        const k = this.workHeight / ((layer._scene || this.scene).height);
        const px = this._contentPx(layer, size);
        const w = px[0];
        const h = px[1];

        if (layer.tag === 'embedScene' && layer.scene) {
            const sw = Math.max(2, Math.round(w));
            const sh = Math.max(2, Math.round(h));
            let subC = layer._subCanvas;
            if (!subC) subC = layer._subCanvas = document.createElement('canvas');
            if (subC.width !== sw || subC.height !== sh) { subC.width = sw; subC.height = sh; }
            const subCtx = subC.getContext('2d');
            subCtx.setTransform(1, 0, 0, 1, 0, 0);
            subCtx.clearRect(0, 0, sw, sh);
            subCtx.save();
            const subBase = sw / layer.scene.width;
            subCtx.scale(subBase, sh / layer.scene.height);
            subCtx._baseScale = subBase;
            this._drawSubScene(layer.scene, subCtx, layer.scene.width, layer.scene.height, layer._subTimeMs, layer._subSpanMs, depth + 1, sw, sh);
            subCtx.restore();
            if (layer.fillType === 'color') {
                subCtx.save();
                subCtx.setTransform(1, 0, 0, 1, 0, 0);
                subCtx.globalCompositeOperation = 'source-in';
                subCtx.fillStyle = cssColor(this._evalFillColor(layer, u));
                subCtx.fillRect(0, 0, sw, sh);
                subCtx.restore();
            }
            ctx.drawImage(subC, -w / 2, -h / 2, w, h);
            return;
        }

        if (layer.tag === 'text') {
            this._rasterizeText(layer, el && el.text !== undefined ? el.text : layer.textContent, ctx, k, u);
            return;
        }

        const type = layer.shapeType || '.rect';
        const cr = (layer.cornerRadiusChannel && layer.cornerRadiusChannel.kfs && layer.cornerRadiusChannel.kfs.length)
            ? evalScalar(layer.cornerRadiusChannel, u)
            : (layer.cornerRadius || 0);
        const radius = cr * k;
        const shaped = (type !== '.rect' && type !== '') || !!layer.pathData;

        if (layer.fillType === 'media') {
            const vid = layer.fillVideo ? this.videos.get(layer.fillVideo) : null;
            const img = this.images.get(layer.fillImage) || (vid && vid.readyState >= 2 ? vid : null);
            if (!img && layer.fillVideo) return;   // video belum termuat -> lewati frame ini
            if (!shaped) {
                this._drawMedia(ctx, img, -w / 2, -h / 2, w, h, layer.mediaFillMode);
            } else {
                ctx.save();
                this._shapePath(ctx, layer, w, h, radius, k, u);
                ctx.clip();
                this._drawMedia(ctx, img, -w / 2, -h / 2, w, h, layer.mediaFillMode);
                ctx.restore();
            }
            if (this._strokeParams(layer, u)) {
                this._shapePath(ctx, layer, w, h, radius, k, u);
                this._strokeCurrentPath(ctx, layer, u, k);
            }
            return;
        }

        const x0 = -w / 2 + ((layer.gradient && layer.gradient.start[0]) || 0) * w;
        const y0 = -h / 2 + ((layer.gradient && layer.gradient.start[1]) || 0) * h;
        const x1 = -w / 2 + ((layer.gradient && layer.gradient.end[0]) || 1) * w;
        const y1 = -h / 2 + ((layer.gradient && layer.gradient.end[1]) || 0) * h;

        if (layer.fillType === 'gradient') {
            const g = layer.gradient || {
                type: 'linear',
                startColor: [1, 1, 1, 1],
                endColor: [0, 0, 0, 1]
            };
            const grad = g.type === 'radial'
                ? ctx.createRadialGradient(x0, y0, 0, x0, y0, Math.max(1, Math.hypot(x1 - x0, y1 - y0)))
                : ctx.createLinearGradient(x0, y0, x1, y1);
            grad.addColorStop(0, cssColor(g.startColor));
            grad.addColorStop(1, cssColor(g.endColor));
            ctx.fillStyle = grad;
        } else {
            ctx.fillStyle = cssColor(this._evalFillColor(layer, u));
        }

        const dpFx = this.effectsEnabled && layer.effects && layer.effects.find((e) => !e.hidden && (e.id === 'com.alightcreative.effects.drawing.progress' || e.shortId === 'progress' || e.shortId === 'drawing-progress'));
        let dpStart = 0, dpEnd = 1, dpActive = false;
        if (dpFx) {
            dpStart = Math.max(0, Math.min(1, this._effectParamVal(dpFx, 'start', u, 0) / 100));
            dpEnd = Math.max(0, Math.min(1, this._effectParamVal(dpFx, 'end', u, 100) / 100));
            dpActive = dpStart > 0.0001 || dpEnd < 0.9999;
        }
        const applyTrimDash = (totalLen) => {
            if (!dpFx || !dpActive) return true;
            if (dpEnd <= dpStart + 1e-5 || totalLen <= 1e-4) return false;
            const segLen = (dpEnd - dpStart) * totalLen;
            ctx.setLineDash([segLen, totalLen + 10]);
            ctx.lineDashOffset = -(dpStart * totalLen);
            return true;
        };

        const doFill = layer.fillType !== 'none';
        const st = this._strokeParams(layer, u);
        const doStroke = !!st && (!dpFx || dpEnd > dpStart + 1e-5);

        if (layer.pathKnots && layer.pathKnots.knots && layer.pathKnots.knots.length) {
            ctx.save();
            ctx.scale(k, k);
            ctx.beginPath();
            const ks = layer.pathKnots.knots;
            let knotLen = 0, prevPt = null, firstPt = null;
            for (let i = 0; i < ks.length; i++) {
                const pt = (ks[i].kfs && ks[i].kfs.length) ? evalChannelInto(ks[i], u, this._paramScratch) : ks[i].value;
                if (i === 0) { ctx.moveTo(pt[0], pt[1]); firstPt = [pt[0], pt[1]]; }
                else { ctx.lineTo(pt[0], pt[1]); if (dpActive) knotLen += Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]); }
                prevPt = [pt[0], pt[1]];
            }
            if (layer.pathKnots.closed) {
                ctx.closePath();
                if (dpActive && firstPt && prevPt) knotLen += Math.hypot(firstPt[0] - prevPt[0], firstPt[1] - prevPt[1]);
            }
            if (doFill) ctx.fill();
            if (doStroke && applyTrimDash(knotLen)) {
                const m = ctx.getTransform();
                const baseScale = ctx._baseScale || 1;
                const avgLocal = Math.sqrt(Math.max(1e-8, Math.abs(m.a * m.d - m.b * m.c))) / (baseScale * (k || 1));
                const collapse = avgLocal < 0.05 ? (avgLocal / 0.05) : 1;
                ctx.strokeStyle = cssColor(st.color);
                ctx.lineWidth = (st.size * collapse) / Math.max(1e-3, avgLocal);
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                ctx.stroke();
            }
            ctx.restore();
            return;
        }

        if (layer.pathData && typeof Path2D === 'function') {
            if (layer._normPathData === undefined) {
                let d = layer.pathData;
                const m2 = d.match(/^\s*M\s*([+-]?\d*\.?\d+)\s*[,\s]\s*([+-]?\d*\.?\d+)\s*L\s*([+-]?\d*\.?\d+)\s*[,\s]\s*([+-]?\d*\.?\d+)\s*L\s*([+-]?\d*\.?\d+)\s*[,\s]\s*([+-]?\d*\.?\d+)\s*$/i);
                if (m2 && Math.abs(parseFloat(m2[5]) - parseFloat(m2[1])) < 1e-3 && Math.abs(parseFloat(m2[6]) - parseFloat(m2[2])) < 1e-3) {
                    d = `M ${m2[1]} ${m2[2]} L ${m2[3]} ${m2[4]}`;
                }
                layer._normPathData = d;
            }
            if (!layer._path2d) layer._path2d = new Path2D(layer._normPathData);
            if (dpActive && layer._pathLen === undefined) {
                let len = 0;
                if (typeof document !== 'undefined' && document.createElementNS) {
                    const sp = document.createElementNS('http://www.w3.org/2000/svg', 'path');
                    sp.setAttribute('d', layer._normPathData);
                    len = sp.getTotalLength() || 0;
                }
                layer._pathLen = len;
            }
            ctx.save();
            ctx.scale(k, k);
            if (doFill) ctx.fill(layer._path2d);
            if (doStroke && applyTrimDash(layer._pathLen || 0)) {
                const m = ctx.getTransform();
                const baseScale = ctx._baseScale || 1;
                const avgLocal = Math.sqrt(Math.max(1e-8, Math.abs(m.a * m.d - m.b * m.c))) / (baseScale * (k || 1));
                const collapse = avgLocal < 0.05 ? (avgLocal / 0.05) : 1;
                ctx.strokeStyle = cssColor(st.color);
                ctx.lineWidth = (st.size * collapse) / Math.max(1e-3, avgLocal);
                ctx.lineJoin = 'round';
                ctx.lineCap = 'round';
                ctx.stroke(layer._path2d);
            }
            ctx.restore();
            return;
        }

        if (shaped || doStroke) {
            this._shapePath(ctx, layer, w, h, radius, k, u);
            if (doFill) ctx.fill();
            if (doStroke) {
                let shapeLen = 0;
                if (dpActive) {
                    if (type === '.circle' || type === '.ellipse') {
                        shapeLen = Math.PI * Math.max(w, h);
                    } else if (type === '.line') {
                        const sp = layer.shapeProps || {};
                        const p1 = Array.isArray(sp.p1) && sp.p1.length >= 2 ? sp.p1 : [-w / (2 * (k || 1)), 0];
                        const p2 = Array.isArray(sp.p2) && sp.p2.length >= 2 ? sp.p2 : [w / (2 * (k || 1)), 0];
                        shapeLen = Math.hypot((p2[0] - p1[0]) * k, (p2[1] - p1[1]) * k);
                    } else {
                        shapeLen = 2 * (w + h);
                    }
                }
                ctx.save();
                if (applyTrimDash(shapeLen)) this._strokeCurrentPath(ctx, layer, u, k);
                ctx.restore();
            }
        } else if (doFill) {
            ctx.fillRect(-w / 2, -h / 2, w, h);
        }
    }

    _contentSize(layer, scene, u = 0) {
        if (layer.tag === 'embedScene' && layer.scene) return [layer.scene.width, layer.scene.height];
        if (layer.tag === 'text') {
            const wrapW = Math.max(layer.wrapWidth || 256, 120);
            const fontPx = Math.max(4, (layer.fontSize || 24) * 2.65);
            const rawLines = String(layer.textContent || '').split(/\r?\n/);
            const approxChars = Math.max(4, wrapW / (fontPx * 0.52));
            let lineCount = 0;
            for (const ln of rawLines) {
                lineCount += Math.max(1, Math.ceil((ln.trim().length || 1) / approxChars));
            }
            const tsFx = layer.effects && layer.effects.find((e) => !e.hidden && e.id === 'com.alightcreative.effects.textspacing');
            const ls = tsFx ? Math.max(1, this._effectParamVal(tsFx, 'linespacing', u, 1)) : 1;
            const textH = lineCount * fontPx * 1.18 * ls + fontPx * 0.6;
            return [wrapW, Math.max((layer.fontSize || 24) * 5, textH, 48)];
        }
        const size = (layer.size && layer.size.kfs && layer.size.kfs.length)
            ? evalChannelInto(layer.size, u, this._sizeScratch)
            : layer.size.value;
        // `size` = setengah bentang, jadi konten digambar 2x lipat. mediaFillMode
        // hanya mengatur cara media masuk ke kotak ini (fit/fill/stretch).
        const k = this.sizeScale || 1;
        let base = size[0] > 0 && size[1] > 0
            ? [size[0] * k, size[1] * k]
            : (layer.size.kfs && layer.size.kfs.length ? [Math.max(0.5, size[0] * k), Math.max(0.5, size[1] * k)] : [scene.width, scene.height]);
        if (this.mediaScale && this.mediaScale !== 1) {
            base = [base[0] * this.mediaScale, base[1] * this.mediaScale];
        }
        return base;
    }

    _canvasCompositeFor(mode) {
        switch (mode) {
            case 'mask':
            case 'dst-in': return 'destination-in';
            case 'mask-exclude':
            case 'exclude':
            case 'dst-out': return 'destination-out';
            case 'add':
            case 'plus':
            case 'linear-dodge': return 'lighter';
            case 'screen': return 'screen';
            case 'multiply': return 'multiply';
            case 'overlay': return 'overlay';
            default: return 'source-over';
        }
    }

    _saveLayerSpace() {
        const s = this._layerSpace;
        return {
            toScreen: new Float32Array(s.toScreen),
            toLayer: new Float32Array(s.toLayer),
            sizePx: [s.sizePx[0], s.sizePx[1]],
            sizeNorm: [s.sizeNorm[0], s.sizeNorm[1]],
            centerPx: [s.centerPx[0], s.centerPx[1]],
            centerNorm: [s.centerNorm[0], s.centerNorm[1]],
            valid: s.valid
        };
    }

    _restoreLayerSpace(snap) {
        const s = this._layerSpace;
        s.toScreen.set(snap.toScreen);
        s.toLayer.set(snap.toLayer);
        s.sizePx[0] = snap.sizePx[0]; s.sizePx[1] = snap.sizePx[1];
        s.sizeNorm[0] = snap.sizeNorm[0]; s.sizeNorm[1] = snap.sizeNorm[1];
        s.centerPx[0] = snap.centerPx[0]; s.centerPx[1] = snap.centerPx[1];
        s.centerNorm[0] = snap.centerNorm[0]; s.centerNorm[1] = snap.centerNorm[1];
        s.valid = snap.valid;
    }

    /** Nested scene (embedScene): layers are drawn into isolated sub-canvas ctx. */
    _drawSubScene(subScene, ctx, subW, subH, timeMs, spanMs, depth = 1, canvasW = subW, canvasH = subH) {
        if (depth > 8) return;
        const prevW = this.workWidth;
        const prevH = this.workHeight;
        this.workWidth = subW;
        this.workHeight = subH;
        subScene.layers.forEach((layer) => { layer._scene = subScene; });

        const span = spanMs || subScene.totalTime || 1;
        const sxCanvas = canvasW / subScene.width;
        const syCanvas = canvasH / subScene.height;
        ctx.save();
        try {
        const activeSub = [];
        for (const layer of subScene.layers) {
            if (layer.hidden) continue;
            const localMs = ((timeMs - (this.subSceneStartMs || 0)) / span) * subScene.totalTime;
            const u = this._layerU(layer, localMs);
            if (u === null) continue;
            const el = this._element(layer, u, localMs / 1000);
            if (el.alpha <= 0.002) continue;
            const wz = this._worldZ(layer, el, localMs);
            activeSub.push({ layer, u, el, localMs, wz, idx: activeSub.length });
        }
        if (activeSub.some((x) => x.wz !== 0)) {
            activeSub.sort((a, b) => (Math.abs(b.wz - a.wz) > 1e-3 ? b.wz - a.wz : a.idx - b.idx));
        }
        let hasSubContent = false;
        for (const item of activeSub) {
            const { layer, u, el, localMs } = item;
            const size = this._contentSize(layer, subScene, u);
            const k = subH / subScene.height;
            const localSec = (localMs - layer.startTime) / 1000;
            layer._subTimeMs = localMs - layer.startTime;
            layer._subSpanMs = layer.endTime - layer.startTime;

            const hasGlEffects = this.effectsEnabled && layer.effects && layer.effects.length > 0
                && layer.effects.some((e) => {
                    if (e.hidden) return false;
                    const ent = this.programs.get(e.id);
                    return ent && ent.programsByGroup;
                });
            if (hasGlEffects && canvasW >= 2 && canvasH >= 2) {
                let fxC = layer._fxCanvas;
                if (!fxC) fxC = layer._fxCanvas = document.createElement('canvas');
                if (fxC.width !== canvasW || fxC.height !== canvasH) { fxC.width = canvasW; fxC.height = canvasH; }
                const fxCtx = fxC.getContext('2d');
                fxCtx._baseScale = sxCanvas;
                fxCtx.setTransform(1, 0, 0, 1, 0, 0);
                fxCtx.clearRect(0, 0, canvasW, canvasH);
                fxCtx.save();
                fxCtx.scale(sxCanvas, syCanvas);
                const mat = this._applyTransforms(fxCtx, layer, el, k, localSec);
                if (!mat) { fxCtx.restore(); continue; }
                const savedSpace = this._saveLayerSpace();
                const savedRaster = this.raster;
                try {
                    const px = this._contentPx(layer, size);
                    const matPx = [mat[0] * sxCanvas, mat[1] * syCanvas, mat[2] * sxCanvas, mat[3] * syCanvas, mat[4] * sxCanvas, mat[5] * syCanvas];
                    buildLayerSpace(this._layerSpace, matPx, px[0], px[1], canvasW, canvasH);
                    this._layerSpace.sizePx[0] = px[0] * sxCanvas;
                    this._layerSpace.sizePx[1] = px[1] * syCanvas;
                    this._rasterizeLayer(layer, size, fxCtx, el, depth, u);
                    fxCtx.restore();

                    let subCompTex = null;
                    if (hasSubContent && ctx.canvas) {
                        const needsComp = layer.effects.some((e) => {
                            if (e.hidden) return false;
                            const ent = this.programs.get(e.id);
                            return ent && ent.definition && ent.definition.params
                                && ent.definition.params.some((p) => p.type === 'texture' && p.srcType === 'comp');
                        });
                        if (needsComp) {
                            const subCompTarget = this._targetsFor(canvasW, canvasH, 'subcomp:').a;
                            this._upload(ctx.canvas, subCompTarget, canvasW, canvasH);
                            subCompTex = subCompTarget.tex;
                        }
                    }
                    this.raster = fxC;
                    const outTex = this._runChain(layer, u, localSec, canvasW, canvasH, el._velocity, 'sub:', subScene.height, subCompTex);
                    const gl = this.gl;
                    const bw = this.baseWidth;
                    const bh = this.baseHeight;
                    const tileMat = this._tileMat || (this._tileMat = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]));
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    gl.disable(gl.BLEND);
                    gl.enable(gl.SCISSOR_TEST);
                    gl.useProgram(this.blitProgram);
                    this._bindQuad(this.blitAttribs);
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, outTex);
                    if (this.blitUniforms.u_image) gl.uniform1i(this.blitUniforms.u_image, 0);
                    if (this.blitUniforms.u_alpha) gl.uniform1f(this.blitUniforms.u_alpha, 1);

                    const multiTile = canvasW > bw || canvasH > bh;
                    let targetCtx = ctx;
                    let tileC = null;
                    if (multiTile) {
                        tileC = this._tileCanvas || (this._tileCanvas = document.createElement('canvas'));
                        if (tileC.width !== canvasW || tileC.height !== canvasH) {
                            tileC.width = canvasW;
                            tileC.height = canvasH;
                        }
                        targetCtx = tileC.getContext('2d');
                        targetCtx.setTransform(1, 0, 0, 1, 0, 0);
                        targetCtx.globalAlpha = 1;
                        targetCtx.globalCompositeOperation = 'source-over';
                        targetCtx.clearRect(0, 0, canvasW, canvasH);
                    } else {
                        ctx.save();
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        ctx.globalAlpha = Math.max(0, Math.min(1, el.alpha));
                        ctx.globalCompositeOperation = this._canvasCompositeFor(layer.blendMode);
                    }
                    for (let y0 = 0; y0 < canvasH; y0 += bh) {
                        const tileH = Math.min(bh, canvasH - y0);
                        for (let x0 = 0; x0 < canvasW; x0 += bw) {
                            const tileW = Math.min(bw, canvasW - x0);
                            gl.viewport(0, bh - tileH, tileW, tileH);
                            gl.scissor(0, bh - tileH, tileW, tileH);
                            gl.clearColor(0, 0, 0, 0);
                            gl.clear(gl.COLOR_BUFFER_BIT);
                            tileMat[0] = canvasW / tileW;
                            tileMat[4] = canvasH / tileH;
                            tileMat[6] = (canvasW - tileW - 2 * x0) / tileW;
                            tileMat[7] = -(canvasH - tileH - 2 * y0) / tileH;
                            if (this.blitUniforms.u_transform) gl.uniformMatrix3fv(this.blitUniforms.u_transform, false, tileMat);
                            gl.drawArrays(gl.TRIANGLES, 0, 6);
                            targetCtx.drawImage(this.canvas, 0, 0, tileW, tileH, x0, y0, tileW, tileH);
                        }
                    }
                    gl.disable(gl.SCISSOR_TEST);
                    if (multiTile) {
                        ctx.save();
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        ctx.globalAlpha = Math.max(0, Math.min(1, el.alpha));
                        ctx.globalCompositeOperation = this._canvasCompositeFor(layer.blendMode);
                        ctx.drawImage(tileC, 0, 0);
                        ctx.restore();
                    } else {
                        ctx.restore();
                    }
                } finally {
                    this.raster = savedRaster;
                    this._restoreLayerSpace(savedSpace);
                }
                hasSubContent = true;
                continue;
            }

            ctx.save();
            ctx.globalAlpha = Math.max(0, Math.min(1, el.alpha));
            ctx.globalCompositeOperation = this._canvasCompositeFor(layer.blendMode);
            if (!this._applyTransforms(ctx, layer, el, k, localSec)) { ctx.restore(); continue; }
            this._rasterizeLayer(layer, size, ctx, el, depth, u);
            ctx.restore();
            hasSubContent = true;
        }
        ctx.restore();
        } finally {
            this.workWidth = prevW;
            this.workHeight = prevH;
        }
    }

    // ----------------------------------------------------------------- effects

    _upload(canvas, target, w, h) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, target.tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        // Tekstur target sudah dialokasikan di ukuran ini, jadi isi ulang saja
        // (texSubImage2D) alih-alih realokasi tiap layer tiap frame.
        if (target.w === canvas.width && target.h === canvas.height) {
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        } else {
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        }
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    }

    _standardUniforms(entry, localSeconds, w, h, vel, velScale = 1, passIndex = 1) {
        const gl = this.gl;
        const u = entry.uniforms;
        // Ruang layer yang sudah dihitung di _drawLayer. Kalau belum ada
        // (dipakai di luar alur layer), pakai nilai ruang layar.
        const sp = this._layerSpace.valid ? this._layerSpace : null;
        const lw = sp ? sp.sizePx[0] : w;
        const lh = sp ? sp.sizePx[1] : h;
        if (u.acLayerSize) gl.uniform2f(u.acLayerSize, lw, lh);
        if (u.acScreenSize) gl.uniform2f(u.acScreenSize, w, h);
        if (u.acLayerCenter) gl.uniform2f(u.acLayerCenter, sp ? sp.centerPx[0] : w / 2, sp ? sp.centerPx[1] : h / 2);
        if (u.acLayerCenterNorm) gl.uniform2f(u.acLayerCenterNorm, sp ? sp.centerNorm[0] : 0.5, sp ? sp.centerNorm[1] : 0.5);
        if (u.acLayerSizeNorm) gl.uniform2f(u.acLayerSizeNorm, sp ? sp.sizeNorm[0] : 1, sp ? sp.sizeNorm[1] : 1);
        if (u.acLayerPivot) gl.uniform2f(u.acLayerPivot, 0, 0);
        if (u.acPreviewSize) gl.uniform2f(u.acPreviewSize, w, h);
        if (u.acProjectSize) gl.uniform2f(u.acProjectSize, w, h);
        if (u.acSceneScale) gl.uniform2f(u.acSceneScale, velScale, velScale);
        if (u.acPass) gl.uniform1i(u.acPass, passIndex);
        if (u.acTime) gl.uniform1f(u.acTime, localSeconds);
        // Kecepatan animasi layer (dipakai efek motion blur). acVelocity dalam
        // piksel frame terakhir, acAngularVelocity derajat/frame.
        if (u.acAngularVelocity) gl.uniform1f(u.acAngularVelocity, vel ? vel.angle : 0);
        if (u.acVelocity) gl.uniform2f(u.acVelocity, vel ? vel.x * velScale : 0, vel ? vel.y * velScale : 0);
        if (u.acScaleVelocity) gl.uniform1f(u.acScaleVelocity, vel ? vel.scale : 0);
        if (u.acShowGuides) gl.uniform1i(u.acShowGuides, 0);
        if (u.acLayerToScreen) gl.uniformMatrix4fv(u.acLayerToScreen, false, sp ? sp.toScreen : IDENTITY_MAT4);
        if (u.acScreenToLayer) gl.uniformMatrix4fv(u.acScreenToLayer, false, sp ? sp.toLayer : IDENTITY_MAT4);
    }

    /**
     * Daftar binding (uniform + channel keyframe) untuk satu instance efek.
     * Dibuat sekali per instance; dulu tiap frame memanggil params.find() dan
     * mengalokasi array baru untuk setiap parameter.
     */
    _planFor(instance, entry) {
        // Cache disimpan di entry (per program/group): lokasi uniform beda antar
        // group, tapi tiap instance tetap cuma dihitung sekali per group.
        const cache = entry._plans || (entry._plans = new WeakMap());
        const cached = cache.get(instance);
        if (cached) return cached;

        const items = [];
        for (const param of entry.definition.params) {
            const name = entry.uniformNames.get(param.id) || param.id;
            const override = instance.params.find((p) => p.id === param.id);
            if (param.type === 'texture') {
                items.push({
                    id: param.id, type: 'texture',
                    srcType: param.srcType || 'content',
                    comp: param.srcType === 'comp',
                    buffer: param.srcType === 'buffer',
                    uniform: entry.uniforms[`u_${name}_texture`] || null,
                    sizeUniform: entry.uniforms[`u_${name}_size`] || null
                });
                continue;
            }
            items.push({
                id: param.id,
                type: param.type,
                valueType: param.valueType || null,
                kind: GLSL_TYPE_FOR_PARAM[param.type] || null,
                loc: entry.uniforms[name] || null,
                channel: override ? override.channel : null,
                fallback: param.defaultValue
            });
        }
        const plan = { entry, items };
        cache.set(instance, plan);
        instance._paramObj = null;   // bentuk param bisa berubah setelah compile ulang
        return plan;
    }

    _bindEffectParams(entry, instance, u, textures, w, h, boxW, boxH) {
        const gl = this.gl;
        const items = this._planFor(instance, entry).items;
        const vec = this._paramScratch;
        let unit = 0;

        for (const item of items) {
            if (item.type === 'texture') {
                const buf = item.buffer && textures.buffers ? textures.buffers.get(item.id) : null;
                let source = item.comp ? textures.comp : (item.buffer ? (buf && buf.tex) : textures.input);
                if (textures.destTex && source === textures.destTex) source = this.placeholderTexture;
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, source || this.placeholderTexture);
                if (item.uniform) gl.uniform1i(item.uniform, unit);
                // inputImg = tekstur layer (di AM seukuran kotak layer), comp =
                // tekstur scene (seukuran layar). Efek memakai getTexSize(inputImg.size)
                // untuk ukuran texel & rasio aspek kotak layer, jadi jangan pakai w,h.
                if (item.sizeUniform) {
                    if (item.comp) gl.uniform2f(item.sizeUniform, w, h);
                    else if (item.buffer) gl.uniform2f(item.sizeUniform, buf ? buf.w : w, buf ? buf.h : h);
                    else gl.uniform2f(item.sizeUniform, boxW || w, boxH || h);
                }
                unit++;
                continue;
            }

            const kind = item.kind;
            const loc = item.loc;
            if (!loc || !kind) continue;

            const value = item.channel ? evalChannelInto(item.channel, u, vec) : item.fallback;
            const scalar = Array.isArray(value) ? value[0] : value;

            if (kind === 'float') gl.uniform1f(loc, Number.isFinite(scalar) ? scalar : 0);
            else if (kind === 'bool') gl.uniform1i(loc, scalar ? 1 : 0);
            else if (kind === 'int') gl.uniform1i(loc, Math.round(Number.isFinite(scalar) ? scalar : 0));
            else if (kind === 'vec2') gl.uniform2f(loc, value[0] || 0, value[1] || 0);
            else if (kind === 'vec3') gl.uniform3f(loc, value[0] || 0, value[1] || 0, value[2] || 0);
            else if (kind === 'vec4') gl.uniform4f(loc, value[0] || 0, value[1] || 0, value[2] || 0, value[3] === undefined ? 1 : value[3]);
            else if (kind === 'mat4') {
                if (value.length === 16) {
                    this._matScratch.set(value);
                    gl.uniformMatrix4fv(loc, false, this._matScratch);
                } else {
                    gl.uniformMatrix4fv(loc, false, IDENTITY_MAT4);
                }
            }
        }
    }

    _runPassList(pass, instance, u, localSeconds, w, h, vel, velScale, inputTex, finalTarget, passIdx, depth = 0, compTex = null) {
        const gl = this.gl;
        const passes = pass.definition.passes || [];
        const boxW = this._layerSpace.valid ? this._layerSpace.sizePx[0] : w;
        const boxH = this._layerSpace.valid ? this._layerSpace.sizePx[1] : h;

        if (passes.length <= 1 && !(passes.length === 1 && passes[0].effect)) {
            gl.bindFramebuffer(gl.FRAMEBUFFER, finalTarget.fbo);
            gl.viewport(0, 0, w, h);
            gl.useProgram(pass.program);
            this._bindQuad(pass.attribs);
            this._standardUniforms(pass, localSeconds, w, h, vel, velScale, passIdx);
            this._texSlots.input = inputTex;
            this._texSlots.comp = compTex || this.sceneTarget.tex;
            this._texSlots.buffers = null;
            this._texSlots.destTex = finalTarget ? finalTarget.tex : null;
            this._bindEffectParams(pass, instance, u, this._texSlots, w, h, boxW, boxH);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            this.stats.passes++;
            return;
        }

        const buffers = new Map();
        for (const param of pass.definition.params || []) {
            if (param.type !== 'texture' || param.srcType !== 'buffer') continue;
            const ds = Math.max(1, param.downsample || 1);
            const bw = Math.max(1, Math.round(w / ds));
            const bh = Math.max(1, Math.round(h / ds));
            const bufTarget = this._targetsFor(bw, bh, `buf:${depth}:${param.id}:`).a;
            buffers.set(param.id, { ...bufTarget, w: bw, h: bh });
        }

        for (let i = 0; i < passes.length; i++) {
            const pSpec = passes[i];
            const dest = pSpec.target ? buffers.get(pSpec.target) : { ...finalTarget, w, h };
            if (!dest) continue;

            if (pSpec.effect && depth < 3) {
                const subEntry = this.programs.get(pSpec.effect);
                const srcTex = (pSpec.src && buffers.get(pSpec.src)) ? buffers.get(pSpec.src).tex : inputTex;
                if (subEntry && subEntry.programsByGroup) {
                    const subPass = subEntry.programsByGroup.get(subEntry.groupOrder[0]);
                    if (subPass) {
                        this._runPassList(subPass, instance, u, localSeconds, dest.w, dest.h, vel, velScale, srcTex, dest, 0, depth + 1, compTex);
                        continue;
                    }
                }
                // Fallback: salin srcTex ke dest agar buffer tidak kosong
                gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fbo);
                gl.viewport(0, 0, dest.w, dest.h);
                gl.useProgram(this.blitProgram);
                this._bindQuad(this.blitAttribs);
                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, srcTex);
                if (this.blitUniforms.u_image) gl.uniform1i(this.blitUniforms.u_image, 0);
                if (this.blitUniforms.u_alpha) gl.uniform1f(this.blitUniforms.u_alpha, 1);
                if (this.blitUniforms.u_transform) gl.uniformMatrix3fv(this.blitUniforms.u_transform, false, IDENTITY_MAT3);
                gl.drawArrays(gl.TRIANGLES, 0, 6);
                continue;
            }

            gl.bindFramebuffer(gl.FRAMEBUFFER, dest.fbo);
            gl.viewport(0, 0, dest.w, dest.h);
            gl.useProgram(pass.program);
            this._bindQuad(pass.attribs);
            this._standardUniforms(pass, localSeconds, w, h, vel, velScale, i);
            this._texSlots.input = inputTex;
            this._texSlots.comp = compTex || this.sceneTarget.tex;
            this._texSlots.buffers = buffers;
            this._texSlots.destTex = dest ? dest.tex : null;
            this._bindEffectParams(pass, instance, u, this._texSlots, w, h, boxW, boxH);
            gl.drawArrays(gl.TRIANGLES, 0, 6);
            this.stats.passes++;
        }
    }

    _runChain(layer, u, localSeconds, w, h, vel, targetPrefix = '', sceneHeight = 0, compTex = null) {
        const gl = this.gl;
        const targets = this._targetsFor(w, h, targetPrefix);
        let source = targets.a.tex;
        let target = targets.b;
        // Posisi layer ditulis dalam koordinat scene; uniform acScreenSize pakai
        // ukuran target render, jadi kecepatannya ikut diskalakan.
        const refH = sceneHeight || (this.scene && this.scene.height) || 0;
        const velScale = refH ? h / refH : 1;

        this._upload(this.raster, targets.a, w, h);
        if (!this.effectsEnabled) return targets.a.tex;
        gl.disable(gl.BLEND);

        for (const instance of layer.effects) {
            if (instance.hidden) continue;
            const entry = this.programs.get(instance.id);
            if (!entry || !entry.programsByGroup) continue;
            // Animator boleh memilih group (mis. motion blur hanya kalau layer
            // bergerak); null = belum ada pendapat -> pakai group pertama.
            const selected = instance._shaderGroups == null
                ? [entry.groupOrder[0]]
                : instance._shaderGroups;
            let passIdx = 0;
            for (const groupId of selected) {
                const pass = entry.programsByGroup.get(String(groupId));
                if (!pass) continue;
                this._runPassList(pass, instance, u, localSeconds, w, h, vel, velScale, source, target, passIdx, 0, compTex);
                passIdx++;
                source = target.tex;
                target = target === targets.a ? targets.b : targets.a;
            }
        }
        return source;
    }

    _blendFor(mode) {
        return BLEND_FACTORS[mode] || BLEND_FACTORS.normal;
    }

    // ----------------------------------------------------------------- drawing

    /** Layer transform + opacity after running the layer's JS animator effects. */
    _element(layer, u, localSeconds) {
        let pool = layer._elPool;
        if (!pool) {
            const el = createElementState(layer.textContent || '');
            el.transform.pivot = { x: 0, y: 0 };
            pool = layer._elPool = {
                el,
                loc: el.transform.location,
                pivot: el.transform.pivot,
                scale: el.transform.scale,
                env: {
                    time: 0, duration: 0, frame: 0, fps: 30, absTime: 0, inTime: 0,
                    velocity: { x: 0, y: 0 }, scaleVelocity: 0, angularVelocity: 0
                },
                vel: { x: 0, y: 0, scale: 0, angle: 0 },
                vec: [0, 0, 0, 0]
            };
        }
        const el = pool.el;
        const vec = pool.vec;
        el.text = layer.textContent || '';
        // Animator boleh mengganti objek transform; pastikan tetap objek milik pool.
        if (el.transform.location !== pool.loc) el.transform.location = pool.loc;
        if (el.transform.pivot !== pool.pivot) el.transform.pivot = pool.pivot;
        if (el.transform.scale !== pool.scale) el.transform.scale = pool.scale;

        evalChannelInto(layer.transform.location, u, vec);
        pool.loc.x = vec[0];
        pool.loc.y = vec[1];
        pool.loc.z = vec[2];
        if (layer.transform.pivot) {
            evalChannelInto(layer.transform.pivot, u, vec);
            pool.pivot.x = vec[0];
            pool.pivot.y = vec[1];
        } else {
            pool.pivot.x = 0;
            pool.pivot.y = 0;
        }
        evalChannelInto(layer.transform.scale, u, vec);
        pool.scale.x = vec[0];
        pool.scale.y = vec[1];
        el.alpha = evalScalar(layer.transform.opacity, u);
        el.transform.angle = evalScalar(layer.transform.rotation, u);
        // Group shader dipilih ulang oleh animator tiap frame.
        if (el.shaderGroups) el.shaderGroups = null;

        for (const instance of layer.effects) {
            if (instance.hidden) continue;
            const entry = this.programs.get(instance.id);
            if (!entry || !entry.animator) continue;
            try {
                const spanSec = (layer.endTime - layer.startTime) / 1000;
                const params = this._scriptParams(entry, instance, u, localSeconds, spanSec);
                const env = pool.env;
                const fps = (this.scene && this.scene.fps) || 30;
                env.time = u;
                env.duration = spanSec;
                env.frame = Math.round(localSeconds * fps);
                env.fps = fps;
                env.absTime = localSeconds;
                env.inTime = 0;
                // Kecepatan frame sebelumnya: motion blur memakainya untuk
                // menentukan group shader mana yang perlu jalan.
                const sw = (this.scene && this.scene.width) || 1;
                const sh = (this.scene && this.scene.height) || 1;
                env.velocity.x = pool.vel.x / sw;   // ternormalisasi, seperti AM
                env.velocity.y = pool.vel.y / sh;
                env.scaleVelocity = pool.vel.scale;
                env.angularVelocity = pool.vel.angle;
                entry.animator.animate(env, el, params);
                instance._shaderGroups = Array.isArray(el.shaderGroups) ? el.shaderGroups.map(String) : null;
                el.shaderGroups = null;
            } catch (e) {
                if (!layer._scriptError) {
                    layer._scriptError = true;
                    this.log(`[SCENE] Script ${instance.id} gagal: ${e.message}`);
                }
            }
        }
        // Kecepatan transform per frame (px, derajat, delta skala) untuk motion
        // blur. dt di luar rentang wajar (seek/lag) -> 0 supaya tidak meledak.
        this._measureVelocity(layer, pool, el.transform.angle, localSeconds);
        el._velocity = pool.vel;
        return el;
    }

    _measureVelocity(layer, pool, angle, localSeconds) {
        const vel = pool.vel;
        const prev = layer._prevXf || (layer._prevXf = { t: NaN, x: 0, y: 0, sx: 0, a: 0 });
        const timeMs = layer.startTime + localSeconds * 1000;
        if (prev.t === timeMs) return;
        const nominal = 1000 / ((this.scene && this.scene.fps) || 30);
        const dt = timeMs - prev.t;
        if (prev.t === prev.t && dt >= nominal * 0.25 && dt <= nominal * 4) {
            vel.x = pool.loc.x - prev.x;
            vel.y = pool.loc.y - prev.y;
            vel.scale = pool.scale.x - prev.sx;
            vel.angle = angle - prev.a;
        } else {
            vel.x = 0; vel.y = 0; vel.scale = 0; vel.angle = 0;
        }
        prev.t = timeMs;
        prev.x = pool.loc.x;
        prev.y = pool.loc.y;
        prev.sx = pool.scale.x;
        prev.a = angle;
    }

    _paramScalar(entry, instance, id, u) {
        for (const item of this._planFor(instance, entry).items) {
            if (item.id !== id || item.type === 'texture') continue;
            if (!item.channel) return item.fallback;
            return evalChannelInto(item.channel, u, this._paramScratch)[0] || 0;
        }
        return 0;
    }

    /** Integrates time-rate params (type="hz" / "rpm") over layer time like AM. */
    _integrateParam(item, u, localSeconds, spanSec) {
        const factor = item.valueType === 'rpm' ? 6.0 : 1.0;
        if (!item.channel) {
            const v = Array.isArray(item.fallback) ? item.fallback[0] : item.fallback;
            return (Number(v) || 0) * factor * localSeconds;
        }
        if (!item.channel.kfs || !item.channel.kfs.length) {
            return (item.channel.value[0] || 0) * factor * localSeconds;
        }
        let info = item._integral;
        if (!info) {
            const N = 128;
            const lut = new Float64Array(N + 1);
            const tmp = [0];
            let prev = evalChannelInto(item.channel, 0, tmp)[0] || 0;
            for (let i = 1; i <= N; i++) {
                const cur = evalChannelInto(item.channel, i / N, tmp)[0] || 0;
                lut[i] = lut[i - 1] + 0.5 * (prev + cur) / N;
                prev = cur;
            }
            info = item._integral = {
                lut,
                N,
                v0: evalChannelInto(item.channel, 0, tmp)[0] || 0,
                v1: evalChannelInto(item.channel, 1, tmp)[0] || 0
            };
        }
        if (spanSec <= 0) return 0;
        if (u <= 0) return info.v0 * factor * localSeconds;
        if (u >= 1) return (info.lut[info.N] * spanSec + info.v1 * (localSeconds - spanSec)) * factor;
        const pos = u * info.N;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const integ = info.lut[idx] + (info.lut[idx + 1] - info.lut[idx]) * frac;
        return integ * spanSec * factor;
    }

    /** Parameter untuk animator JS; objeknya dipakai ulang tiap frame. */
    _scriptParams(entry, instance, u, localSeconds = 0, spanSec = 0) {
        const items = this._planFor(instance, entry).items;
        const p = instance._paramObj || (instance._paramObj = {});
        const vec = this._paramScratch;
        for (const item of items) {
            const type = item.type;
            if (type === 'texture' || type === 'tip') continue;
            if (item.valueType === 'hz' || item.valueType === 'rpm') {
                p[item.id] = this._integrateParam(item, u, localSeconds, spanSec);
                continue;
            }
            const value = item.channel ? evalChannelInto(item.channel, u, vec) : item.fallback;
            let slot = p[item.id];
            if (type === 'point') {
                if (!slot || typeof slot !== 'object') slot = p[item.id] = { x: 0, y: 0 };
                slot.x = value[0];
                slot.y = value[1];
            } else if (type === 'xyz') {
                if (!slot || typeof slot !== 'object' || slot.z === undefined) slot = p[item.id] = { x: 0, y: 0, z: 0 };
                slot.x = value[0];
                slot.y = value[1];
                slot.z = value[2];
            } else if (type === 'color') {
                if (!slot || typeof slot !== 'object') slot = p[item.id] = { r: 0, g: 0, b: 0, a: 1 };
                slot.r = value[0];
                slot.g = value[1];
                slot.b = value[2];
                slot.a = value[3] === undefined ? 1 : value[3];
            } else if (type === 'switch') {
                p[item.id] = !!value[0];
            } else {
                p[item.id] = Array.isArray(value) ? value[0] : value;
            }
        }
        return p;
    }

    /** Rantai transform dari parent paling atas sampai layer itu sendiri. */
    _transformChain(layer, timeMs) {
        const chain = [layer];
        let node = layer.parentLayer;
        let guard = 0;
        while (node && guard++ < 16) {
            chain.push(node);
            node = node.parentLayer;
        }
        chain.reverse();
        if (chain.length === 1) return null;   // tidak ada parent -> jalur cepat
        return chain;
    }

    /** Transform parent (nullobj/group) dievaluasi di waktu scene; di luar
     *  window-nya keyframe ditahan seperti AM. */
    _parentU(layer, timeMs) {
        const span = layer.endTime - layer.startTime;
        if (span <= 0) return 0;
        const u = (timeMs - layer.startTime) / span;
        return u < 0 ? 0 : (u > 1 ? 1 : u);
    }

    _layerU(layer, timeMs) {
        if (timeMs < layer.startTime || timeMs > layer.endTime) return null;
        const span = layer.endTime - layer.startTime;
        return span > 0 ? (timeMs - layer.startTime) / span : 0;
    }

    _effectParamVal(inst, name, u, fallback) {
        if (!inst) return fallback;
        const p = inst.params.find((x) => x.id === name);
        if (!p) return fallback;
        const val = evalScalar(p.channel, u);
        return Number.isFinite(val) ? val : fallback;
    }

    _quantizeLayerTime(layer, timeMs) {
        const tq = layer.effects.find((e) => !e.hidden && (e.id === 'com.alightcreative.effects.timequant' || e.shortId === 'timequant'));
        if (!tq) return timeMs;
        const span = layer.endTime - layer.startTime;
        const u = span > 0 ? (timeMs - layer.startTime) / span : 0;
        const steps = Math.max(1, this._effectParamVal(tq, 'stepsPerSecond', u, 5));
        return Math.floor((timeMs / 1000) * steps) / steps * 1000;
    }

    _drawLayer(layer, u, localSeconds, extraAlpha = 1) {
        if (layer._hidden || layer.hidden) return;
        const scene = this.scene;
        if (layer.fillVideo && !layer.fillImage) {
            const vid = this.videos.get(layer.fillVideo);
            if (!vid) {
                if (!layer._videoSkipped) {
                    layer._videoSkipped = true;
                    this.log(`[SCENE] Layer ${layer.id} pakai fillVideo (${layer.fillVideo}) - berkas video tidak ada di paket, layer dilewati.`);
                }
                return;
            }
            if (vid.readyState < 2) return;
        }
        const el = this._element(layer, u, localSeconds);
        const alpha = Math.max(0, Math.min(1, el.alpha * extraAlpha));
        // Layer transparan tidak perlu di-raster sama sekali.
        if (alpha <= 0.002) return;

        const layerAlpha = Math.max(0, Math.min(1, el.alpha * extraAlpha * this._parentAlpha(layer, localSeconds)));
        if (layerAlpha <= 0.002) return;

        const size = this._contentSize(layer, scene, u);
        const k = this.workHeight / scene.height;
        const ctx = this.rasterCtx;
        ctx._baseScale = 1;

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.save();
        const matrix = this._applyTransforms(ctx, layer, el, k, localSeconds);
        if (!matrix) { ctx.restore(); return; }
        layer._scene = scene;
        layer._subTimeMs = localSeconds * 1000;
        layer._subSpanMs = layer.endTime - layer.startTime;
        const px = this._contentPx(layer, size);
        buildLayerSpace(this._layerSpace, matrix, px[0], px[1], this.workWidth, this.workHeight);

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this.workWidth, this.workHeight);
        ctx.restore();
        this._rasterizeLayer(layer, size, ctx, el, 0, u);
        ctx.restore();

        const texture = this._runChain(layer, u, localSeconds, this.workWidth, this.workHeight, el._velocity);

        const gl = this.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.fbo);
        gl.viewport(0, 0, this.workWidth, this.workHeight);
        gl.enable(gl.BLEND);
        const blend = this._blendFor(layer.blendMode);
        gl.blendFunc(blend[0], blend[1]);
        gl.useProgram(this.blitProgram);
        this._bindQuad(this.blitAttribs);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        if (this.blitUniforms.u_image) gl.uniform1i(this.blitUniforms.u_image, 0);
        if (this.blitUniforms.u_alpha) gl.uniform1f(this.blitUniforms.u_alpha, layerAlpha);
        if (this.blitUniforms.u_transform) gl.uniformMatrix3fv(this.blitUniforms.u_transform, false, IDENTITY_MAT3);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
        gl.disable(gl.BLEND);
    }

    /**
     * Terapkan transform parent (kalau ada) lalu transform layer. Layer anak
     * memakai ruang koordinat parent, jadi urutannya: parent dulu, baru anak.
     */
    _worldZ(layer, el, timeMs) {
        let wz = (el && el.transform && el.transform.location && el.transform.location.z) || 0;
        let node = layer.parentLayer;
        let guard = 0;
        while (node && guard++ < 16) {
            const pel = this._element(node, this._parentU(node, timeMs), (timeMs - node.startTime) / 1000);
            wz += (pel && pel.transform && pel.transform.location && pel.transform.location.z) || 0;
            node = node.parentLayer;
        }
        return wz;
    }

    _perspectiveScale(layer, wz) {
        if (!wz) return 1;
        const sc = layer._scene || this.scene;
        const F = ((sc && sc.height) || 720) * 0.8660254;
        const denom = F + wz;
        return denom > 1e-3 ? F / denom : 0;
    }

    _applyTransforms(ctx, layer, el, k, localSeconds) {
        const timeMs = layer.startTime + localSeconds * 1000;
        const wz = this._worldZ(layer, el, timeMs);
        const p = this._perspectiveScale(layer, wz);
        if (p <= 0) return null;

        MAT_ACC[0] = 1; MAT_ACC[1] = 0; MAT_ACC[2] = 0;
        MAT_ACC[3] = 1; MAT_ACC[4] = 0; MAT_ACC[5] = 0;
        if (p !== 1) {
            const sc = layer._scene || this.scene;
            const cx = (((sc && sc.width) || 720) * k) / 2;
            const cy = (((sc && sc.height) || 720) * k) / 2;
            ctx.translate(cx, cy);
            ctx.scale(p, p);
            ctx.translate(-cx, -cy);
            MAT_ACC[0] = p; MAT_ACC[3] = p;
            MAT_ACC[4] = cx * (1 - p); MAT_ACC[5] = cy * (1 - p);
        }

        const chain = this._transformChain(layer);
        if (!chain) {
            this._applyOneTransform(ctx, el, k, MAT_NODE);
            mat2x3MulInto(MAT_ACC, MAT_ACC, MAT_NODE);
            return MAT_ACC;
        }
        const ph = layer.effects.find((e) => !e.hidden && (e.id === 'com.alightcreative.effects.parenthelper' || e.shortId === 'parenthelper'));
        const span = layer.endTime - layer.startTime;
        const uLayer = span > 0 ? (timeMs - layer.startTime) / span : 0;
        const sMode = ph ? Math.round(this._effectParamVal(ph, 'scaleMode', uLayer, 0)) : 0;
        const rMode = ph ? Math.round(this._effectParamVal(ph, 'rotateMode', uLayer, 0)) : 0;
        const sWeight = ph ? this._effectParamVal(ph, 'scaleWeight', uLayer, 1) : 1;
        const rWeight = ph ? this._effectParamVal(ph, 'rotateWeight', uLayer, 1) : 1;
        for (const node of chain) {
            let el2 = node === layer
                ? el
                : this._element(node, this._parentU(node, timeMs), (timeMs - node.startTime) / 1000);
            if (node !== layer && ph && (sMode !== 0 || rMode !== 0)) {
                const t = el2.transform;
                const sx = sMode === 1 ? 1 : (sMode === 2 ? 1 + (t.scale.x - 1) * sWeight : t.scale.x);
                const sy = sMode === 1 ? 1 : (sMode === 2 ? 1 + (t.scale.y - 1) * sWeight : t.scale.y);
                const ang = rMode === 1 ? 0 : (rMode === 2 ? t.angle * rWeight : t.angle);
                el2 = { transform: { location: t.location, scale: { x: sx, y: sy }, angle: ang } };
            }
            this._applyOneTransform(ctx, el2, k, MAT_NODE);
            mat2x3MulInto(MAT_ACC, MAT_ACC, MAT_NODE);
        }
        return MAT_ACC;
    }

    /** Terapkan satu transform ke ctx dan kembalikan matriksnya lewat argumen out. */
    _applyOneTransform(ctx, el, k, out) {
        const t = el.transform;
        const tx = t.location.x * k;
        const ty = t.location.y * k;
        const px = (t.pivot ? t.pivot.x : 0) * k;
        const py = (t.pivot ? t.pivot.y : 0) * k;
        const sx = t.scale.x || 1e-4;
        const sy = t.scale.y || 1e-4;
        const rad = (t.angle * Math.PI) / 180;
        const cs = Math.cos(rad);
        const sn = Math.sin(rad);
        ctx.translate(tx + px, ty + py);
        if (t.angle) ctx.rotate(rad);
        ctx.scale(sx, sy);
        if (px || py) ctx.translate(-px, -py);
        if (out) {
            const a = cs * sx;
            const b = sn * sx;
            const c = -sn * sy;
            const d = cs * sy;
            out[0] = a; out[1] = b;
            out[2] = c; out[3] = d;
            out[4] = (tx + px) - (a * px + c * py);
            out[5] = (ty + py) - (b * px + d * py);
        }
        return out;
    }

    /** Opacity parent menurun ke anak (nullobj transparan = anak transparan). */
    _parentAlpha(layer, localSeconds) {
        let node = layer.parentLayer;
        let alpha = 1;
        let guard = 0;
        while (node && guard++ < 16) {
            const timeMs = layer.startTime + localSeconds * 1000;
            const el = this._element(node, this._parentU(node, timeMs), (timeMs - node.startTime) / 1000);
            alpha *= el.alpha;
            node = node.parentLayer;
        }
        return alpha;
    }

    renderAt(timeMs) {
        if (!this.scene) return;
        const gl = this.gl;
        this.workWidth = this.baseWidth;
        this.workHeight = this.baseHeight;
        this.timeMs = timeMs;
        this.stats = { layers: 0, passes: 0 };

        this.sceneTarget = this._targetsFor(this.workWidth, this.workHeight, 'scene:').a;

        gl.bindFramebuffer(gl.FRAMEBUFFER, this.sceneTarget.fbo);
        gl.viewport(0, 0, this.workWidth, this.workHeight);
        gl.disable(gl.BLEND);
        const bg = this.scene.bgcolor;
        gl.clearColor(bg[0], bg[1], bg[2], bg[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const activeLayers = [];
        for (const layer of this.scene.layers) {
            if (this.hiddenLayers && this.hiddenLayers.has(layer.id)) continue;
            const layerTimeMs = this._quantizeLayerTime(layer, timeMs);
            const u = this._layerU(layer, layerTimeMs);
            if (u === null) continue;
            const el = this._element(layer, u, (layerTimeMs - layer.startTime) / 1000);
            const wz = this._worldZ(layer, el, layerTimeMs);
            activeLayers.push({ layer, layerTimeMs, u, wz, idx: activeLayers.length });
        }
        if (activeLayers.some((x) => x.wz !== 0)) {
            activeLayers.sort((a, b) => (Math.abs(b.wz - a.wz) > 1e-3 ? b.wz - a.wz : a.idx - b.idx));
        }

        for (const item of activeLayers) {
            const { layer, layerTimeMs, u } = item;
            this.stats.layers++;

            const echo = layer.effects.find((e) => !e.hidden && (e.id === 'com.alightcreative.effects.repeat.echokf' || e.shortId === 'echokf'));
            const echoCount = echo ? Math.min(20, Math.max(0, Math.round(this._effectParamVal(echo, 'count', u, 1)))) : 0;
            const echoSec = echo ? this._effectParamVal(echo, 'seconds', u, 0.5) : 0;
            if (echo && echoCount > 0 && Math.abs(echoSec) > 1e-4) {
                const echoAlpha = Math.max(0, Math.min(1, this._effectParamVal(echo, 'alpha', u, 1)));
                const echoMode = Math.round(this._effectParamVal(echo, 'mode', u, 1));
                const drawGhosts = () => {
                    for (let i = echoCount; i >= 1; i--) {
                        const gt = layerTimeMs - i * echoSec * 1000;
                        const gu = this._layerU(layer, gt);
                        if (gu === null) continue;
                        this._drawLayer(layer, gu, (gt - layer.startTime) / 1000, Math.pow(echoAlpha, i));
                    }
                };
                if (echoMode === 1) drawGhosts();
                this._drawLayer(layer, u, (layerTimeMs - layer.startTime) / 1000, 1);
                if (echoMode !== 1) drawGhosts();
            } else {
                this._drawLayer(layer, u, (layerTimeMs - layer.startTime) / 1000, 1);
            }
        }

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, this.workWidth, this.workHeight);
        gl.disable(gl.BLEND);
        gl.useProgram(this.blitProgram);
        this._bindQuad(this.blitAttribs);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.sceneTarget.tex);
        if (this.blitUniforms.u_image) gl.uniform1i(this.blitUniforms.u_image, 0);
        if (this.blitUniforms.u_alpha) gl.uniform1f(this.blitUniforms.u_alpha, 1);
        if (this.blitUniforms.u_transform) gl.uniformMatrix3fv(this.blitUniforms.u_transform, false, IDENTITY_MAT3);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
}
