#!/usr/bin/env bash
# bootstrap.sh — menyiapkan worker render di container image publik polos
# (default node:22-bookworm-slim), TANPA registry image custom.
#
# Diunduh orkestrator lewat field command Clore (tahap pertama memakai
# node fetch karena image slim tidak punya curl), lalu script ini:
#   1. apt-get install dependensi sistem bila belum ada
#      (libegl1/libgl1/libvulkan1 WAJIB agar Chrome memakai GPU asli,
#       bukan llvmpipe/SwiftShader — terbukti di tes CCS 2026-12-19)
#   2. pasang Google Chrome stable dari .deb resmi bila belum ada
#   3. unduh bundle worker (agent.mjs + render.mjs + app/) dari
#      orkestrator sendiri, ekstrak ke /opt/worker
#   4. exec node agent.mjs
#
# Idempotent: aman dijalankan ulang; langkah yang sudah beres dilewati.
# Env wajib: ORCHESTRATOR_URL, WORKER_SECRET (dari field env Clore).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

log() { echo "[bootstrap] $*"; }

: "${ORCHESTRATOR_URL:?ORCHESTRATOR_URL wajib diisi}"
: "${WORKER_SECRET:?WORKER_SECRET wajib diisi}"
ORCH="${ORCHESTRATOR_URL%/}"

need_install=0
command -v google-chrome >/dev/null 2>&1 || need_install=1
command -v ffmpeg >/dev/null 2>&1 || need_install=1
command -v curl >/dev/null 2>&1 || need_install=1
[ -e /usr/lib/x86_64-linux-gnu/libEGL.so.1 ] || need_install=1
[ -e /usr/lib/x86_64-linux-gnu/libvulkan.so.1 ] || need_install=1

if [ "$need_install" = 1 ]; then
  log "install dependensi sistem (apt-get)..."
  apt-get update
  apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg tar gzip \
    libegl1 libgl1 libvulkan1 \
    ffmpeg \
    fonts-liberation fonts-noto-core
else
  log "dependensi sistem sudah ada, lewati apt-get."
fi

if ! command -v google-chrome >/dev/null 2>&1; then
  log "unduh + pasang Google Chrome stable..."
  curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors \
    -o /tmp/chrome.deb \
    https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  apt-get install -y --no-install-recommends /tmp/chrome.deb
  rm -f /tmp/chrome.deb
else
  log "Chrome sudah ada: $(google-chrome --version 2>/dev/null || echo '?')"
fi

log "unduh bundle worker dari orkestrator..."
curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors \
  -H "x-worker-secret: $WORKER_SECRET" \
  -o /tmp/am-worker.tar.gz \
  "$ORCH/worker/bundle.tar.gz"
mkdir -p /opt/worker /opt/worker/output /tmp/am-jobs
tar -xzf /tmp/am-worker.tar.gz -C /opt/worker
rm -f /tmp/am-worker.tar.gz

if [ "$need_install" = 1 ]; then
  apt-get clean
  rm -rf /var/lib/apt/lists/*
fi

log "siap: node $(node --version), $(google-chrome --version 2>/dev/null || echo 'chrome ?')"
log "jalankan agent..."
exec node /opt/worker/agent.mjs
