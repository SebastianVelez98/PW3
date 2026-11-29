/**
 * Observabilidad mínima sin dependencias:
 *  - log(): una línea JSON por evento en stdout/stderr (Render la muestra en la pestaña Logs).
 *  - metrics: contadores y percentiles de latencia en memoria, expuestos en GET /api/metrics.
 */

const LOG_LEVEL = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' || process.env.VITEST ? 'silent' : 'info');
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

export function log(level, msg, fields = {}) {
  if ((LEVELS[level] ?? 20) < (LEVELS[LOG_LEVEL] ?? 20)) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    console.log(line);
  }
}

const MAX_SAMPLES = 2000;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

function createMetrics() {
  const startedAt = Date.now();
  let total = 0;
  const byStatusClass = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  const byRoute = new Map();
  const samples = []; // ventana deslizante de latencias de la API (ms)

  return {
    record({ route, method, status, ms }) {
      total += 1;
      const cls = status ? `${String(status)[0]}xx` : null;
      if (cls && cls in byStatusClass) byStatusClass[cls] += 1;
      if (route === 'static') return;

      const key = `${method} ${route}`;
      const entry = byRoute.get(key) || { count: 0, errors: 0, totalMs: 0 };
      entry.count += 1;
      entry.totalMs += ms;
      if (status >= 500) entry.errors += 1;
      byRoute.set(key, entry);

      samples.push(ms);
      if (samples.length > MAX_SAMPLES) samples.shift();
    },

    snapshot() {
      const sorted = [...samples].sort((a, b) => a - b);
      const uptimeSeg = Math.round((Date.now() - startedAt) / 1000);
      return {
        uptimeSeg,
        totalPeticiones: total,
        peticionesPorMinuto: uptimeSeg > 0 ? Number(((total / uptimeSeg) * 60).toFixed(2)) : 0,
        porEstado: { ...byStatusClass },
        tasaErrores5xx: total > 0 ? Number((byStatusClass['5xx'] / total).toFixed(4)) : 0,
        latenciaApiMs: {
          muestras: sorted.length,
          p50: percentile(sorted, 50),
          p95: percentile(sorted, 95),
          p99: percentile(sorted, 99)
        },
        porRuta: Object.fromEntries(
          [...byRoute].map(([k, v]) => [k, { peticiones: v.count, errores5xx: v.errors, promedioMs: Number((v.totalMs / v.count).toFixed(2)) }])
        ),
        memoriaMb: Number((process.memoryUsage().rss / 1024 / 1024).toFixed(1))
      };
    }
  };
}

export const metrics = createMetrics();
