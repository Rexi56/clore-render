# Image worker render render-alight-motion untuk Clore.ai
# Isi: Node 22 + Google Chrome stable + library graphics (EGL/Vulkan)
# + worker (render.mjs + app/) + agent polling orkestrator.
# Perkiraan ukuran image: ~0,9-1,2 GB (Chrome bagian terbesarnya).
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    CHROME_BIN=/usr/bin/google-chrome \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics,video \
    NODE_ENV=production

# Library graphics WAJIB: tanpa libegl1/libgl1/libvulkan1 Chrome headless
# jatuh ke llvmpipe/SwiftShader (CPU) — terbukti di tes CCS 2026-12-19.
# NVIDIA_DRIVER_CAPABILITIES di atas meminta runtime NVIDIA di host
# memount library graphics+video (NVENC) ke container, bukan cuma compute.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates wget gnupg \
      libegl1 libgl1 libvulkan1 \
      ffmpeg \
      fonts-liberation fonts-noto-core \
    && wget -q -O /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
    && apt-get install -y --no-install-recommends /tmp/chrome.deb \
    && rm -f /tmp/chrome.deb \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/worker
COPY worker/ /opt/worker/
COPY agent.mjs /opt/worker/agent.mjs
COPY transcode.mjs /opt/worker/transcode.mjs
RUN mkdir -p /opt/worker/output /tmp/am-jobs

# Agent mendaftar ke orkestrator memakai env:
#   ORCHESTRATOR_URL, WORKER_SECRET, WORKER_ID (diisi orkestrator via
#   field env create_order Clore), ORDER_ID opsional.
# Orkestrator juga mengirim command "exec node /opt/worker/agent.mjs"
# sebagai pengaman bila entrypoint image ditimpa platform; agent memakai
# lock file agar tidak jalan dobel.
ENTRYPOINT ["node", "/opt/worker/agent.mjs"]
