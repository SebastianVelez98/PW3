/**
 * Prueba de rendimiento de la API con autocannon.
 *   npm run perf                                   → contra http://localhost:3000
 *   npm run perf -- https://aromapos-pwa.onrender.com
 * Opcional: PERF_CONNECTIONS (10), PERF_DURATION seg (20).
 * Guarda el resultado en perf/resultados-<fecha>.json como evidencia.
 */
import fs from 'node:fs';
import path from 'node:path';
import autocannon from 'autocannon';

const baseUrl = (process.argv[2] || process.env.PERF_URL || 'http://localhost:3000').replace(/\/+$/, '');
const connections = Number(process.env.PERF_CONNECTIONS || 10);
const duration = Number(process.env.PERF_DURATION || 20);

const escenarios = [
  { nombre: 'Health check (incluye ping a BD)', path: '/api/health' },
  { nombre: 'Listado de carta', path: '/api/menu' },
  { nombre: 'Búsqueda en carta', path: '/api/menu?busqueda=cafe' },
  { nombre: 'Detalle de ítem', path: '/api/menu/1' }
];

function run(escenario) {
  return new Promise((resolve, reject) => {
    const instance = autocannon(
      { url: `${baseUrl}${escenario.path}`, connections, duration, headers: { accept: 'application/json' } },
      (err, result) => (err ? reject(err) : resolve(result))
    );
    autocannon.track(instance, { renderProgressBar: false, renderResultsTable: false });
  });
}

const resultados = [];
console.log(`Prueba de carga contra ${baseUrl} · ${connections} conexiones · ${duration}s por escenario\n`);

for (const escenario of escenarios) {
  const r = await run(escenario);
  const fila = {
    escenario: escenario.nombre,
    ruta: escenario.path,
    peticionesTotales: r.requests.total,
    reqPorSeg: r.requests.average,
    latenciaMediaMs: r.latency.average,
    latenciaP50Ms: r.latency.p50,
    latenciaP90Ms: r.latency.p90,
    latenciaP99Ms: r.latency.p99,
    errores: r.errors + r.timeouts,
    respuestasNo2xx: r.non2xx
  };
  resultados.push(fila);
  console.log(
    `${fila.escenario.padEnd(36)} ${String(fila.reqPorSeg).padStart(8)} req/s · p50 ${fila.latenciaP50Ms} ms · p99 ${fila.latenciaP99Ms} ms · no-2xx ${fila.respuestasNo2xx}`
  );
}

const outDir = path.resolve('perf');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `resultados-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(
  outFile,
  JSON.stringify({ fecha: new Date().toISOString(), baseUrl, connections, duracionSeg: duration, resultados }, null, 2)
);
console.log(`\nResultados guardados en ${path.relative(process.cwd(), outFile)}`);

if (resultados.some((r) => r.errores > 0 || r.respuestasNo2xx > 0)) {
  process.exitCode = 1;
}
