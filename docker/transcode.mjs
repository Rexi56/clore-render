/**
 * transcode.mjs — WebM (VP9+Opus hasil render) -> MP4 (H.264+AAC).
 *
 * Dipakai agent.mjs bila job format:"mp4". Coba h264_nvenc dulu
 * (GPU GTX 1070 punya NVENC; image meminta NVIDIA_DRIVER_CAPABILITIES
 * termasuk "video"), bila gagal fallback libx264 -preset veryfast.
 * Audio Opus -> AAC 128k; tanpa audio tidak gagal (-map 0:a? opsional).
 * Dimensi dibuat genap (syarat yuv420p) dengan scale trunc ke bawah,
 * +faststart agar MP4 bisa diputar sebelum unduhan selesai.
 *
 * Env opsional: FFMPEG_BIN (default "ffmpeg"),
 *               TRANSCODE_TIMEOUT_MIN (default 15)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const FFMPEG_BIN = process.env.FFMPEG_BIN || 'ffmpeg';
const TIMEOUT_MS = (Number(process.env.TRANSCODE_TIMEOUT_MIN) || 15) * 60 * 1000;

// Kualitas setara WebM sekarang (preset contoh 11 MB / 18,4 dtk ~
// 4,8 Mbps): cq/crf 20 dengan cap bitrate agar tidak meledak.
const VIDEO_FILTER = 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p';
const ENCODERS = [
  {
    name: 'h264_nvenc',
    args: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr',
      '-cq', '20', '-b:v', '0', '-maxrate', '12M', '-bufsize', '24M'],
  },
  {
    name: 'libx264',
    args: ['-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '20', '-maxrate', '12M', '-bufsize', '24M'],
  },
];

function runFfmpeg(args) {
  return new Promise((resolve) => {
    const child = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, TIMEOUT_MS);
    child.stderr.on('data', (d) => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, err }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 1, err: err + '\n' + e.message }); });
  });
}

/**
 * Transcode inFile (WebM) -> outFile (MP4).
 * Balas { encoder, transcode_sec, size } atau throw Error jelas.
 */
export async function transcodeToMp4(inFile, outFile, log = () => {}) {
  const t0 = Date.now();
  const failures = [];
  for (const enc of ENCODERS) {
    try { fs.rmSync(outFile, { force: true }); } catch {}
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', inFile,
      '-map', '0:v:0', '-map', '0:a?',
      '-vf', VIDEO_FILTER,
      ...enc.args,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      outFile,
    ];
    const r = await runFfmpeg(args);
    const size = fs.existsSync(outFile) ? fs.statSync(outFile).size : 0;
    if (r.code === 0 && size > 0) {
      const sec = (Date.now() - t0) / 1000;
      log('transcode mp4 selesai encoder=' + enc.name +
        ' lama=' + sec.toFixed(1) + ' dtk ukuran=' + size + ' byte');
      return { encoder: enc.name, transcode_sec: sec, size };
    }
    const tail = r.err.trim().slice(-500) || ('exit code ' + r.code);
    failures.push(enc.name + ': ' + tail);
    log('transcode mp4 encoder=' + enc.name + ' gagal: ' + tail.split('\n').pop());
  }
  try { fs.rmSync(outFile, { force: true }); } catch {}
  throw new Error('transcode ke MP4 gagal (' + failures.join(' | ') + ')');
}
