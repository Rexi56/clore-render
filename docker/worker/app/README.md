# Rexu AM Render (web)

Render preset Alight Motion langsung di browser: tempel link share atau
upload XML, ganti foto per slot + audio dengan file sendiri, lalu ekspor
WebM. Render memakai GPU device masing-masing user (WebGL2 di browser
lokal), tidak ada render di server untuk jalur web ini.

## URL

- `/` — halaman render. `/?url=<link preset>` langsung memuat preset itu.
- `/runtime/review.html` — path lama, redirect ke `/` (query dipertahankan).
- Halaman preview efek sudah dihapus.

## Deploy

Vercel: import folder ini sebagai project (static + `api/am.js`,
`api/font.js` jadi serverless function, `vercel.json` mengurus redirect
path lama). Tidak ada build step.

Server sendiri:

```bash
node server.js        # PORT/HOST dari env, default 3000/0.0.0.0
```

## Ganti foto & audio

Setelah preset dimuat, bagian "Foto & audio" menampilkan slot foto preset
(urut kemunculan pertama, label layer/grup bila ada). Tiap slot bisa
diganti file gambar user dan di-reset ke bawaan paket. Audio bisa diganti
file user (atur mulai dari detik ke-berapa), dihapus, atau reset ke
bawaan. Preview dan ekspor memakai media custom itu. Upload XML juga
boleh sekalian membawa file foto/audio.

## Checkpoint verifikasi

1. Buka `/` — langsung halaman render, bukan landing.
2. Muat preset dari link dan dari XML — daftar slot foto muncul.
3. Ganti 1 foto + audio, putar preview, ekspor — hasil memakai media custom.
4. `/runtime/preview.html` membalas 404.
