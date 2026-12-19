#!/usr/bin/env node
/**
 * orchestrator.mjs — API render render-alight-motion di atas Clore.ai.
 *
 * Tanpa dependensi npm (http bawaan Node 22+).
 *
 * API publik (header x-api-key, salah satu dari env API_KEYS):
 *   POST /jobs            { preset_url } -> { job_id, status }
 *   GET  /jobs/:id        -> status + statistik
 *   GET  /jobs/:id/result -> file WebM (bila selesai)
 *   GET  /health          -> { ok, dry_run, queued, worker }
 *
 * API worker (header x-worker-secret = env WORKER_SECRET):
 *   POST /worker/register, POST /worker/heartbeat,
 *   GET  /worker/next?worker_id=, POST /worker/jobs/:id/result (raw WebM),
 *   POST /worker/jobs/:id/fail { kind: "infra"|"preset", error }
 *
 * Logika: job antre + tidak ada worker aktif -> pilih server Clore
 * termurah (GPU cocok pola, on-demand, mata uang CLORE_CURRENCY),
 * create_order image WORKER_IMAGE. Satu worker melayani job berurutan.
 * Idle > IDLE_TIMEOUT_MIN setelah job terakhir -> cancel_order.
 * Agent tidak register dalam STARTUP_TIMEOUT_MIN -> cancel, coba
 * server lain (maks MAX_WORKER_RETRIES). Job gagal infra: maks 1 retry.
 *
 * DRY_RUN=1: tidak memanggil Clore; order + worker disimulasikan lokal
 * agar alur antrean bisa dites ujung-ke-ujung tanpa saldo.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CloreClient, pickServer } from './clore-client.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const env = process.env;
const cfg = {
  port: Number(env.PORT) || 8787,
  host: env.HOST || '0.0.0.0',
  apiKeys: (env.API_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean),
  workerSecret: env.WORKER_SECRET || '',
  dryRun: env.DRY_RUN === '1',
  cloreToken: env.CLORE_API_TOKEN || '',
  currency: env.CLORE_CURRENCY || 'bitcoin',
  workerImage: env.WORKER_IMAGE || '',
  orchestratorUrl: (env.ORCHESTRATOR_URL || '').replace(/\/$/, ''),
  // Daftar model GPU yang diterima, dipilih termurah per hari di antara
  // kelas ini. GTX 1070 dinilai cukup untuk shader WebGL2 project ini;
  // RTX kelas atas overkill. Contoh: GPU_MODELS=GTX 1070,GTX 1080,RTX 2060,RTX 3060
  gpuModels: (env.GPU_MODELS || 'GTX 1070,GTX 1080,RTX 2060,RTX 3060')
    .split(',').map((x) => x.trim()).filter(Boolean),
  maxPricePerDay: Number(env.MAX_PRICE_PER_DAY) || 0,
  maxPriceUsdPerHour: Number(env.MAX_PRICE_USD_PER_HOUR ?? 0.05),
  btcUsdRate: Number(env.BTC_USD_RATE) || 0,
  minCpuCores: Number(env.MIN_CPU_CORES ?? 4),
  minRamGb: Number(env.MIN_RAM_GB ?? 8),
  minReliability: Number(env.MIN_RELIABILITY ?? 90),
  idleTimeoutMs: (Number(env.IDLE_TIMEOUT_MIN) || 12) * 60000,
  startupTimeoutMs: (Number(env.STARTUP_TIMEOUT_MIN) || 8) * 60000,
  maxWorkerRetries: Number(env.MAX_WORKER_RETRIES ?? 2),
  rentalHoursCap: Number(env.RENTAL_HOURS_CAP) || 3,
  dataDir: env.DATA_DIR || path.join(HERE, 'data'),
  dryRenderSec: Number(env.DRY_RENDER_SEC) || 3,
  dryIdleTimeoutMs: env.DRY_IDLE_TIMEOUT_SEC ? Number(env.DRY_IDLE_TIMEOUT_SEC) * 1000 : null,
};
if (cfg.dryIdleTimeoutMs) cfg.idleTimeoutMs = cfg.dryIdleTimeoutMs;

const log = (...a) => console.log('[orch]', ...a);
const now = () => Date.now();
const iso = (t) => (t ? new Date(t).toISOString() : null);

// ------------------------------------------------------------ persistensi
fs.mkdirSync(path.join(cfg.dataDir, 'results'), { recursive: true });
const jobsFile = path.join(cfg.dataDir, 'jobs.json');
let jobs = new Map();
try {
  for (const j of JSON.parse(fs.readFileSync(jobsFile, 'utf8'))) jobs.set(j.id, j);
  // Job yang sedang jalan saat restart tidak bisa dilanjutkan.
  for (const j of jobs.values()) {
    if (j.status === 'running' || j.status === 'queued') {
      j.status = 'queued'; j.worker_id = null;
    }
  }
} catch {}
function persist() {
  const tmp = jobsFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify([...jobs.values()], null, 1));
  fs.renameSync(tmp, jobsFile);
}

// ------------------------------------------------------------ state worker
// worker: null | { state:'starting'|'active'|'stopping', worker_id,
//   order_id, server_id, price_per_day, created_at, registered_at,
//   last_heartbeat, last_job_end_at, renderer, tried:Set }
let worker = null;
let workerRetries = 0;
const clore = cfg.dryRun ? null : new CloreClient(cfg.cloreToken || 'missing');

function publicJob(j) {
  return {
    job_id: j.id, status: j.status, preset_url: j.preset_url,
    created_at: iso(j.created_at), started_at: iso(j.started_at),
    finished_at: iso(j.finished_at), attempts: j.attempts,
    stats: j.stats || null, error: j.error || null,
    result_url: j.status === 'done' ? '/jobs/' + j.id + '/result' : null,
  };
}
const queuedJobs = () => [...jobs.values()].filter((j) => j.status === 'queued')
  .sort((a, b) => a.created_at - b.created_at);

// ------------------------------------------------------------ Clore order
async function findOrderId(serverId, createdAtMs) {
  // create_order tidak mengembalikan order id; cari di my_orders.
  const data = await clore.myOrders(false);
  const cands = (data.orders || [])
    .filter((o) => o.si === serverId && !o.expired && o.ct * 1000 >= createdAtMs - 120000)
    .sort((a, b) => b.ct - a.ct);
  return cands[0] ? cands[0].id : null;
}

async function startWorker(tried = new Set()) {
  const workerId = 'w-' + crypto.randomBytes(4).toString('hex');
  worker = {
    state: 'starting', worker_id: workerId, order_id: null, server_id: null,
    price_per_day: null, created_at: now(), registered_at: null,
    last_heartbeat: null, last_job_end_at: null, renderer: null, tried,
  };

  if (cfg.dryRun) {
    worker.server_id = 9001;
    worker.order_id = 900001;
    worker.price_per_day = 0.00001;
    log('[dry] order simulasi dibuat server=9001 order=900001 worker=' + workerId);
    // Worker simulasi register setelah 1 detik.
    setTimeout(() => {
      if (worker && worker.worker_id === workerId && worker.state === 'starting') {
        worker.state = 'active';
        worker.registered_at = now();
        worker.last_heartbeat = now();
        worker.last_job_end_at = now();
        worker.renderer = 'ANGLE (NVIDIA, Vulkan (NVIDIA GeForce RTX 3060)) [SIMULASI]';
        log('[dry] worker simulasi terdaftar, renderer OK');
        tick();
      }
    }, 1000);
    return;
  }

  const market = await clore.marketplace();
  const server = pickServer(market, {
    gpuModels: cfg.gpuModels, currency: cfg.currency,
    maxPricePerDay: cfg.maxPricePerDay, excludeIds: tried,
    minCpuCores: cfg.minCpuCores, minRamGb: cfg.minRamGb,
    minReliability: cfg.minReliability,
    maxPriceUsdPerHour: cfg.maxPriceUsdPerHour, btcUsdRate: cfg.btcUsdRate,
  });
  if (!server) throw new Error('tidak ada server cocok di marketplace (GPU/pola/harga/mata uang)');
  worker.server_id = server.id;
  worker.price_per_day = server.price.on_demand[cfg.currency];
  log('pilih server ' + server.id + ' ' + server.specs.gpu +
      ' harga ' + worker.price_per_day + ' ' + cfg.currency + '/hari');

  const createdAt = now();
  await clore.createOrder({
    currency: cfg.currency,
    image: cfg.workerImage,
    renting_server: server.id,
    type: 'on-demand',
    required_price: worker.price_per_day,
    rental_hours: cfg.rentalHoursCap,
    env: {
      ORCHESTRATOR_URL: cfg.orchestratorUrl,
      WORKER_SECRET: cfg.workerSecret,
      WORKER_ID: workerId,
    },
    command: 'exec node /opt/worker/agent.mjs',
  });
  log('create_order terkirim, menunggu agent register (timeout ' +
      (cfg.startupTimeoutMs / 60000) + ' menit)');
  // Cari order id di latar belakang (buat cancel nanti).
  (async () => {
    for (let i = 0; i < 10 && worker && worker.worker_id === workerId && !worker.order_id; i++) {
      try { worker.order_id = await findOrderId(server.id, createdAt); } catch (e) { log('cari order id: ' + e.message); }
      if (!worker.order_id) await new Promise((r) => setTimeout(r, 15000));
    }
    if (worker && worker.order_id) log('order id Clore: ' + worker.order_id);
  })();
}

async function stopWorker(reason) {
  if (!worker) return;
  const w = worker;
  worker = null;
  log('stop worker ' + w.worker_id + ' (' + reason + ')');
  if (cfg.dryRun) { log('[dry] cancel_order simulasi order=' + w.order_id); return; }
  try {
    if (!w.order_id && w.server_id) w.order_id = await findOrderId(w.server_id, w.created_at);
    if (w.order_id) await clore.cancelOrder(w.order_id, reason.slice(0, 500));
    else log('PERINGATAN: order id tidak ketemu, cancel manual di dashboard Clore! server=' + w.server_id);
  } catch (e) { log('cancel_order gagal: ' + e.message + ' — cek dashboard Clore manual!'); }
}

async function failWorkerAndRetry(reason) {
  const tried = worker ? new Set(worker.tried) : new Set();
  if (worker && worker.server_id) tried.add(worker.server_id);
  await stopWorker(reason);
  workerRetries++;
  if (queuedJobs().length && workerRetries <= cfg.maxWorkerRetries) {
    log('coba worker lain (retry ' + workerRetries + '/' + cfg.maxWorkerRetries + '): ' + reason);
    try { await startWorker(tried); } catch (e) { log('start worker gagal: ' + e.message); }
  } else if (queuedJobs().length) {
    log('retry worker habis; job tetap antre. Naikkan MAX_WORKER_RETRIES atau cek saldo/server.');
    workerRetries = 0; // beri kesempatan lagi pada tick berikutnya setelah jeda
  }
}

// ------------------------------------------------------------ tick logika
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const queue = queuedJobs();
    const running = [...jobs.values()].some((j) => j.status === 'running');

    if (!worker && queue.length) {
      try { await startWorker(); }
      catch (e) {
        log('gagal start worker: ' + e.message);
        worker = null;
        await new Promise((r) => setTimeout(r, 30000)); // jangan spam API
      }
    }

    if (worker && worker.state === 'starting' &&
        now() - worker.created_at > cfg.startupTimeoutMs) {
      await failWorkerAndRetry('agent tidak register dalam ' + (cfg.startupTimeoutMs / 60000) + ' menit');
    }

    if (worker && worker.state === 'active' && !running && !queue.length) {
      const idleSince = worker.last_job_end_at || worker.registered_at || now();
      if (now() - idleSince > cfg.idleTimeoutMs) {
        await stopWorker('idle timeout ' + (cfg.idleTimeoutMs / 60000) + ' menit');
        workerRetries = 0;
      }
    }

    // Worker simulasi (dry-run): ambil job antre terdepan lalu selesaikan.
    if (cfg.dryRun && worker && worker.state === 'active' && !running && queue.length) {
      const job = queue[0];
      job.status = 'running';
      job.attempts++;
      job.started_at = now();
      job.worker_id = worker.worker_id;
      persist();
      log('[dry] assign job ' + job.id + ' ke worker simulasi');
    }
    if (cfg.dryRun && worker && worker.state === 'active') {
      const job = [...jobs.values()].find((j) => j.status === 'running' && j.worker_id === worker.worker_id);
      if (job && !job._dryTimer) {
        job._dryTimer = true;
        setTimeout(() => {
          const file = path.join(cfg.dataDir, 'results', job.id + '.webm');
          // Byte EBML/WebM minimal sebagai hasil simulasi.
          fs.writeFileSync(file, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(1024, 0)]));
          job.status = 'done';
          job.finished_at = now();
          job.stats = { simulated: true, renderer: worker.renderer, frames: 300, fps: 60, ms_per_frame: 12.5 };
          if (worker) worker.last_job_end_at = now();
          persist();
          log('[dry] job ' + job.id + ' selesai (simulasi)');
          tick();
        }, cfg.dryRenderSec * 1000);
      }
    }
  } finally { ticking = false; }
}
setInterval(tick, 2000).unref();

// ------------------------------------------------------------ HTTP
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(body);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body terlalu besar')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const isApiAuthed = (req) => cfg.apiKeys.length && cfg.apiKeys.includes(req.headers['x-api-key']);
const isWorkerAuthed = (req) => cfg.workerSecret && req.headers['x-worker-secret'] === cfg.workerSecret;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const route = url.pathname;
  try {
    if (route === '/health') {
      return sendJson(res, 200, {
        ok: true, dry_run: cfg.dryRun, queued: queuedJobs().length,
        worker: worker ? { state: worker.state, server_id: worker.server_id, order_id: worker.order_id } : null,
      });
    }

    // ---- API publik
    if (route === '/jobs' && req.method === 'POST') {
      if (!isApiAuthed(req)) return sendJson(res, 401, { error: 'x-api-key salah/kosong' });
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      if (!body.preset_url || !/^https?:\/\//.test(body.preset_url)) {
        return sendJson(res, 400, { error: 'preset_url wajib URL http(s)' });
      }
      const job = {
        id: 'job-' + crypto.randomBytes(6).toString('hex'),
        preset_url: body.preset_url, status: 'queued', attempts: 0,
        created_at: now(), started_at: null, finished_at: null,
        worker_id: null, stats: null, error: null,
      };
      jobs.set(job.id, job);
      persist();
      log('job baru ' + job.id + ' antre=' + queuedJobs().length);
      tick();
      return sendJson(res, 202, publicJob(job));
    }
    const jobMatch = route.match(/^\/jobs\/([\w-]+)(\/result)?$/);
    if (jobMatch && req.method === 'GET') {
      if (!isApiAuthed(req)) return sendJson(res, 401, { error: 'x-api-key salah/kosong' });
      const job = jobs.get(jobMatch[1]);
      if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
      if (jobMatch[2]) {
        if (job.status !== 'done') return sendJson(res, 409, { error: 'job belum selesai', status: job.status });
        const file = path.join(cfg.dataDir, 'results', job.id + '.webm');
        if (!fs.existsSync(file)) return sendJson(res, 410, { error: 'file hasil sudah tidak ada' });
        res.writeHead(200, { 'content-type': 'video/webm', 'content-length': fs.statSync(file).size });
        return fs.createReadStream(file).pipe(res);
      }
      return sendJson(res, 200, publicJob(job));
    }

    // ---- API worker
    if (route.startsWith('/worker/')) {
      if (!isWorkerAuthed(req)) return sendJson(res, 401, { error: 'x-worker-secret salah' });

      if (route === '/worker/register' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString() || '{}');
        if (!worker || body.worker_id !== worker.worker_id) {
          return sendJson(res, 409, { error: 'worker tidak dikenal (mungkin sudah di-cancel)' });
        }
        worker.renderer = body.renderer || null;
        worker.last_heartbeat = now();
        if (!body.gpu_ok) {
          log('worker ' + body.worker_id + ' renderer software: ' + body.renderer);
          sendJson(res, 200, { ok: true, action: 'will_cancel' });
          failWorkerAndRetry('renderer software di server ' + worker.server_id + ': ' + body.renderer);
          return;
        }
        worker.state = 'active';
        worker.registered_at = now();
        worker.last_job_end_at = now();
        workerRetries = 0;
        log('worker aktif ' + body.worker_id + ' renderer=' + body.renderer);
        tick();
        return sendJson(res, 200, { ok: true });
      }

      if (route === '/worker/heartbeat' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req)).toString() || '{}');
        if (worker && body.worker_id === worker.worker_id) worker.last_heartbeat = now();
        return sendJson(res, 200, { ok: true });
      }

      if (route === '/worker/next' && req.method === 'GET') {
        const wid = url.searchParams.get('worker_id');
        if (!worker || wid !== worker.worker_id || worker.state !== 'active') {
          return sendJson(res, 410, { error: 'worker sudah tidak aktif' });
        }
        worker.last_heartbeat = now();
        const job = queuedJobs()[0];
        if (!job) { res.writeHead(204); return res.end(); }
        job.status = 'running';
        job.attempts++;
        job.started_at = now();
        job.worker_id = wid;
        persist();
        log('assign job ' + job.id + ' ke ' + wid + ' (attempt ' + job.attempts + ')');
        return sendJson(res, 200, { job_id: job.id, preset_url: job.preset_url });
      }

      const resultMatch = route.match(/^\/worker\/jobs\/([\w-]+)\/result$/);
      if (resultMatch && req.method === 'POST') {
        const job = jobs.get(resultMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
        const data = await readBody(req, 512 * 1024 * 1024);
        if (!data.length) return sendJson(res, 400, { error: 'file kosong' });
        fs.writeFileSync(path.join(cfg.dataDir, 'results', job.id + '.webm'), data);
        try { job.stats = JSON.parse(decodeURIComponent(req.headers['x-render-stats'] || '{}')); } catch { job.stats = {}; }
        job.status = 'done';
        job.finished_at = now();
        job.error = null;
        if (worker) worker.last_job_end_at = now();
        persist();
        log('job ' + job.id + ' selesai, ' + data.length + ' byte');
        tick();
        return sendJson(res, 200, { ok: true });
      }

      const failMatch = route.match(/^\/worker\/jobs\/([\w-]+)\/fail$/);
      if (failMatch && req.method === 'POST') {
        const job = jobs.get(failMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'job tidak ditemukan' });
        const body = JSON.parse((await readBody(req)).toString() || '{}');
        if (worker) worker.last_job_end_at = now();
        if (body.kind === 'infra' && job.attempts < 2) {
          job.status = 'queued';
          job.worker_id = null;
          job.error = 'retry setelah gagal infra: ' + String(body.error || '').slice(-300);
          log('job ' + job.id + ' gagal infra, antre ulang (attempt berikutnya)');
        } else {
          job.status = 'failed';
          job.finished_at = now();
          job.error = String(body.error || 'gagal').slice(-1000);
          log('job ' + job.id + ' GAGAL (' + body.kind + ')');
        }
        persist();
        tick();
        return sendJson(res, 200, { ok: true });
      }
    }

    return sendJson(res, 404, { error: 'route tidak dikenal' });
  } catch (e) {
    log('error handler: ' + e.message);
    return sendJson(res, 500, { error: e.message });
  }
});

if (!cfg.apiKeys.length) log('PERINGATAN: API_KEYS kosong, API publik akan menolak semua request.');
if (!cfg.workerSecret) log('PERINGATAN: WORKER_SECRET kosong, agent tidak bisa register.');
if (!cfg.dryRun && (!cfg.cloreToken || !cfg.workerImage || !cfg.orchestratorUrl)) {
  log('PERINGATAN: mode live butuh CLORE_API_TOKEN, WORKER_IMAGE, ORCHESTRATOR_URL.');
}
server.listen(cfg.port, cfg.host, () => {
  log('orkestrator jalan di http://' + cfg.host + ':' + cfg.port +
      (cfg.dryRun ? ' [DRY_RUN]' : ' [LIVE Clore]') +
      ' idle_timeout=' + (cfg.idleTimeoutMs / 60000) + ' menit');
  tick();
});
