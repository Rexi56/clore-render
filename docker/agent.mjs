#!/usr/bin/env node
/**
 * agent.mjs — agent worker di dalam container Clore.
 *
 * Alur:
 *   1. Cek renderer WebGL via render.mjs --check-only (gagal keras bila
 *      software). Hasilnya dilaporkan ke orkestrator saat register;
 *      orkestrator yang memutuskan cancel + coba server lain.
 *   2. Register ke orkestrator (POST /worker/register).
 *   3. Polling job (GET /worker/next), render via render.mjs,
 *      transcode ke MP4 bila job format:"mp4" (transcode.mjs),
 *      upload hasil + statistik, ulangi.
 *   4. Heartbeat berkala selama hidup.
 *
 * Env wajib: ORCHESTRATOR_URL, WORKER_SECRET
 * Env opsional: WORKER_ID, ORDER_ID, POLL_SEC (3), HEARTBEAT_SEC (15)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { transcodeToMp4 } from './transcode.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORCH = (process.env.ORCHESTRATOR_URL || '').replace(/\/$/, '');
const SECRET = process.env.WORKER_SECRET || '';
const WORKER_ID = process.env.WORKER_ID || ('w-' + os.hostname());
const ORDER_ID = process.env.ORDER_ID || '';
const POLL_MS = (Number(process.env.POLL_SEC) || 3) * 1000;
const HEARTBEAT_MS = (Number(process.env.HEARTBEAT_SEC) || 15) * 1000;

const log = (...a) => console.log('[agent]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cegah dobel: entrypoint image + field command Clore bisa sama-sama
// menjalankan agent. Yang kedua harus keluar.
try {
  const fd = fs.openSync('/tmp/am-agent.lock', 'wx');
  fs.writeFileSync(fd, String(process.pid));
} catch {
  log('agent lain sudah jalan (lock ada), keluar.');
  process.exit(0);
}

if (!ORCH || !SECRET) {
  console.error('[agent] ORCHESTRATOR_URL dan WORKER_SECRET wajib diisi.');
  process.exit(2);
}

async function orch(method, route, body, extraHeaders = {}) {
  const res = await fetch(ORCH + route, {
    method,
    headers: { 'x-worker-secret': SECRET, ...(body && !(body instanceof Buffer) ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
    body: body instanceof Buffer ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60000),
  });
  return res;
}

function runRender(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'render.mjs'), ...args], {
      cwd: HERE, env: process.env,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; process.stdout.write(d); });
    child.stderr.on('data', (d) => { out += d; process.stderr.write(d); });
    child.on('close', (code) => resolve({ code, out }));
    child.on('error', (e) => resolve({ code: 1, out: out + '\n' + e.message }));
  });
}

function parseStats(out) {
  const get = (re) => { const m = out.match(re); return m ? m[1].trim() : null; };
  return {
    renderer: get(/renderer\s*:\s*(.+)/),
    resolution: get(/resolusi\s*:\s*(.+)/),
    fps: Number(get(/fps\s*:\s*(\d+)/)) || null,
    frames: Number(get(/total frame:\s*(\d+)/)) || null,
    ms_per_frame: Number(get(/ms\/frame\s*:\s*([\d.]+)/)) || null,
    export_sec: Number(get(/lama ekspor:\s*([\d.]+)/)) || null,
    total_sec: Number(get(/lama total\s*:\s*([\d.]+)/)) || null,
  };
}

async function main() {
  log('worker_id=' + WORKER_ID + (ORDER_ID ? ' order_id=' + ORDER_ID : ''));
  log('cek renderer WebGL...');
  const check = await runRender(['--check-only']);
  const rendererLine = (check.out.match(/renderer WebGL:\s*(.+)/) || [])[1] || null;
  const gpuOk = check.code === 0;
  log('renderer: ' + rendererLine + ' gpu_ok=' + gpuOk);

  // Register (retry sampai orkestrator bisa dihubungi).
  for (;;) {
    try {
      const res = await orch('POST', '/worker/register', {
        worker_id: WORKER_ID, order_id: ORDER_ID || null,
        renderer: rendererLine, gpu_ok: gpuOk,
        error: gpuOk ? null : 'renderer software / WebGL tidak tersedia: ' + rendererLine,
      });
      if (res.ok) break;
      log('register ditolak HTTP ' + res.status + ', retry 10 dtk');
    } catch (e) { log('register gagal: ' + e.message + ', retry 10 dtk'); }
    await sleep(10000);
  }
  log('terdaftar ke orkestrator.');

  if (!gpuOk) {
    // Orkestrator akan cancel order ini dan coba server lain.
    // Tetap heartbeat sebentar agar orkestrator sempat mencatat, lalu keluar.
    await sleep(5000);
    process.exit(1);
  }

  let busy = false;
  setInterval(() => {
    orch('POST', '/worker/heartbeat', { worker_id: WORKER_ID, busy }).catch(() => {});
  }, HEARTBEAT_MS).unref();

  for (;;) {
    let job = null;
    try {
      const res = await orch('GET', '/worker/next?worker_id=' + encodeURIComponent(WORKER_ID));
      if (res.status === 200) job = await res.json();
      else if (res.status === 410) { log('orkestrator menyuruh berhenti (idle timeout).'); process.exit(0); }
    } catch (e) { log('polling gagal: ' + e.message); }
    if (!job) { await sleep(POLL_MS); continue; }

    busy = true;
    // Jangan log URL media/XML: cukup ringkasannya.
    const format = job.format === 'mp4' ? 'mp4' : 'webm';
    log('job ' + job.job_id + ': sumber=' + (job.preset_url ? 'url' : 'xml') +
      ' foto_custom=' + (job.photos ? job.photos.length : 0) +
      ' audio_custom=' + (job.audio ? 'ya' : 'tidak') + ' format=' + format);
    const outFile = '/tmp/am-jobs/' + job.job_id + '.webm';
    const mp4File = '/tmp/am-jobs/' + job.job_id + '.mp4';
    const jobFile = '/tmp/am-jobs/' + job.job_id + '.json';
    fs.mkdirSync('/tmp/am-jobs', { recursive: true });
    fs.writeFileSync(jobFile, JSON.stringify(job), { mode: 0o600 });
    const t0 = Date.now();
    const r = await runRender(['--job-file', jobFile, outFile]);
    try {
      if (r.code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 0) {
        const stats = { ...parseStats(r.out), format, wall_sec: (Date.now() - t0) / 1000 };
        let resultFile = outFile;
        if (format === 'mp4') {
          // Gagal transcode = job gagal jelas; jangan kirim WebM berlabel mp4.
          const tc = await transcodeToMp4(outFile, mp4File, log);
          stats.encoder = tc.encoder;
          stats.transcode_sec = tc.transcode_sec;
          stats.size = tc.size;
          stats.wall_sec = (Date.now() - t0) / 1000;
          resultFile = mp4File;
        } else {
          stats.size = fs.statSync(outFile).size;
        }
        const data = fs.readFileSync(resultFile);
        const res = await orch('POST', '/worker/jobs/' + job.job_id + '/result', data, {
          'content-type': format === 'mp4' ? 'video/mp4' : 'video/webm',
          'x-render-stats': encodeURIComponent(JSON.stringify(stats)),
        });
        log('upload hasil HTTP ' + res.status + ' (' + data.length + ' byte, ' + format + ')');
      } else {
        const tail = r.out.slice(-1500);
        // Klasifikasi: preset invalid tidak di-retry orkestrator;
        // kegagalan infrastruktur boleh 1x retry di worker lain.
        const kind = /preset gagal dimuat/i.test(tail) ? 'preset' : 'infra';
        await orch('POST', '/worker/jobs/' + job.job_id + '/fail', {
          worker_id: WORKER_ID, kind, error: tail,
        }).catch(() => {});
        log('job gagal (' + kind + '), dilaporkan ke orkestrator.');
      }
    } catch (e) {
      log('job gagal diproses: ' + e.message);
      await orch('POST', '/worker/jobs/' + job.job_id + '/fail', {
        worker_id: WORKER_ID, kind: 'infra', error: String(e.message || e).slice(-1500),
      }).catch(() => {});
    } finally {
      busy = false;
      try { fs.rmSync(outFile, { force: true }); } catch {}
      try { fs.rmSync(mp4File, { force: true }); } catch {}
      try { fs.rmSync(jobFile, { force: true }); } catch {}
    }
  }
}

main().catch((e) => { console.error('[agent] FATAL: ' + e.message); process.exit(1); });
