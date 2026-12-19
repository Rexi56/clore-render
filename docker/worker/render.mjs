#!/usr/bin/env node
/**
 * render.mjs — worker render headless render-alight-motion untuk server GPU (CCS Cloud).
 *
 * Tanpa dependensi npm: bicara ke Chrome lewat CDP (DevTools Protocol)
 * memakai WebSocket global Node 22+.
 *
 * Pakai:
 *   node render.mjs <link-preset-alight-motion> [output.webm]
 *   node render.mjs --job-file <job.json> [output.webm]
 *        job.json: { preset_url } ATAU { xmlFiles:[{name,text}] },
 *        opsional photos:[{index,url}], audio:{url,startSec}|{remove:true}
 *   node render.mjs --check-only        # cuma cek renderer WebGL, tanpa render
 *
 * Env opsional:
 *   CHROME_BIN          path binary Chrome (default: cari google-chrome dll)
 *   RENDER_TIMEOUT_MIN  timeout ekspor dalam menit (default 30)
 *   LOAD_TIMEOUT_SEC    timeout muat preset dalam detik (default 240)
 *   ALLOW_SOFTWARE=1    jangan gagal keras bila renderer software (SwiftShader/llvmpipe)
 *   KEEP_PROXY=1        jangan unset env proxy untuk proses anak
 *   ANGLE_BACKEND       vulkan (default) | gl-egl
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.join(HERE, 'app');
const OUTPUT_DIR = path.join(HERE, 'output');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check-only');
const jobFileIdx = args.indexOf('--job-file');
const jobFile = jobFileIdx >= 0 ? args[jobFileIdx + 1] : '';
const positional = args.filter((a, i) => !a.startsWith('--') && i !== jobFileIdx + 1);
let job = null;
if (jobFile) {
  try { job = JSON.parse(fs.readFileSync(jobFile, 'utf8')); }
  catch (e) { console.error('job-file tidak terbaca: ' + e.message); process.exit(2); }
}
// Bila --job-file dipakai, positional[0] adalah path output, BUKAN link preset.
// (Bug 2026-12-19: job XML memperlakukan output.webm sebagai preset_url -> "URL tidak valid".)
const presetLink = job ? (job.preset_url || '') : (positional[0] || '');
const outputArg = job ? (positional[0] || '') : (positional[1] || '');

if (!checkOnly && !presetLink && !(job && Array.isArray(job.xmlFiles) && job.xmlFiles.length)) {
  console.error('Pakai: node render.mjs <link-preset> [output.webm]');
  console.error('       node render.mjs --job-file <job.json> [output.webm]');
  console.error('       node render.mjs --check-only');
  process.exit(2);
}
if (typeof WebSocket !== 'function') {
  console.error('Butuh Node 22+ (WebSocket global). Node sekarang: ' + process.version);
  console.error('Jalankan bash setup.sh dulu.');
  process.exit(2);
}

const LOAD_TIMEOUT_MS = (Number(process.env.LOAD_TIMEOUT_SEC) || 240) * 1000;
const RENDER_TIMEOUT_MS = (Number(process.env.RENDER_TIMEOUT_MIN) || 30) * 60 * 1000;
const ALLOW_SOFTWARE = process.env.ALLOW_SOFTWARE === '1';
const ANGLE_BACKEND = process.env.ANGLE_BACKEND || 'vulkan';

const log = (...a) => console.log('[worker]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  if (process.env.KEEP_PROXY !== '1') {
    // Mesin CCS memasang proxy socks5h://127.0.0.1:1080 yang tidak dimengerti
    // apt dan bikin Chrome/Node gagal egress. Direct terbukti jalan.
    for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) delete env[k];
  }
  return env;
}

function findChrome() {
  const candidates = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
  for (const bin of candidates) {
    const r = spawnSync('which', [bin], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
    if (bin.includes('/') && fs.existsSync(bin)) return bin;
  }
  return null;
}

// ---------------------------------------------------------------- CDP client
class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(new Error('WebSocket CDP gagal: ' + (e.message || e.type || 'error')));
      this.ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else res(msg.result || {});
        } else if (msg.method && this.listeners.has(msg.method)) {
          for (const fn of this.listeners.get(msg.method)) { try { fn(msg.params || {}); } catch {} }
        }
      };
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('evaluate gagal: ' + ((d.exception && d.exception.description) || d.text || 'unknown'));
    }
    return r.result ? r.result.value : undefined;
  }
  close() { try { this.ws.close(); } catch {} }
}

// ---------------------------------------------------------------- server app
async function startAppServer() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const port = 18080 + Math.floor(Math.random() * 2000);
    const child = spawn(process.execPath, ['server.js'], {
      cwd: APP_DIR,
      env: childEnv({ PORT: String(port), HOST: '127.0.0.1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let exited = false;
    child.on('exit', () => { exited = true; });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !exited) {
      try {
        const res = await fetch(base + '/', { signal: AbortSignal.timeout(2000) });
        if (res.ok) { log(`server app jalan di ${base}`); return { child, base }; }
      } catch {}
      await sleep(300);
    }
    try { child.kill('SIGKILL'); } catch {}
  }
  throw new Error('server app (app/server.js) tidak mau naik');
}

// ---------------------------------------------------------------- chrome
async function startChrome(chromeBin) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-render-chrome-'));
  const flags = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-sandbox',
    '--disable-dev-shm-usage',
    // Flag GPU yang terbukti jalan di CCS RTX 3060 (2026-12-19):
    '--use-gl=angle',
    `--use-angle=${ANGLE_BACKEND}`,
    '--ignore-gpu-blocklist',
    '--enable-gpu',
    '--window-size=1280,1600',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',
    '--hide-scrollbars',
    '--no-first-run',
    '--disable-extensions',
    'about:blank',
  ];
  const child = spawn(chromeBin, flags, { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-4000); });
  child.stdout.on('data', () => {});

  // Chrome menulis port debugging ke <profile>/DevToolsActivePort
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 30000;
  let port = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('Chrome mati saat start:\n' + stderrTail);
    try {
      const txt = fs.readFileSync(portFile, 'utf8').trim().split('\n')[0];
      if (txt) { port = Number(txt); break; }
    } catch {}
    await sleep(200);
  }
  if (!port) { try { child.kill('SIGKILL'); } catch {} throw new Error('Chrome tidak membuka port debugging:\n' + stderrTail); }

  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget) throw new Error('tidak ada target page di Chrome');
  log(`Chrome: ${version.Browser || chromeBin}`);
  return { child, profileDir, browserWs: version.webSocketDebuggerUrl, pageWs: pageTarget.webSocketDebuggerUrl };
}

async function checkRenderer(page) {
  const info = await page.evaluate(`(() => {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return { ok: false, renderer: null, vendor: null };
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      ok: true,
      renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      version: gl.getParameter(gl.VERSION),
    };
  })()`);
  log('renderer WebGL: ' + (info && info.renderer ? info.renderer : '(tidak tersedia)'));
  const r = String((info && info.renderer) || '');
  const software = !info || !info.ok || /swiftshader|llvmpipe|software/i.test(r);
  if (software && !ALLOW_SOFTWARE) {
    throw new Error(
      'RENDERER SOFTWARE / WebGL tidak tersedia — GPU tidak kepakai, render dibatalkan.\n' +
      '  renderer: ' + (r || '(kosong)') + '\n' +
      '  Periksa: bash setup.sh sudah jalan? (libegl1 libgl1 libvulkan1)\n' +
      '  Coba juga ANGLE_BACKEND=gl-egl node render.mjs ...'
    );
  }
  if (software) log('PERINGATAN: renderer software, lanjut karena ALLOW_SOFTWARE=1');
  return info;
}

// ---------------------------------------------------------------- unduh hasil
async function waitForDownload(browser, page, timeoutMs) {
  // Jalur utama: Browser.setDownloadBehavior -> klik link download di #expResult.
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const before = new Set(fs.readdirSync(OUTPUT_DIR));
  let downloadState = null;
  if (browser) {
    try {
      await browser.send('Browser.setDownloadBehavior', {
        behavior: 'allow', downloadPath: OUTPUT_DIR, eventsEnabled: true,
      });
      browser.on('Browser.downloadProgress', (p) => { downloadState = p.state; });
    } catch (e) {
      log('setDownloadBehavior gagal (' + e.message + '), akan pakai fallback blob');
    }
  }
  await page.evaluate(`document.querySelector('#expResult a[download]').click()`);

  const deadline = Date.now() + timeoutMs;
  let lastSize = -1, stableSince = 0;
  while (Date.now() < deadline) {
    const fresh = fs.readdirSync(OUTPUT_DIR).filter((f) => !before.has(f) && !f.endsWith('.crdownload'));
    if (fresh.length) {
      const file = path.join(OUTPUT_DIR, fresh[0]);
      const size = fs.statSync(file).size;
      if (size === lastSize && size > 0) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= 1000 || downloadState === 'completed') return file;
      } else { lastSize = size; stableSince = 0; }
    }
    if (downloadState === 'canceled') break;
    await sleep(500);
  }
  return null;
}

async function fetchBlobFallback(page, destFile) {
  // Fallback: baca blob hasil ekspor dari halaman, kirim per potongan base64.
  log('fallback: mengambil blob hasil ekspor langsung dari halaman...');
  const meta = await page.evaluate(`(async () => {
    const a = document.querySelector('#expResult a[download]');
    const res = await fetch(a.href);
    const buf = await res.arrayBuffer();
    window.__amBlob = new Uint8Array(buf);
    return { size: buf.byteLength, name: a.download };
  })()`);
  const CHUNK = 3 * 1024 * 1024; // kelipatan 3 agar base64 bersih per potongan
  const out = fs.createWriteStream(destFile);
  for (let off = 0; off < meta.size; off += CHUNK) {
    const b64 = await page.evaluate(`(() => {
      const slice = window.__amBlob.subarray(${off}, ${Math.min(off + CHUNK, meta.size)});
      let bin = '';
      for (let i = 0; i < slice.length; i += 32768) {
        bin += String.fromCharCode.apply(null, slice.subarray(i, i + 32768));
      }
      return btoa(bin);
    })()`);
    out.write(Buffer.from(b64, 'base64'));
  }
  await new Promise((resolve) => out.end(resolve));
  await page.evaluate('delete window.__amBlob').catch(() => {});
  return destFile;
}

// ---------------------------------------------------------------- main
async function main() {
  const chromeBin = findChrome();
  if (!chromeBin) throw new Error('Chrome tidak ditemukan. Jalankan bash setup.sh dulu.');
  log('chrome binary: ' + chromeBin);

  const tStart = Date.now();
  const server = checkOnly ? null : await startAppServer();
  const chrome = await startChrome(chromeBin);
  const page = new Cdp(chrome.pageWs);
  let browser = null;
  try {
    await page.connect();
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    page.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (text) log('[console]', text.slice(0, 300));
    });

    const rendererInfo = await checkRenderer(page);
    if (checkOnly) {
      log('check-only selesai: renderer OK.');
      return;
    }

    try {
      browser = new Cdp(chrome.browserWs);
      await browser.connect();
    } catch { browser = null; }

    // Media custom di-fetch di Node (tanpa CORS, URL tidak masuk halaman/log),
    // lalu disuntik sebagai base64 lewat CDP setelah preset siap.
    const resolveMedia = async (item, defaultMime) => {
      if (!item || item.reset || item.remove) return item;
      if (!item.url) return item;
      const res = await fetch(item.url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error('gagal ambil media custom: HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 25 * 1024 * 1024) throw new Error('media custom terlalu besar (maks 25 MB)');
      const mime = (res.headers.get('content-type') || defaultMime).split(';')[0].trim();
      const { url: _drop, ...rest } = item;
      return { ...rest, base64: buf.toString('base64'), mime };
    };
    let customPhotos = null, customAudio = null;
    if (job && Array.isArray(job.photos) && job.photos.length) {
      customPhotos = [];
      for (const ph of job.photos) customPhotos.push(await resolveMedia(ph, 'image/png'));
    }
    if (job && job.audio) customAudio = await resolveMedia(job.audio, 'audio/mpeg');

    const isXmlJob = !presetLink && job && Array.isArray(job.xmlFiles) && job.xmlFiles.length;
    const url = presetLink
      ? `${server.base}/?url=${encodeURIComponent(presetLink)}`
      : `${server.base}/`;
    log(isXmlJob ? 'membuka preset dari XML (' + job.xmlFiles.length + ' file)' : 'membuka preset: ' + presetLink);
    await page.send('Page.navigate', { url });
    if (isXmlJob) {
      // Tunggu hook halaman siap, lalu muat XML lewat __AM_CUSTOM.loadXmlFiles.
      const hookDeadline = Date.now() + 30000;
      let hookReady = false;
      while (Date.now() < hookDeadline) {
        hookReady = await page.evaluate('!!(window.__AM_CUSTOM && window.__AM_CUSTOM.loadXmlFiles)').catch(() => false);
        if (hookReady) break;
        await sleep(500);
      }
      if (!hookReady) throw new Error('hook __AM_CUSTOM tidak muncul di halaman');
      const payload = JSON.stringify(job.xmlFiles);
      await page.evaluate(`window.__AM_CUSTOM.loadXmlFiles(${payload})`)
        .catch((e) => { throw new Error('preset gagal dimuat: ' + e.message); });
    }

    // Tunggu scene siap: tombol Ekspor aktif. Gagal bila #state berisi "gagal".
    const loadDeadline = Date.now() + LOAD_TIMEOUT_MS;
    let sceneInfo = null;
    let lastState = '';
    while (Date.now() < loadDeadline) {
      const s = await page.evaluate(`(() => ({
        state: document.getElementById('state')?.textContent || '',
        expInfo: document.getElementById('expInfo')?.textContent || '',
        subtitle: document.getElementById('subtitle')?.textContent || '',
        expDisabled: document.getElementById('expStart')?.disabled ?? true,
      }))()`).catch(() => null);
      if (s) {
        if (s.state && s.state !== lastState) { lastState = s.state; log('state: ' + s.state.replace(/\n/g, ' | ')); }
        if (/^gagal/i.test(s.state.trim())) throw new Error('preset gagal dimuat: ' + s.state);
        if (!s.expDisabled) { sceneInfo = s; break; }
      }
      await sleep(1000);
    }
    if (!sceneInfo) throw new Error('timeout menunggu preset dimuat (' + (LOAD_TIMEOUT_MS / 1000) + ' detik). State terakhir: ' + lastState);
    log('preset siap: ' + sceneInfo.subtitle);
    log(sceneInfo.expInfo);

    if (customPhotos) {
      const r = await page.evaluate(`window.__AM_CUSTOM.replacePhotos(${JSON.stringify(customPhotos)})`);
      log('foto custom diterapkan: ' + (r && r.replaced) + '/' + customPhotos.length + ' slot');
    }
    if (customAudio) {
      const r = await page.evaluate(`window.__AM_CUSTOM.setAudio(${JSON.stringify(customAudio)})`);
      log('audio custom diterapkan, hasAudio=' + (r && r.hasAudio));
    }

    // Picu ekspor.
    const tExport = Date.now();
    await page.evaluate(`document.getElementById('expStart').click()`);
    log('ekspor dimulai...');

    const renderDeadline = Date.now() + RENDER_TIMEOUT_MS;
    let lastStats = '', lastPrint = 0, finalStats = '';
    while (Date.now() < renderDeadline) {
      const s = await page.evaluate(`(() => ({
        stats: document.getElementById('expStats')?.textContent || '',
        hasResult: !!document.querySelector('#expResult a[download]'),
        resultName: document.querySelector('#expResult a[download]')?.download || '',
      }))()`).catch(() => null);
      if (s) {
        if (/^GAGAL/i.test(s.stats.trim())) throw new Error('ekspor gagal: ' + s.stats);
        if (/^dibatalkan/i.test(s.stats.trim())) throw new Error('ekspor dibatalkan: ' + s.stats);
        if (s.stats !== lastStats && Date.now() - lastPrint >= 5000) {
          lastStats = s.stats; lastPrint = Date.now();
          log('progress: ' + s.stats);
        }
        if (s.hasResult) { finalStats = s.stats; var resultName = s.resultName; break; }
      }
      await sleep(1000);
    }
    if (!finalStats) throw new Error('timeout ekspor (' + (RENDER_TIMEOUT_MS / 60000) + ' menit). Progress terakhir: ' + lastStats);
    const exportMs = Date.now() - tExport;
    log('ekspor selesai di halaman: ' + finalStats);

    // Ambil file hasil.
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const wantedName = outputArg
      ? path.basename(outputArg)
      : (resultName || 'hasil.webm');
    const destFile = path.isAbsolute(outputArg) ? outputArg : path.join(OUTPUT_DIR, wantedName);

    let got = await waitForDownload(browser, page, 20000);
    if (!got) got = await fetchBlobFallback(page, destFile);
    if (got !== destFile) {
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      fs.renameSync(got, destFile);
    }
    const size = fs.statSync(destFile).size;
    if (!size) throw new Error('file hasil kosong: ' + destFile);

    // Statistik akhir.
    const framesMatch = finalStats.match(/(\d+)\s*frame/);
    const frames = framesMatch ? Number(framesMatch[1]) : 0;
    const resMatch = sceneInfo.expInfo.match(/(\d+x\d+)\s*@\s*(\d+)\s*fps/i);
    console.log('');
    console.log('=== HASIL RENDER ===');
    console.log('renderer   : ' + (rendererInfo.renderer || '-'));
    console.log('resolusi   : ' + (resMatch ? resMatch[1] : '-'));
    console.log('fps        : ' + (resMatch ? resMatch[2] : '-'));
    console.log('total frame: ' + (frames || '-'));
    console.log('ms/frame   : ' + (frames ? (exportMs / frames).toFixed(1) + ' (rata-rata ekspor)' : '-'));
    console.log('lama ekspor: ' + (exportMs / 1000).toFixed(1) + ' detik');
    console.log('lama total : ' + ((Date.now() - tStart) / 1000).toFixed(1) + ' detik');
    console.log('file       : ' + destFile + ' (' + (size / 1048576).toFixed(2) + ' MB)');
  } finally {
    page.close();
    if (browser) browser.close();
    try { chrome.child.kill('SIGKILL'); } catch {}
    if (server) try { server.child.kill('SIGKILL'); } catch {}
    await sleep(300);
    try { fs.rmSync(chrome.profileDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((e) => {
  console.error('[worker] GAGAL: ' + e.message);
  process.exit(1);
});
