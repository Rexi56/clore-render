// GET /api/am?url=<link alight motion>
// Balikin { ok, title, xml, projects:[{name,title}], media:[...], diag:[...] }
//
// Format paket Alight Motion TIDAK terdokumentasi resmi, jadi resolver ini
// mencoba beberapa strategi berurutan dan mengembalikan `diag` (log langkah)
// supaya kalau gagal kelihatan persis di mana -- bukan gagal diam-diam.

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const MAX_BYTES = 250 * 1024 * 1024;

function pickShareParts(u) {
    // https://alightcreative.com/am/share/u/<uid>/p/<pid>
    const m = u.pathname.match(/\/am\/share\/u\/([^/]+)\/p\/([^/?#]+)/);
    return m ? { uid: decodeURIComponent(m[1]), pid: decodeURIComponent(m[2]) } : null;
}

async function fetchBuf(url, opts = {}, diag, label) {
    const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(opts.timeoutMs || 25000),
        headers: { 'user-agent': UA, ...(opts.headers || {}) }
    });
    diag.push(`${label}: HTTP ${res.status} ${res.headers.get('content-type') || ''}`);
    if (!res.ok) return { ok: false, status: res.status };
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new Error(`paket terlalu besar (${(len / 1048576).toFixed(1)} MB)`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('paket terlalu besar');
    return { ok: true, buf, type: res.headers.get('content-type') || '', finalUrl: res.url || url };
}

// ---- unzip minimal (tanpa dependency): baca central directory + inflateRaw ----
const { readZip } = require('./_zip.js');

function looksLikeSceneXml(text) {
    return /<scene[\s>]/.test(text);
}

const MEDIA_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const AUDIO_MIME = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', wav: 'audio/wav', opus: 'audio/ogg' };
const VIDEO_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime' };
const FONT_MIME = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' };

// Ekstrak project XML + gambar + audio + video + font embed dari buffer zip.
function extractFromZip(buf, diag) {
    const zip = readZip(buf);
    diag.push(`zip: ${zip.entries.length} entri`);
    const projects = [];
    const media = [];
    const audio = [];
    const videos = [];
    const fonts = [];
    for (const e of zip.entries) {
        if (e.name.endsWith('/')) continue;
        const lower = e.name.toLowerCase();
        const ext = lower.split('.').pop();
        if (ext === 'xml') {
            const text = zip.read(e).toString('utf8');
            if (looksLikeSceneXml(text)) {
                const title = (text.match(/<scene[^>]*\btitle="([^"]*)"/) || [])[1] || '';
                projects.push({ name: e.name, title, xml: text });
            }
        } else if (MEDIA_MIME[ext] && e.usize <= 50 * 1024 * 1024) {
            const data = zip.read(e);
            media.push({ name: e.name.split('/').pop(), path: e.name, mime: MEDIA_MIME[ext], data: data.toString('base64') });
        } else if (AUDIO_MIME[ext] && e.usize <= 25 * 1024 * 1024) {
            const data = zip.read(e);
            audio.push({ name: e.name.split('/').pop(), path: e.name, mime: AUDIO_MIME[ext], data: data.toString('base64') });
        } else if (VIDEO_MIME[ext] && e.usize <= 150 * 1024 * 1024) {
            const data = zip.read(e);
            videos.push({ name: e.name.split('/').pop(), path: e.name, mime: VIDEO_MIME[ext], data: data.toString('base64') });
        } else if (FONT_MIME[ext] && e.usize <= 20 * 1024 * 1024) {
            const data = zip.read(e);
            fonts.push({ name: e.name.split('/').pop(), path: e.name, mime: FONT_MIME[ext], data: data.toString('base64') });
        }
    }
    return { projects, media, audio, videos, fonts };
}

module.exports = async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    const diag = [];
    try {
        const raw = String(req.query.url || '').trim();
        if (!raw) return res.status(400).json({ ok: false, error: 'parameter url kosong', diag });
        let u;
        try { u = new URL(raw); } catch { return res.status(400).json({ ok: false, error: 'URL tidak valid', diag }); }
        const allowed = ['alightcreative.com', 'www.alightcreative.com', 'alight.link', 'www.alight.link', 'alightmotion.com', 'www.alightmotion.com'];
        if (!allowed.includes(u.hostname)) {
            return res.status(400).json({ ok: false, error: 'hanya link Alight Motion (alightcreative.com / alight.link)', diag });
        }

        // 1) ambil halaman share (alight.link biasanya redirect ke alightcreative.com/am/share/...)
        const page = await fetchBuf(u.toString(), {}, diag, 'halaman share');
        if (!page.ok) return res.status(502).json({ ok: false, error: `halaman share HTTP ${page.status}`, diag });
        const html = page.buf.toString('utf8');
        let finalParts = null;
        try { finalParts = pickShareParts(new URL(page.finalUrl)); } catch {}
        const parts = pickShareParts(u) || finalParts || (() => {
            const m = html.match(/\/am\/share\/u\/([^/"'\s]+)\/p\/([^/"'\s?#]+)/);
            return m ? { uid: m[1], pid: m[2] } : null;
        })();
        if (!parts) return res.status(422).json({ ok: false, error: 'uid/pid tidak ketemu di link', diag });
        diag.push(`uid=${parts.uid} pid=${parts.pid}`);

        const title = (html.match(/property="og:title"\s+content="([^"]*)"/) || html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
        const sizeInfo = (html.match(/contains (\d+) project[s]?, total ([\d.]+ ?(?:MB|kb|KB|GB))/i) || []);
        diag.push(`meta: ${sizeInfo[1] || '?'} project, ${sizeInfo[2] || '?'}`);

        // 2) token thumbnail menunjukkan bucket + prefix path yang valid
        const thumb = html.match(/https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/([^/]+)\/o\/([^?"'\s]+)/);
        const bucket = thumb ? thumb[1] : 'alight-creative.appspot.com';
        const base = `share/u/${parts.uid}/p/${parts.pid}/`;
        diag.push(`bucket=${bucket}`);

        // 3) coba list objek di prefix itu (Firebase Storage REST), lalu kandidat nama file
        let objectNames = [];
        const listUrl = `https://firebasestorage.googleapis.com/v0/b/${bucket}/o?prefix=${encodeURIComponent(base)}&delimiter=%2F`;
        try {
            const l = await fetchBuf(listUrl, {}, diag, 'list objek');
            if (l.ok) {
                const j = JSON.parse(l.buf.toString('utf8'));
                objectNames = (j.items || []).map((i) => i.name);
                diag.push(`objek: ${objectNames.map((n) => n.replace(base, '')).join(', ') || '(kosong)'}`);
            }
        } catch (e) { diag.push(`list objek gagal: ${e.message}`); }

        const candidates = [
            ...objectNames.filter((n) => /\.(zip|xml|alightmotion|alightlink)$/i.test(n) || /package|project|optimi/i.test(n)),
            ...['projectfiles.zip', 'projectFiles.zip', 'package.zip', 'project.zip', 'optimized.zip', 'package', 'project.xml', 'project'].map((n) => base + n)
        ];
        const seen = new Set();
        let found = null;
        for (const name of candidates) {
            if (seen.has(name)) continue;
            seen.add(name);
            const url = `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(name)}?alt=media`;
            let r;
            try { r = await fetchBuf(url, { timeoutMs: 120000 }, diag, `coba ${name.replace(base, '')}`); } catch (e) { diag.push(`  ${e.message}`); continue; }
            if (!r.ok) continue;
            found = { name, buf: r.buf };
            break;
        }
        if (!found) {
            return res.status(422).json({
                ok: false,
                error: 'file paket nggak ketemu di penyimpanan Alight Motion. Format share link mungkin berubah / butuh auth. Pakai tombol "Upload XML" sebagai gantinya.',
                title, diag
            });
        }

        // 4) isi: zip atau xml polos
        const head = found.buf.slice(0, 4);
        let projects = [];
        let media = [];
        let audio = [];
        let videos = [];
        let fonts = [];
        if (head[0] === 0x50 && head[1] === 0x4b) {
            ({ projects, media, audio, videos, fonts } = extractFromZip(found.buf, diag));
        } else {
            const text = found.buf.toString('utf8');
            if (looksLikeSceneXml(text)) projects = [{ name: 'project.xml', title, xml: text }];
        }
        if (!projects.length) {
            return res.status(422).json({ ok: false, error: 'paket terbaca tapi tidak ada <scene> XML di dalamnya', title, diag });
        }
        diag.push(`OK: ${projects.length} project, ${media.length} gambar, ${audio.length} audio${videos.length ? ', ' + videos.length + ' video' : ''}${fonts.length ? ', ' + fonts.length + ' font' : ''}`);
        res.setHeader('cache-control', 'public, max-age=300');
        return res.status(200).json({
            ok: true, title,
            projects: projects.map((p) => ({ name: p.name, title: p.title })),
            xml: projects[0].xml,
            xmlByName: Object.fromEntries(projects.map((p) => [p.name, p.xml])),
            media, audio, videos, fonts, diag
        });
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message, diag });
    }
};
