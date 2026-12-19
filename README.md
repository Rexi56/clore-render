# clore-render — API render Alight Motion di atas Clore.ai

Worker GPU di Clore.ai (marketplace P2P, order **on-demand**, billing
per menit) yang dinyalakan orkestrator hanya saat ada job, melayani job
berurutan, lalu di-cancel setelah idle. Tidak ada job = tidak ada biaya
GPU (kecuali sisa idle timeout).

```
user -> POST /jobs -> orkestrator (server CPU kamu)
                         |  job antre + tidak ada worker?
                         v
                      Clore create_order (image worker, GPU termurah
                      dari GPU_MODELS, bayar bitcoin)
                         |
                         v
                      container: agent register -> cek renderer WebGL
                      -> polling job -> render.mjs (Chrome headless,
                      WebGL2 shader + WebCodecs VP9) -> upload WebM
                         |
                      idle > IDLE_TIMEOUT_MIN -> cancel_order
```

## Isi paket

- `docker/Dockerfile` — image worker: Node 22 + Chrome stable resmi +
  `libegl1 libgl1 libvulkan1` (wajib, tanpa ini Chrome jatuh ke CPU)
  + ffmpeg + font. Perkiraan ukuran image **±0,9–1,2 GB**.
- `docker/agent.mjs` — agent di container: register, cek renderer
  (gagal keras bila SwiftShader/llvmpipe), polling job, render, upload.
- `docker/worker/` — `render.mjs` + `app/` (salinan project AM Render).
- `orchestrator/orchestrator.mjs` — API + antrean + logika worker.
  Tanpa dependensi npm.
- `orchestrator/clore-client.mjs` — satu-satunya file yang tahu bentuk
  API Clore. Field diverifikasi dari docs resmi
  (docs.clore.ai/for-hosts/api.md, 2026-12-19), termasuk fakta
  `create_order` hanya membalas `{code:0}` tanpa order id — orkestrator
  mencari order barunya lewat `my_orders`.
- `.env.example` — semua konfigurasi, wajib/opsional/default.

## 1. Build + push image (GHCR, tanpa Docker lokal)

Clore mendukung image dari GitHub Container Registry
(`ghcr.io/user/image:tag`) selain Docker Hub. Cara termudah tanpa
install Docker: push folder paket ini ke repo GitHub kamu, lalu
workflow `.github/workflows/build-worker.yml` yang sudah disertakan
akan build + push image ke GHCR otomatis (tab Actions → "Build
worker image" → Run workflow, atau otomatis saat folder `docker/`
berubah).

Setelah workflow hijau, buka profil GitHub → Packages →
`am-render-worker` → Package settings → ubah visibility jadi
**Public** (wajib, host Clore menarik tanpa login). Nama image-nya:
`ghcr.io/USERNAME_GITHUB_KAMU/am-render-worker:latest` — isi itu ke
`WORKER_IMAGE` di `.env`.

Alternatif manual bila punya Docker lokal:

```bash
cd clore-render/docker
docker build -t ghcr.io/USERNAME/am-render-worker:latest .
docker push ghcr.io/USERNAME/am-render-worker:latest
```

Checkpoint: workflow Actions hijau dan package tampil publik.
Belum pernah di-build di VM Muse (tidak ada Docker di sana) —
build pertama di GitHub Actions adalah verifikasinya.

## 2. Jalankan orkestrator

```bash
cd clore-render
cp .env.example .env   # isi API_KEYS, WORKER_SECRET, dst
set -a; source .env; set +a
node orchestrator/orchestrator.mjs
```

Orkestrator harus bisa dihubungi container Clore dari internet
(`ORCHESTRATOR_URL` publik, idealnya HTTPS di belakang reverse proxy).
Checkpoint: `curl http://localhost:8787/health` membalas `ok:true`.

### Konfigurasi penting

- `GPU_MODELS=GTX 1070,GTX 1080,RTX 2060,RTX 3060` — daftar kelas GPU
  yang diterima; orkestrator memilih **termurah per hari** di antara
  kelas itu. GTX 1070 dinilai cukup untuk shader WebGL2 project ini,
  RTX kelas atas overkill. Tambah/kurang kelas sesukamu.
- `MAX_PRICE_PER_DAY` / `MAX_PRICE_USD_PER_HOUR=0.05` — batas harga.
  Harga Clore itu per hari, billing-nya per menit. Listing live
  2026-12-19: GTX 1070 8GB $0,02/jam (Celeron 2 core, reliability
  86,3%) dan $0,03/jam (i5 4 core/16GB, reliability 93,6%).
- `MIN_CPU_CORES=4`, `MIN_RAM_GB=8`, `MIN_RELIABILITY=90` — filter
  kelayakan: encode VP9 CPU-bound, jadi server 2 core/reliability
  rendah dilewati walau termurah. Hanya server 1 GPU (atau partial
  rental) yang dipilih. Catatan: nama field reliability tidak ada di
  docs API marketplace; orkestrator menyaringnya hanya bila field itu
  muncul di respons, jadi verifikasi di tes order manual pertama.
- `IDLE_TIMEOUT_MIN=12` — worker tetap hidup 12 menit setelah job
  terakhir; job berikutnya dalam jendela itu render tanpa startup.
- `STARTUP_TIMEOUT_MIN=8` — agent tidak register dalam 8 menit =
  order di-cancel, coba server lain (maks `MAX_WORKER_RETRIES`).
- `CLORE_CURRENCY=bitcoin` — jalur deposit kecil. Saldo minimum buat
  order disebut 0,00001 BTC; deposit USDT/USDC minimum $10.

## 3. Pakai API

```bash
# buat job
curl -X POST -H 'x-api-key: KUNCIMU' -H 'content-type: application/json' \
  -d '{"preset_url":"https://alightcreative.com/am/share/..."}' \
  https://render.example.com/jobs
# -> {"job_id":"job-...","status":"queued",...}

# cek status
curl -H 'x-api-key: KUNCIMU' https://render.example.com/jobs/job-...

# unduh hasil bila status done
curl -H 'x-api-key: KUNCIMU' -o hasil.webm \
  https://render.example.com/jobs/job-.../result
```

## 4. Urutan tes pertama yang aman

1. **Dry-run dulu** (tanpa saldo, tanpa Clore):
   `DRY_RUN=1` + `API_KEYS`/`WORKER_SECRET` bebas, jalankan orkestrator,
   POST job, tunggu status `done`, unduh hasil (file simulasi kecil),
   lalu tunggu idle timeout dan lihat log `cancel_order simulasi`.
   Checkpoint: semua langkah itu jalan. (Sudah terverifikasi di VM
   Muse 2026-12-19.)
2. **Satu order manual kecil** di dashboard Clore dengan image worker
   dan env `ORCHESTRATOR_URL`/`WORKER_SECRET`/`WORKER_ID` diisi manual,
   GPU kelas termurah dari `GPU_MODELS`. Checkpoint: log orkestrator
   `worker aktif ... renderer=ANGLE (NVIDIA, ...)` — nama GPU asli,
   bukan SwiftShader/llvmpipe. Catat berapa lama dari order sampai
   register (itu angka startup aslimu). Cancel manual setelahnya.
3. **Baru otomasi**: `DRY_RUN=0`, isi `CLORE_API_TOKEN` +
   `WORKER_IMAGE` + `ORCHESTRATOR_URL`, POST satu job preset asli.
   Checkpoint: job `done`, file WebM bisa diputar, statistik
   ms/frame masuk akal, dan setelah idle timeout order hilang dari
   dashboard Clore (ter-cancel).

## Perkiraan biaya

Kelas GTX 1070/1080 di Clore umumnya jauh di bawah RTX 3060
($0,05/jam saat dicek 2026-12-19). Render 5 menit + startup 2 menit
+ idle 12 menit ≈ 19 menit sewa. Di $0,03/jam itu ≈ $0,01 per job
pertama, dan job berikutnya dalam jendela idle cuma bayar rendernya.
Fee on-demand Clore 10% sudah termasuk dalam hitungan kasar ini;
fee pembuatan order BTC 0,0000003 hanya bila order hidup >10 menit.
Angka pasti tergantung harga host yang kepilih — log orkestrator
mencatat harga per hari server yang dipakai.

## Risiko & catatan jujur

- **Host P2P**: mesin orang, bisa mati/lambat. Orkestrator retry
  server lain untuk kegagalan startup/renderer, dan job gagal infra
  di-retry maks 1x. Preset invalid tidak di-retry.
- **Image pull lama** di host bandwidth kecil = startup molor.
  Image ramping membantu; `STARTUP_TIMEOUT_MIN` menjaga jangan
  menunggu selamanya (billing per menit jalan selama container hidup).
- **Entrypoint**: orkestrator mengirim `command` menjalankan agent
  sebagai pengaman bila entrypoint image ditimpa platform; agent
  memakai lock file agar tidak jalan dobel. Belum terverifikasi di
  host Clore sungguhan — itu gunanya tes manual langkah 2.
- **Renderer di host Clore** belum terverifikasi: library graphics
  container bergantung runtime NVIDIA host. Image meminta
  `NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics,video`; bila
  host tetap memberi renderer software, agent melapor dan orkestrator
  cancel + coba server lain, bukan render di CPU diam-diam.
- **Saldo habis di tengah** = order mati. Pantau saldo BTC; job yang
  gagal infra akan antre ulang sekali lalu gagal dengan pesan.
- Antrean + hasil disimpan file lokal (`DATA_DIR`). Satu worker saja
  (job berurutan) — cukup untuk awal; konkurensi = pengembangan lanjut.
