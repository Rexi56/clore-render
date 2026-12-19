/**
 * GLSL Shader Transpiler & Runtime Helpers for Alight Motion Effects.
 * Supports WebGL2 (GLSL ES 3.00) and WebGL1 (GLSL ES 1.00).
 */

const GLSL_RESERVED = new Set([
    // Keywords
    'attribute', 'const', 'uniform', 'varying', 'buffer', 'shared', 'coherent',
    'volatile', 'restrict', 'readonly', 'writeonly', 'layout', 'centroid', 'flat',
    'smooth', 'noperspective', 'patch', 'sample', 'break', 'continue', 'do', 'for',
    'while', 'switch', 'case', 'default', 'if', 'else', 'subroutine', 'in', 'out',
    'inout', 'float', 'double', 'int', 'void', 'bool', 'true', 'false', 'invariant',
    'discard', 'return', 'mat2', 'mat3', 'mat4', 'dmat2', 'dmat3', 'dmat4',
    'mat2x2', 'mat2x3', 'mat2x4', 'mat3x2', 'mat3x3', 'mat3x4', 'mat4x2', 'mat4x3', 'mat4x4',
    'vec2', 'vec3', 'vec4', 'ivec2', 'ivec3', 'ivec4', 'bvec2', 'bvec3', 'bvec4',
    'uint', 'uvec2', 'uvec3', 'uvec4', 'lowp', 'mediump', 'highp', 'precision',
    'sampler1D', 'sampler2D', 'sampler3D', 'samplerCube', 'sampler2DShadow',
    'samplerCubeShadow', 'sampler2DArray', 'isampler2D', 'usampler2D',
    'struct', 'common', 'partition', 'active', 'asm', 'class', 'union', 'enum',
    'typedef', 'template', 'this', 'packed', 'goto', 'inline', 'noinline', 'public',
    'static', 'extern', 'external', 'interface', 'long', 'short', 'half', 'fixed',
    'unsigned', 'superp', 'input', 'output', 'hvec2', 'hvec3', 'hvec4',
    'fvec2', 'fvec3', 'fvec4', 'filter', 'texture', 'texture2D',
    // Built-in functions that can collide with param names
    'main', 'step', 'mix', 'clamp', 'length', 'distance', 'dot', 'cross',
    'normalize', 'reflect', 'refract', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan',
    'pow', 'exp', 'log', 'exp2', 'log2', 'sqrt', 'inversesqrt', 'abs', 'sign',
    'floor', 'ceil', 'fract', 'mod', 'min', 'max', 'smoothstep', 'radians', 'degrees',
    'inverse', 'transpose', 'determinant', 'round', 'trunc', 'isnan', 'isinf',
    'dFdx', 'dFdy', 'fwidth'
]);

// Identifiers in AM shaders that are reserved in GLSL ES 3.00 as variable/param names
const LOCAL_RESERVED = ['sample', 'smooth', 'filter', 'texture'];

const GLSL_TYPE_BY_PARAM = {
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

export function getUniformNames(effect) {
    const map = new Map();
    if (!effect || !effect.params) return map;
    for (const param of effect.params) {
        if (param.type === 'texture') continue;
        if (GLSL_RESERVED.has(param.id)) {
            map.set(param.id, `ac_p_${param.id}`);
        }
    }
    return map;
}

export function buildPlainVertexShader(webglVersion = 2) {
    if (webglVersion >= 2) {
        return `#version 300 es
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
`;
    }
    return `precision highp float;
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

export function buildPlainFragmentShader(webglVersion = 2) {
    if (webglVersion >= 2) {
        return `#version 300 es
precision highp float;
in vec2 v_texCoord;
out vec4 acFragColor;
uniform sampler2D u_image;
uniform float u_alpha;
void main() {
    vec4 c = texture(u_image, v_texCoord);
    acFragColor = vec4(c.rgb, c.a * u_alpha);
}
`;
    }
    return `precision highp float;
varying vec2 v_texCoord;
uniform sampler2D u_image;
uniform float u_alpha;
void main() {
    vec4 c = texture2D(u_image, v_texCoord);
    gl_FragColor = vec4(c.rgb, c.a * u_alpha);
}
`;
}

function buildStandardUniformDecls() {
    return `uniform vec2 acLayerSize;
uniform vec2 acScreenSize;
uniform vec2 acLayerCenter;
uniform vec2 acLayerCenterNorm;
uniform vec2 acLayerSizeNorm;
uniform vec2 acLayerPivot;
uniform vec2 acPreviewSize;
uniform vec2 acProjectSize;
uniform vec2 acSceneScale;
uniform vec2 acVelocity;
uniform float acTime;
uniform float acAngularVelocity;
uniform float acScaleVelocity;
uniform int acPass;
uniform bool acShowGuides;
uniform mat4 acLayerToScreen;
uniform mat4 acScreenToLayer;`;
}

function buildParamUniformDecls(effect, uniformNames) {
    const lines = [];
    const declared = new Set();
    for (const param of effect.params || []) {
        if (param.type === 'texture') {
            const tName = `u_${param.id}_texture`;
            const sName = `u_${param.id}_size`;
            if (!declared.has(tName)) {
                lines.push(`uniform sampler2D ${tName};`);
                lines.push(`uniform vec2 ${sName};`);
                declared.add(tName);
            }
            continue;
        }
        const glslType = GLSL_TYPE_BY_PARAM[param.type];
        if (!glslType) continue;
        const uName = uniformNames.get(param.id) || param.id;
        if (!declared.has(uName)) {
            lines.push(`uniform ${glslType} ${uName};`);
            declared.add(uName);
        }
    }
    return lines.join('\n');
}

/**
 * Transform GLSL code while skipping // and /* *\/ comments so comments never
 * get accidentally mangled.
 */
function transformOutsideComments(code, fn) {
    let out = '';
    let i = 0;
    let segStart = 0;
    const len = code.length;
    while (i < len) {
        const ch = code[i];
        const next = code[i + 1];
        if (ch === '/' && next === '/') {
            if (i > segStart) out += fn(code.slice(segStart, i));
            const end = code.indexOf('\n', i + 2);
            if (end === -1) {
                out += code.slice(i);
                return out;
            }
            out += code.slice(i, end + 1);
            i = end + 1;
            segStart = i;
        } else if (ch === '/' && next === '*') {
            if (i > segStart) out += fn(code.slice(segStart, i));
            const end = code.indexOf('*/', i + 2);
            if (end === -1) {
                out += code.slice(i);
                return out;
            }
            out += code.slice(i, end + 2);
            i = end + 2;
            segStart = i;
        } else {
            i++;
        }
    }
    if (segStart < len) out += fn(code.slice(segStart));
    return out;
}

function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function preprocessShaderCode(rawCode, effect, uniformNames, stage, webglVersion) {
    const texIds = (effect.params || [])
        .filter((p) => p.type === 'texture')
        .map((p) => p.id);

    const definesCustomInverse = /\bmat4\s+inverse\s*\(/.test(rawCode);

    return transformOutsideComments(rawCode, (seg) => {
        let s = seg;

        // 1. Replace <texId>.texture and <texId>.size
        for (const id of texIds) {
            const esc = escapeRegExp(id);
            s = s.replace(new RegExp(`\\b${esc}\\.texture\\b`, 'g'), `u_${id}_texture`);
            s = s.replace(new RegExp(`\\b${esc}\\.size\\b`, 'g'), `u_${id}_size`);
        }

        // 2. Rename colliding parameter uniforms (not preceded by '.' and not followed by '(')
        for (const [orig, renamed] of uniformNames.entries()) {
            const esc = escapeRegExp(orig);
            s = s.replace(new RegExp(`(?<!\\.)\\b${esc}\\b(?!\\s*\\()`, 'g'), renamed);
        }

        // 3. Rename non-param GLSL ES reserved variable names (sample, smooth, filter, texture)
        for (const word of LOCAL_RESERVED) {
            if (uniformNames.has(word)) continue;
            s = s.replace(new RegExp(`(?<!\\.)\\b${word}\\b(?!\\s*\\()`, 'g'), `_ac_${word}`);
        }

        // 4. WebGL2 (GLSL ES 3.00) translations
        if (webglVersion >= 2) {
            s = s.replace(/\bvarying\s+/g, stage === 'vertex' ? 'out ' : 'in ');
            if (stage === 'fragment') {
                s = s.replace(/\bgl_FragColor\b/g, 'acFragColor');
            }
            s = s.replace(/\btexture2DCvCv\s*\(/g, 'texture(');
            s = s.replace(/\btexture2DCv\s*\(/g, 'texture(');
            s = s.replace(/\btexture2D\s*\(/g, 'texture(');
            if (definesCustomInverse) {
                s = s.replace(/(?<!\.)\binverse\b/g, '_ac_inverse');
            }
            s = s.replace(/(?<!\.)\bpow\s*\(/g, '_ac_pow(');
        } else {
            s = s.replace(/(?<!\.)\bpow\s*\(/g, '_ac_pow(');
        }

        return s;
    });
}

export function buildVertexShaderSource(effect, _log = () => {}, options = {}) {
    const webglVersion = options.webglVersion || 2;
    const isES3 = webglVersion >= 2;
    const uniformNames = getUniformNames(effect);
    const paramDecls = buildParamUniformDecls(effect, uniformNames);

    const header = isES3
        ? `#version 300 es
precision highp float;
in vec2 a_position;
in vec2 a_texCoord;
out vec2 acScreenNorm;
out vec2 acLayerNorm;`
        : `precision highp float;
attribute vec2 a_position;
attribute vec2 a_texCoord;
varying vec2 acScreenNorm;
varying vec2 acLayerNorm;`;

    const body = effect.vertexShader && effect.vertexShader.code
        ? preprocessShaderCode(effect.vertexShader.code, effect, uniformNames, 'vertex', webglVersion)
        : `void main() {\n    vertShaderInit();\n}`;

    return `${header}
${buildStandardUniformDecls()}
${paramDecls}

void vertShaderInit() {
    gl_Position = vec4(a_position, 0.0, 1.0);
    acScreenNorm = a_texCoord;
    acLayerNorm = (vec4(a_texCoord, 0.0, 1.0) * acScreenToLayer).xy;
}

${body}
`;
}

export function buildFragmentShaderSource(effect, _log = () => {}, options = {}) {
    const webglVersion = options.webglVersion || 2;
    const isES3 = webglVersion >= 2;
    const uniformNames = getUniformNames(effect);
    const paramDecls = buildParamUniformDecls(effect, uniformNames);

    const header = isES3
        ? `#version 300 es
precision highp float;
in vec2 acScreenNorm;
in vec2 acLayerNorm;
out vec4 acFragColor;`
        : `precision highp float;
varying vec2 acScreenNorm;
varying vec2 acLayerNorm;`;

    const compatHelpers = isES3
        ? `#define getTexSize(v) (v)
#define texture2DCv(s, uv) texture(s, uv)
#define texture2DCvCv(s, uv) texture(s, uv)
float saturate(float x) { return clamp(x, 0.0, 1.0); }
vec2 saturate(vec2 x) { return clamp(x, 0.0, 1.0); }
vec3 saturate(vec3 x) { return clamp(x, 0.0, 1.0); }
vec4 saturate(vec4 x) { return clamp(x, 0.0, 1.0); }
float _ac_pow(float a, float b) { return pow(max(a, 1e-6), b); }
vec2 _ac_pow(vec2 a, vec2 b) { return pow(max(a, vec2(1e-6)), b); }
vec2 _ac_pow(vec2 a, float b) { return pow(max(a, vec2(1e-6)), vec2(b)); }
vec3 _ac_pow(vec3 a, vec3 b) { return pow(max(a, vec3(1e-6)), b); }
vec3 _ac_pow(vec3 a, float b) { return pow(max(a, vec3(1e-6)), vec3(b)); }
vec4 _ac_pow(vec4 a, vec4 b) { return pow(max(a, vec4(1e-6)), b); }
vec4 _ac_pow(vec4 a, float b) { return pow(max(a, vec4(1e-6)), vec4(b)); }`
        : `#define getTexSize(v) (v)
#define texture2DCv(s, uv) texture2D(s, uv)
#define texture2DCvCv(s, uv) texture2D(s, uv)
float saturate(float x) { return clamp(x, 0.0, 1.0); }
vec2 saturate(vec2 x) { return clamp(x, 0.0, 1.0); }
vec3 saturate(vec3 x) { return clamp(x, 0.0, 1.0); }
vec4 saturate(vec4 x) { return clamp(x, 0.0, 1.0); }
float _ac_pow(float a, float b) { return pow(max(a, 1e-6), b); }
vec2 _ac_pow(vec2 a, vec2 b) { return pow(max(a, vec2(1e-6)), b); }
vec2 _ac_pow(vec2 a, float b) { return pow(max(a, vec2(1e-6)), vec2(b)); }
vec3 _ac_pow(vec3 a, vec3 b) { return pow(max(a, vec3(1e-6)), b); }
vec3 _ac_pow(vec3 a, float b) { return pow(max(a, vec3(1e-6)), vec3(b)); }
vec4 _ac_pow(vec4 a, vec4 b) { return pow(max(a, vec4(1e-6)), b); }
vec4 _ac_pow(vec4 a, float b) { return pow(max(a, vec4(1e-6)), vec4(b)); }`;

    const rawFrag = effect.shader ? effect.shader.code : 'void main() { gl_FragColor = vec4(0.0); }';
    const body = preprocessShaderCode(rawFrag, effect, uniformNames, 'fragment', webglVersion);

    return `${header}
${buildStandardUniformDecls()}
${paramDecls}
${compatHelpers}

${body}
`;
}
