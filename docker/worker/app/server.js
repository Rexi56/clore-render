/**
 * Standalone Node.js server (no Vercel required).
 * Serves static assets, /api/effects, and /api/am.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const amHandler = require('./api/am.js');
const fontHandler = require('./api/font.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.wasm': 'application/wasm'
};

function createResAdapter(nodeRes) {
    let statusCode = 200;
    const adapter = {
        setHeader(k, v) {
            nodeRes.setHeader(k, v);
        },
        status(code) {
            statusCode = code;
            return adapter;
        },
        json(obj) {
            if (!nodeRes.hasHeader('content-type')) {
                nodeRes.setHeader('content-type', 'application/json; charset=utf-8');
            }
            nodeRes.writeHead(statusCode);
            nodeRes.end(JSON.stringify(obj));
        },
        send(body) {
            nodeRes.writeHead(statusCode);
            nodeRes.end(body);
        }
    };
    return adapter;
}

async function handleApiEffects(res) {
    const effectsDir = path.join(ROOT, 'effects');
    let files = [];
    try {
        const entries = await fs.promises.readdir(effectsDir, { withFileTypes: true });
        files = entries
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.xml'))
            .map((e) => ({ name: e.name }))
            .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
        files = [];
    }
    res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache'
    });
    res.end(JSON.stringify({ files }));
}

async function handleStatic(reqPath, method, res) {
    let decoded;
    try {
        decoded = decodeURIComponent(reqPath);
    } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
    }

    if (decoded === '/') decoded = '/index.html';
    const rel = decoded.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT, rel);

    // Block path traversal outside workspace root
    if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
    }

    let stat;
    try {
        stat = await fs.promises.stat(filePath);
    } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
    }

    const finalPath = stat.isDirectory() ? path.join(filePath, 'index.html') : filePath;
    try {
        const finalStat = stat.isDirectory() ? await fs.promises.stat(finalPath) : stat;
        if (!finalStat.isFile()) {
            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Not Found');
            return;
        }
        const ext = path.extname(finalPath).toLowerCase();
        const mime = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, {
            'content-type': mime,
            'content-length': finalStat.size,
            'cache-control': ext === '.html' || ext === '.js' ? 'no-cache' : 'public, max-age=3600'
        });
        if (method === 'HEAD') {
            res.end();
            return;
        }
        fs.createReadStream(finalPath).pipe(res);
    } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
    }
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Method Not Allowed');
        return;
    }

    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    try {
        // URL clean: halaman render di root. Path lama redirect ke /,
        // query ?url=<link preset> dipertahankan.
        if (reqUrl.pathname === '/runtime/review.html' || reqUrl.pathname === '/runtime/review') {
            res.writeHead(302, { location: '/' + reqUrl.search });
            res.end();
            return;
        }
        if (reqUrl.pathname === '/api/am' || reqUrl.pathname === '/api/font') {
            const reqAdapter = {
                method,
                headers: req.headers,
                url: req.url,
                query: Object.fromEntries(reqUrl.searchParams.entries())
            };
            const fn = reqUrl.pathname === '/api/font' ? fontHandler : amHandler;
            await fn(reqAdapter, createResAdapter(res));
            return;
        }

        if (reqUrl.pathname === '/api/effects') {
            await handleApiEffects(res);
            return;
        }

        await handleStatic(reqUrl.pathname, method, res);
    } catch (err) {
        if (!res.headersSent) {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        }
        res.end(JSON.stringify({ ok: false, error: err.message || 'Internal Server Error' }));
    }
});

if (require.main === module) {
    server.listen(PORT, HOST, () => {
        const displayHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
        console.log(`Rexu AM Render server running at http://${displayHost}:${PORT}/`);
        console.log(`  Render        : http://${displayHost}:${PORT}/  (tambah ?url=<link preset> untuk langsung muat)`);
    });
}

module.exports = { server };
