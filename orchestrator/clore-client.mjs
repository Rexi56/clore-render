/**
 * clore-client.mjs — client API Clore.ai, satu-satunya file yang tahu
 * bentuk API Clore. Field diverifikasi dari docs resmi
 * https://docs.clore.ai/for-hosts/api.md pada 2026-12-19:
 *
 *   - Base URL https://api.clore.ai/v1/, header auth: <token>
 *   - Semua respons JSON punya field code (0 = normal,
 *     5 = rate limit 1 req/detik, 6 = error di field error)
 *   - GET  marketplace  -> { servers: [{ id, mrl, rented,
 *        price: { on_demand: { bitcoin: <per hari> }, spot: {...} },
 *        specs: { gpu, gpuram, ram, net, ... } }], my_servers, code }
 *   - POST create_order { currency, image, renting_server, type:
 *        "on-demand"|"spot", ports?, env?, command?, required_price?,
 *        rental_hours?, ssh_password?, ... } -> { code }  (TANPA order id!)
 *   - GET  my_orders?return_completed= -> { orders: [{ id, si, ct, price,
 *        currency, image, spot, expired, spend, ... }], code }
 *   - POST cancel_order { id, issue? } -> { code }
 *   - GET  wallets -> { wallets: [{ name, balance, ... }], code }
 *
 * Karena create_order tidak mengembalikan order id, orkestrator mencari
 * order barunya lewat my_orders (cocokkan si + ct terbaru).
 */
const BASE = process.env.CLORE_API_BASE || 'https://api.clore.ai/v1';

export class CloreError extends Error {
  constructor(message, { code = null, error = null, httpStatus = null } = {}) {
    super(message);
    this.name = 'CloreError';
    this.code = code;
    this.error = error;
    this.httpStatus = httpStatus;
  }
}

export class CloreClient {
  constructor(token) {
    if (!token) throw new Error('CLORE_API_TOKEN kosong');
    this.token = token;
    this._lastAt = 0;
    this._chain = Promise.resolve();
  }

  // Rate limit Clore: 1 request/detik per token. Serialkan semua
  // request dan beri jeda minimal 1,1 detik antar request.
  _enqueue(fn) {
    const run = async () => {
      const wait = this._lastAt + 1100 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this._lastAt = Date.now();
      return fn();
    };
    const p = this._chain.then(run, run);
    this._chain = p.catch(() => {});
    return p;
  }

  async _request(method, route, body) {
    return this._enqueue(async () => {
      let res;
      try {
        res = await fetch(BASE + route, {
          method,
          headers: {
            auth: this.token,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30000),
        });
      } catch (e) {
        throw new CloreError('network error ke Clore ' + route + ': ' + e.message);
      }
      let data = null;
      try { data = await res.json(); } catch {}
      if (!data || typeof data.code !== 'number') {
        throw new CloreError('respons Clore tidak dikenal (HTTP ' + res.status + ')', { httpStatus: res.status });
      }
      if (data.code !== 0) {
        throw new CloreError(
          'Clore ' + route + ' code=' + data.code + (data.error ? ' error=' + data.error : ''),
          { code: data.code, error: data.error || null, httpStatus: res.status },
        );
      }
      return data;
    });
  }

  marketplace() { return this._request('GET', '/marketplace'); }
  wallets() { return this._request('GET', '/wallets'); }
  myOrders(returnCompleted = false) {
    return this._request('GET', '/my_orders' + (returnCompleted ? '?return_completed=true' : ''));
  }
  createOrder(body) { return this._request('POST', '/create_order', body); }
  cancelOrder(id, issue) {
    return this._request('POST', '/cancel_order', issue ? { id, issue: String(issue).slice(0, 2048) } : { id });
  }
}

/**
 * Pilih server termurah yang LAYAK dari respons marketplace.
 * Filter: tidak rented, model GPU cocok daftar, 1 GPU saja (atau partial
 * rental tersedia), CPU >= minCpuCores, RAM >= minRamGb (encode VP9
 * CPU-bound, jangan ambil 2 core), reliability >= minReliability bila
 * field-nya ada di respons (nama field reliability TIDAK terdokumentasi
 * di docs API per 2026-12-19; dicoba beberapa nama umum, dan server
 * tanpa field itu tidak digugurkan), menerima mata uang order, harga
 * <= maxPricePerDay (mata uang order) dan <= maxPriceUsdPerHour bila
 * harga USD tersedia / bisa dikonversi via btcUsdRate.
 * Harga Clore itu per HARI. Di antara yang lolos, termurah yang menang —
 * bukan termurah membabi buta.
 */
export function pickServer(market, {
  gpuModels, currency, maxPricePerDay = 0, excludeIds = new Set(),
  minCpuCores = 4, minRamGb = 8, minReliability = 90,
  maxPriceUsdPerHour = 0.05, btcUsdRate = 0,
}) {
  const patterns = (gpuModels || []).map((m) =>
    new RegExp(m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s*') + '(?![0-9])', 'i'));
  const mine = new Set(market.my_servers || []);
  const candidates = (market.servers || []).filter((s) => {
    if (s.rented || mine.has(s.id) || excludeIds.has(s.id)) return false;
    const specs = s.specs || {};
    const gpu = String(specs.gpu || '');
    if (!patterns.some((re) => re.test(gpu))) return false;
    // 1 GPU saja, kecuali partial rental (bisa sewa 1 dari banyak).
    const countMatch = gpu.match(/^(\d+)\s*x/i);
    const gpuCount = countMatch ? Number(countMatch[1]) : 1;
    const partial = s.partial_gpu_rental && s.partial_gpu_rental.available_gpus > 0;
    if (gpuCount > 1 && !partial) return false;
    // CPU: specs.cpus format "4/16" (core/thread) atau angka.
    const cpuMatch = String(specs.cpus ?? '').match(/^(\d+)/);
    const cores = cpuMatch ? Number(cpuMatch[1]) : 0;
    if (cores && cores < minCpuCores) return false;
    if (typeof specs.ram === 'number' && specs.ram < minRamGb) return false;
    // Reliability: field tidak terdokumentasi; saring hanya bila ada.
    const rel = s.reliability ?? specs.reliability ?? s.rating ?? specs.rating;
    if (typeof rel === 'number' && rel < minReliability) return false;
    const price = s.price && s.price.on_demand && s.price.on_demand[currency];
    if (typeof price !== 'number' || price <= 0) return false;
    if (maxPricePerDay > 0 && price > maxPricePerDay) return false;
    if (maxPriceUsdPerHour > 0) {
      const usdPerDay = s.price.on_demand.usd;
      let usdPerHour = null;
      if (typeof usdPerDay === 'number' && usdPerDay > 0) usdPerHour = usdPerDay / 24;
      else if (currency === 'bitcoin' && btcUsdRate > 0) usdPerHour = (price * btcUsdRate) / 24;
      if (usdPerHour !== null && usdPerHour > maxPriceUsdPerHour) return false;
    }
    return true;
  });
  candidates.sort((a, b) => a.price.on_demand[currency] - b.price.on_demand[currency]);
  return candidates[0] || null;
}
