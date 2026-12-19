const zlib = require('zlib');

/**
 * Minimal synchronous ZIP reader (central directory + store / inflateRaw).
 * Shared by /api/am and /api/font so ZIP extraction is never duplicated.
 */
function readZip(buf) {
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('bukan file zip');
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const entries = [];
    for (let n = 0; n < count; n++) {
        if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
        const method = buf.readUInt16LE(off + 10);
        const csize = buf.readUInt32LE(off + 20);
        const usize = buf.readUInt32LE(off + 24);
        const nlen = buf.readUInt16LE(off + 28);
        const elen = buf.readUInt16LE(off + 30);
        const clen = buf.readUInt16LE(off + 32);
        const lho = buf.readUInt32LE(off + 42);
        if (off + 46 + nlen > buf.length) break;
        const name = buf.slice(off + 46, off + 46 + nlen).toString('utf8');
        entries.push({ name, method, csize, usize, lho });
        off += 46 + nlen + elen + clen;
    }
    const read = (e) => {
        if (e.lho + 30 > buf.length || buf.readUInt32LE(e.lho) !== 0x04034b50) {
            throw new Error(`header zip rusak pada ${e.name}`);
        }
        const nlen = buf.readUInt16LE(e.lho + 26);
        const elen = buf.readUInt16LE(e.lho + 28);
        const start = e.lho + 30 + nlen + elen;
        if (start + e.csize > buf.length) throw new Error(`ukuran entri zip tidak valid pada ${e.name}`);
        const raw = buf.slice(start, start + e.csize);
        if (e.method === 0) return raw;
        if (e.method === 8) return zlib.inflateRawSync(raw);
        throw new Error(`metode kompresi ${e.method} tidak didukung`);
    };
    return { entries, read };
}

module.exports = { readZip };
