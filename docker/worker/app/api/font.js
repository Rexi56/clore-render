// GET /api/font?name=<font>&weight=<400..900>&style=<normal|italic>&source=<googlefonts|imported>
// Fetches missing font binaries same-origin from Google Fonts, DaFont, or CDNFonts.

const { readZip } = require('./_zip.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MAX_FONT_BYTES = 15 * 1024 * 1024;
const MAX_ZIP_BYTES = 25 * 1024 * 1024;
const FONT_MIME = { ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2' };
const CACHE = new Map();       // cacheKey -> { ok, buf, mime, provider, file, ts }
const CACHE_LIMIT = 80;
const NEG_TTL_MS = 10 * 60 * 1000;

function setCache(key, val) {
    if (CACHE.size >= CACHE_LIMIT) {
        const first = CACHE.keys().next().value;
        if (first !== undefined) CACHE.delete(first);
    }
    CACHE.set(key, { ...val, ts: Date.now() });
}

function normAlphaNum(s) {
    return String(s || '')
        .replace(/\.[^.]+$/, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '');
}

function stripWeightsAndStyle(s) {
    return String(s || '')
        .replace(/\b\d+pt\b/gi, '')
        .replace(/[- _]+(thin|hairline|extralight|ultralight|light|regular|normal|book|medium|semibold|demibold|bold|extrabold|ultrabold|black|heavy|italic|oblique|condensed|compressed|expanded|narrow|wide|rg|bd|it)\b/gi, '')
        .replace(/[- _]+/g, ' ')
        .trim();
}

function stripLicenseAndFileTags(s) {
    return String(s || '')
        .replace(/\(\s*\d+\s*\)$/g, '')
        .replace(/[- _]+(free|personal\s*use|personaluse|personal|commercial|demo|trial|ncv|full|std|pro|font|typeface|otf|ttf|version|v\d+|update|fixed|alt|swash|extras)\b/gi, '')
        .replace(/[- _]+/g, ' ')
        .trim();
}

function buildCandidates(rawName) {
    const cleanExt = String(rawName || '')
        .replace(/\.(ttf|otf|woff2?)$/i, '')
        .replace(/\(\s*\d+\s*\)$/g, '')
        .trim();
    const spaced = cleanExt.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
    const camelSpaced = spaced
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([a-zA-Z])(\d)/g, '$1 $2')
        .replace(/(\d)([a-zA-Z])/g, '$1 $2')
        .replace(/[-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const noWeights = stripWeightsAndStyle(spaced);
    const noWeightsCamel = stripWeightsAndStyle(camelSpaced);
    const noLicense = stripLicenseAndFileTags(noWeights);
    const noLicenseCamel = stripLicenseAndFileTags(noWeightsCamel);
    const noLicenseOnly = stripLicenseAndFileTags(spaced);

    const out = [];
    const add = (query, exact, weightStrippedOnly) => {
        const s = String(query || '').trim();
        if (!s) return;
        const existing = out.find((x) => x.query.toLowerCase() === s.toLowerCase());
        if (!existing) {
            out.push({ query: s, exact, weightStrippedOnly });
        } else {
            if (exact) existing.exact = true;
            if (weightStrippedOnly) existing.weightStrippedOnly = true;
        }
    };

    add(spaced, true, true);
    add(cleanExt, true, true);
    add(camelSpaced, true, true);
    add(noWeights, false, true);
    add(noWeightsCamel, false, true);
    add(noLicenseOnly, false, false);
    add(noLicense, false, false);
    add(noLicenseCamel, false, false);

    return out;
}

function readFontNames(buf) {
    const out = [];
    try {
        if (!buf || buf.length < 12) return out;
        const sfnt = buf.readUInt32BE(0);
        if (sfnt !== 0x00010000 && sfnt !== 0x4F54544F && sfnt !== 0x74727565) return out;
        const numTables = buf.readUInt16BE(4);
        let nameOff = 0;
        for (let i = 0; i < numTables; i++) {
            const off = 12 + i * 16;
            if (off + 16 > buf.length) break;
            if (buf.toString('ascii', off, off + 4) === 'name') {
                nameOff = buf.readUInt32BE(off + 8);
                break;
            }
        }
        if (!nameOff || nameOff + 6 > buf.length) return out;
        const count = buf.readUInt16BE(nameOff + 2);
        const storageOff = nameOff + buf.readUInt16BE(nameOff + 4);
        for (let i = 0; i < count; i++) {
            const rec = nameOff + 6 + i * 12;
            if (rec + 12 > buf.length) break;
            const platformId = buf.readUInt16BE(rec);
            const nameId = buf.readUInt16BE(rec + 6);
            if (nameId !== 1 && nameId !== 4 && nameId !== 6 && nameId !== 16) continue;
            const len = buf.readUInt16BE(rec + 8);
            const strOff = storageOff + buf.readUInt16BE(rec + 10);
            if (strOff + len > buf.length) continue;
            let text = '';
            if (platformId === 3 || platformId === 0) {
                const slice = buf.subarray(strOff, strOff + len);
                const swapped = Buffer.allocUnsafe(len);
                for (let j = 0; j + 1 < len; j += 2) {
                    swapped[j] = slice[j + 1];
                    swapped[j + 1] = slice[j];
                }
                text = swapped.toString('utf16le');
            } else {
                text = buf.subarray(strOff, strOff + len).toString('latin1');
            }
            text = text.replace(/\0/g, '').trim();
            if (text && !out.includes(text)) out.push(text);
        }
    } catch { /* ignore malformed name table */ }
    return out;
}

function mimeForUrlOrExt(str, fallback = 'font/ttf') {
    const clean = String(str || '').split('?')[0].toLowerCase();
    const ext = clean.split('.').pop();
    return FONT_MIME[ext] || fallback;
}

async function fetchLimited(url, maxBytes, headers = {}, timeoutMs = 10000) {
    const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
            'user-agent': UA,
            'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
            ...headers
        }
    });
    if (!res.ok) return null;
    const len = Number(res.headers.get('content-length') || 0);
    if (len > maxBytes) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > maxBytes) return null;
    return { buf, contentType: res.headers.get('content-type') || '' };
}

function pickBestFontFaceFromCss(css, targetWeight, targetStyle) {
    const blocks = [];
    const re = /(?:\/\*\s*([a-z0-9_-]+)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/gi;
    let m;
    while ((m = re.exec(css))) {
        const subset = (m[1] || '').toLowerCase();
        const body = m[2];
        const urlM = body.match(/url\(\s*['"]?(https?:\/\/[^'")\s]+)['"]?\s*\)/i);
        if (!urlM) continue;
        const wM = body.match(/font-weight\s*:\s*(\d+)/i);
        const sM = body.match(/font-style\s*:\s*([a-z]+)/i);
        const w = wM ? parseInt(wM[1], 10) : 400;
        const st = sM ? sM[1].toLowerCase() : 'normal';
        const url = urlM[1];
        const extScore = /\.woff2(\?|$)/i.test(url) ? 0 : (/\.woff(\?|$)/i.test(url) ? 1 : 2);
        const subsetPenalty = subset === 'latin' || !subset ? 0 : 10000;
        const stylePenalty = st === targetStyle ? 0 : 1000;
        const weightDiff = Math.abs(w - targetWeight);
        blocks.push({ url, score: subsetPenalty + stylePenalty + weightDiff + extScore });
    }
    blocks.sort((a, b) => a.score - b.score);
    return blocks[0] ? blocks[0].url : null;
}

async function fetchGoogleFont(candidates, weight, style) {
    const ital = style === 'italic' ? 1 : 0;
    const gfCandidates = candidates.filter((c) => c.weightStrippedOnly);
    for (const c of gfCandidates) {
        const family = c.query;
        const urls = [
            `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:ital,wght@${ital},${weight}&display=swap`,
            `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}&display=swap`,
            `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}&display=swap`
        ];
        for (const cssUrl of urls) {
            try {
                const cssRes = await fetchLimited(cssUrl, 512 * 1024, {}, 7000);
                if (!cssRes) continue;
                const css = cssRes.buf.toString('utf8');
                const fontUrl = pickBestFontFaceFromCss(css, weight, style);
                if (!fontUrl) continue;
                const parsed = new URL(fontUrl);
                if (!parsed.hostname.endsWith('gstatic.com')) continue;
                const bin = await fetchLimited(fontUrl, MAX_FONT_BYTES, {}, 10000);
                if (!bin) continue;
                return {
                    buf: bin.buf,
                    mime: mimeForUrlOrExt(fontUrl, 'font/woff2'),
                    provider: 'googlefonts',
                    file: family,
                    matchScore: c.exact ? 300 : 250
                };
            } catch { /* try next */ }
        }
    }
    return null;
}

function scoreNameMatch(entryName, rawHint, strippedHint) {
    const baseStem = String(entryName || '').split('/').pop().replace(/\.[^.]+$/, '').trim().toLowerCase();
    const hintStem = String(rawHint || '').replace(/\.[^.]+$/, '').trim().toLowerCase();
    const normEntry = normAlphaNum(baseStem);
    const normHint = normAlphaNum(hintStem);
    const normStripped = normAlphaNum(strippedHint);

    if (hintStem && baseStem === hintStem) return 300;
    if (normHint && normEntry === normHint) return 250;
    if (normStripped && normEntry === normStripped) return 80;
    if (normHint && (normEntry.includes(normHint) || normHint.includes(normEntry))) return 60;
    if (normStripped && (normEntry.includes(normStripped) || normStripped.includes(normEntry))) return 30;
    return 0;
}

async function fetchCdnFont(candidates, rawHint, weight, style) {
    const strippedHint = stripLicenseAndFileTags(stripWeightsAndStyle(
        String(rawHint || '').replace(/\.(ttf|otf|woff2?)$/i, '').replace(/[_]+/g, ' ')
    ));
    const tried = new Set();
    let best = null;

    for (const c of candidates) {
        const slug = c.query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (!slug || tried.has(slug)) continue;
        tried.add(slug);
        try {
            const cssUrl = `https://fonts.cdnfonts.com/css/${encodeURIComponent(slug)}`;
            const cssRes = await fetchLimited(cssUrl, 512 * 1024, {}, 7000);
            if (!cssRes) continue;
            const css = cssRes.buf.toString('utf8');
            const fontUrl = pickBestFontFaceFromCss(css, weight, style);
            if (!fontUrl) continue;
            const parsed = new URL(fontUrl);
            if (!parsed.hostname.endsWith('cdnfonts.com')) continue;
            const urlFile = parsed.pathname.split('/').pop() || '';
            const nameScore = Math.max(
                scoreNameMatch(urlFile, rawHint, strippedHint),
                c.exact ? 200 : 70
            );
            const bin = await fetchLimited(fontUrl, MAX_FONT_BYTES, { referer: 'https://fonts.cdnfonts.com/' }, 10000);
            if (!bin) continue;
            const res = {
                buf: bin.buf,
                mime: mimeForUrlOrExt(fontUrl, 'font/woff'),
                provider: 'cdnfonts',
                file: urlFile || slug,
                matchScore: nameScore
            };
            if (nameScore >= 250) return res;
            if (!best || res.matchScore > best.matchScore) best = res;
        } catch { /* try next */ }
    }
    return best;
}

function scoreZipFontEntry(name, rawHint, strippedHint, weight, style) {
    const base = name.split('/').pop().toLowerCase();
    const isItalic = /italic|oblique/i.test(base);
    const wantsItalic = style === 'italic';
    let score = scoreNameMatch(base, rawHint, strippedHint);
    if (isItalic === wantsItalic) score += 20;
    if (weight >= 800 && /black|heavy|extrabold/i.test(base)) score += 15;
    else if (weight >= 600 && /bold/i.test(base)) score += 10;
    else if (weight <= 450 && /regular|normal/i.test(base)) score += 10;
    if (/\.otf$/i.test(base)) score += 2;
    if (/\.ttf$/i.test(base)) score += 3;
    return score;
}

async function fetchDaFont(candidates, rawHint, weight, style) {
    const strippedHint = stripLicenseAndFileTags(stripWeightsAndStyle(
        String(rawHint || '').replace(/\.(ttf|otf|woff2?)$/i, '').replace(/[_]+/g, ' ')
    ));
    const triedQueries = new Set();
    const triedSlugs = new Set();
    let bestOverall = null;

    for (const c of candidates) {
        const q = c.query;
        if (q.length < 2) continue;
        const qKey = q.toLowerCase();
        if (triedQueries.has(qKey)) continue;
        triedQueries.add(qKey);

        try {
            const searchUrl = `https://www.dafont.com/search.php?q=${encodeURIComponent(q)}`;
            const page = await fetchLimited(searchUrl, 2 * 1024 * 1024, { referer: 'https://www.dafont.com/' }, 9000);
            const slugs = [];
            if (page) {
                const html = page.buf.toString('utf8');
                for (const m of html.matchAll(/(?:https?:)?\/\/dl\.dafont\.com\/dl\/\?f=([a-zA-Z0-9_-]+)/g)) {
                    if (!slugs.includes(m[1])) slugs.push(m[1]);
                }
            }
            if (!slugs.length && qSnake && qSnake.length >= 3) {
                slugs.push(qSnake, `${qSnake}_2`, `${qSnake}_3`);
            }
            if (!slugs.length) continue;

            const qNorm = q.toLowerCase().replace(/[^a-z0-9]/g, '');
            const qSnake = q.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
            slugs.sort((a, b) => {
                const rank = (s) => {
                    const sl = s.toLowerCase();
                    const sBase = sl.replace(/[_-]\d+$/, '').replace(/[_-]/g, '');
                    if (sl.replace(/[_-]/g, '') === qNorm) return 0;
                    if (sBase === qNorm) return 1;
                    if (sl.startsWith(qNorm)) return 2;
                    if (sl.includes(qNorm)) return 3;
                    return 4;
                };
                return rank(a) - rank(b);
            });

            // Probe _2, _3, _4 numbered variants on DaFont in case page 1 omitted them
            const slugQueue = slugs.slice(0, 8);
            const strippedNorm = normAlphaNum(strippedHint);
            const strippedSnake = String(strippedHint || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
            for (const [normVal, snakeVal] of [[qNorm, qSnake], [strippedNorm, strippedSnake]]) {
                if (snakeVal && slugs.some((s) => s.toLowerCase().replace(/[_-]/g, '') === normVal)) {
                    for (const suffix of ['_2', '_3', '_4']) {
                        const probe = `${snakeVal}${suffix}`;
                        if (!slugQueue.some((s) => s.toLowerCase() === probe)) {
                            slugQueue.push(probe);
                        }
                    }
                }
            }

            for (const slug of slugQueue) {
                const slugKey = slug.toLowerCase();
                if (triedSlugs.has(slugKey)) continue;
                triedSlugs.add(slugKey);

                const dlUrl = `https://dl.dafont.com/dl/?f=${encodeURIComponent(slug)}`;
                const zRes = await fetchLimited(dlUrl, MAX_ZIP_BYTES, { referer: 'https://www.dafont.com/' }, 15000);
                if (!zRes || zRes.buf.length < 4 || zRes.buf[0] !== 0x50 || zRes.buf[1] !== 0x4b) continue;
                const zip = readZip(zRes.buf);
                const fontEntries = zip.entries.filter((e) => {
                    const lower = e.name.toLowerCase();
                    if (e.name.endsWith('/') || lower.includes('__macosx/')) return false;
                    const ext = lower.split('.').pop();
                    return FONT_MIME[ext] && e.usize > 0 && e.usize <= MAX_FONT_BYTES;
                });
                if (!fontEntries.length) continue;

                fontEntries.sort((a, b) =>
                    scoreZipFontEntry(b.name, rawHint, strippedHint, weight, style)
                    - scoreZipFontEntry(a.name, rawHint, strippedHint, weight, style)
                );
                const picked = fontEntries[0];
                const buf = zip.read(picked);
                const fileScore = scoreZipFontEntry(picked.name, rawHint, strippedHint, weight, style);
                const internalNames = readFontNames(buf);
                const internalScore = internalNames.reduce(
                    (mx, nm) => Math.max(mx, scoreNameMatch(nm, rawHint, strippedHint)),
                    0
                );
                const pickedScore = Math.max(fileScore, internalScore + 20);
                const ext = picked.name.toLowerCase().split('.').pop();
                const candidateRes = {
                    buf,
                    mime: FONT_MIME[ext] || 'font/ttf',
                    provider: 'dafont',
                    file: `${slug}/${picked.name.split('/').pop()}`,
                    matchScore: pickedScore
                };

                if (pickedScore >= 250) return candidateRes;
                if (!bestOverall || candidateRes.matchScore > bestOverall.matchScore) {
                    bestOverall = candidateRes;
                }
            }

            if (bestOverall && bestOverall.matchScore >= 250) return bestOverall;
        } catch { /* try next */ }
    }
    return bestOverall;
}

module.exports = async (req, res) => {
    res.setHeader('access-control-allow-origin', '*');
    try {
        const name = String(req.query.name || req.query.family || '').trim();
        if (!name || name.length > 160) {
            return res.status(400).json({ ok: false, error: 'parameter name font tidak valid' });
        }
        const weight = Math.max(100, Math.min(900, parseInt(req.query.weight, 10) || 400));
        const style = String(req.query.style || '').toLowerCase() === 'italic' ? 'italic' : 'normal';
        const source = String(req.query.source || '').toLowerCase();

        const key = `${source}|${name.toLowerCase()}|${weight}|${style}`;
        const cached = CACHE.get(key);
        if (cached) {
            if (cached.ok) {
                res.setHeader('content-type', cached.mime);
                res.setHeader('cache-control', 'public, max-age=0, must-revalidate');
                res.setHeader('x-font-provider', cached.provider);
                res.setHeader('x-font-file', encodeURIComponent(cached.file || ''));
                return res.status(200).send(cached.buf);
            }
            if (Date.now() - cached.ts < NEG_TTL_MS) {
                return res.status(404).json({ ok: false, error: 'font tidak ditemukan' });
            }
        }

        const candidates = buildCandidates(name);
        let found = null;
        if (source === 'googlefonts') {
            found = await fetchGoogleFont(candidates, weight, style)
                || await fetchCdnFont(candidates, name, weight, style);
        } else {
            found = await fetchGoogleFont(candidates, weight, style);
            if (!found) {
                const dafontRes = await fetchDaFont(candidates, name, weight, style);
                if (dafontRes && dafontRes.matchScore >= 200) {
                    found = dafontRes;
                } else {
                    const cdnRes = await fetchCdnFont(candidates, name, weight, style);
                    if (dafontRes && cdnRes) {
                        found = dafontRes.matchScore >= cdnRes.matchScore ? dafontRes : cdnRes;
                    } else {
                        found = dafontRes || cdnRes;
                    }
                }
            }
        }

        if (!found) {
            setCache(key, { ok: false });
            return res.status(404).json({ ok: false, error: `font "${name}" tidak ditemukan di Google Fonts / DaFont / CDNFonts` });
        }

        setCache(key, { ok: true, ...found });
        res.setHeader('content-type', found.mime);
        res.setHeader('cache-control', 'public, max-age=0, must-revalidate');
        res.setHeader('x-font-provider', found.provider);
        res.setHeader('x-font-file', encodeURIComponent(found.file || ''));
        return res.status(200).send(found.buf);
    } catch (e) {
        return res.status(500).json({ ok: false, error: e.message });
    }
};
