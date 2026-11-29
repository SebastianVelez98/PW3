/**
 * Servidor API REST de AromaPOS (Cafetería, Menú y Pedidos) + hosting de la PWA compilada.
 * Persistencia: PostgreSQL (Neon) cuando existe DATABASE_URL; archivo JSON local en desarrollo/pruebas.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  calcularMetricasMenu,
  calcularResumenPedidos,
  enriquecerItemMenu
} from './domain.mjs';
import { safeEqual, verifyPassword } from './security.mjs';
import { createJsonStore } from './store/jsonStore.mjs';
import { log, metrics } from './observability.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const SESSION_TTL_SECONDS = 8 * 60 * 60; // un turno de 8 horas
const MAX_BODY_BYTES = 100 * 1024;
const APP_VERSION = process.env.RENDER_GIT_COMMIT?.slice(0, 7) || process.env.npm_package_version || 'dev';
const CORS_ORIGINS = String(process.env.CORS_ORIGINS || '')
  .split(',')
  .map((o) => o.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const DEV_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// Selección perezosa del almacenamiento (permite a las pruebas fijar variables antes del primer uso)
let storePromise = null;
export function getStore() {
  if (!storePromise) {
    if (process.env.DATABASE_URL) {
      storePromise = import('./store/pgStore.mjs').then((m) => m.createPgStore(process.env.DATABASE_URL));
    } else if (IS_PRODUCTION) {
      storePromise = Promise.reject(new Error('[AromaPOS] DATABASE_URL es obligatorio en producción.'));
      storePromise.catch(() => {});
    } else {
      storePromise = Promise.resolve(createJsonStore());
    }
  }
  return storePromise;
}

function resolveSessionSecret() {
  const secret = process.env.SESSION_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (IS_PRODUCTION) {
    throw new Error(
      '[AromaPOS] SESSION_SECRET es obligatorio en producción (mínimo 32 caracteres). ' +
        "Genera uno con: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\""
    );
  }
  if (secret) {
    console.warn('[AromaPOS] SESSION_SECRET tiene menos de 32 caracteres; se usará un secreto aleatorio temporal.');
  }
  // Desarrollo: secreto aleatorio por proceso (las sesiones se invalidan al reiniciar el servidor)
  return crypto.randomBytes(48).toString('hex');
}

const SESSION_SECRET = resolveSessionSecret();

// Tokens revocados por logout (sid -> exp). Vive en memoria: en entornos serverless con varias
// instancias la revocación es por instancia; la expiración (exp) limita la vida del token igualmente.
const revokedSessions = new Map();

function revokeSession(sid) {
  const ahora = Math.floor(Date.now() / 1000);
  for (const [key, exp] of revokedSessions) {
    if (exp <= ahora) revokedSessions.delete(key);
  }
  let exp = ahora + SESSION_TTL_SECONDS;
  try {
    const parsed = JSON.parse(Buffer.from(String(sid).split('.')[0], 'base64url').toString('utf8'));
    if (Number.isFinite(parsed?.exp)) exp = parsed.exp;
  } catch {
    // token malformado: se revoca con la duración máxima
  }
  revokedSessions.set(sid, exp);
}

function normalizarCodigo(codigo) {
  return String(codigo ?? '').trim().toUpperCase().replace(/\s+/g, '-');
}

function normalizarTexto(texto) {
  return String(texto ?? '').trim().replace(/\s+/g, ' ');
}

function validarMenuPayload(body) {
  const detalles = [];
  const codigoRaw = typeof body?.codigo === 'string' ? normalizarCodigo(body.codigo) : '';
  const nombreRaw = typeof body?.nombre === 'string' ? normalizarTexto(body.nombre) : '';
  const descRaw = typeof body?.descripcion === 'string' ? normalizarTexto(body.descripcion) : '';
  const catRaw =
    body?.categoria === undefined
      ? 'Café de Especialidad'
      : typeof body.categoria === 'string'
        ? normalizarTexto(body.categoria) || 'Café de Especialidad'
        : '';
  const precioNum = Number(body?.precio);
  const porcionesNum = body?.porciones === undefined ? 0 : Number(body.porciones);
  const tiempoNum = body?.tiempoPreparacion === undefined ? 5 : Number(body.tiempoPreparacion);

  if (!codigoRaw) {
    detalles.push({ campo: 'codigo', mensaje: 'El código del plato/bebida es obligatorio.', codigo: 'too_small' });
  } else if (codigoRaw.length > 40) {
    detalles.push({ campo: 'codigo', mensaje: 'El código no puede exceder 40 caracteres.', codigo: 'too_big' });
  }

  if (!nombreRaw) {
    detalles.push({ campo: 'nombre', mensaje: 'El nombre es obligatorio.', codigo: 'too_small' });
  } else if (nombreRaw.length > 120) {
    detalles.push({ campo: 'nombre', mensaje: 'El nombre no puede exceder 120 caracteres.', codigo: 'too_big' });
  }

  if (descRaw.length > 400) {
    detalles.push({ campo: 'descripcion', mensaje: 'La descripción no puede superar los 400 caracteres.', codigo: 'too_big' });
  }

  if (!catRaw) {
    detalles.push({ campo: 'categoria', mensaje: 'La categoría es obligatoria.', codigo: 'too_small' });
  }

  if (body?.precio === undefined || body?.precio === '' || Number.isNaN(precioNum)) {
    detalles.push({ campo: 'precio', mensaje: 'El precio debe ser un número válido.', codigo: 'invalid_type' });
  } else if (precioNum <= 0) {
    detalles.push({ campo: 'precio', mensaje: 'El precio debe ser mayor a 0.', codigo: 'too_small' });
  } else if (precioNum > 5000) {
    detalles.push({ campo: 'precio', mensaje: 'El precio no puede exceder 5,000.', codigo: 'too_big' });
  }

  if (Number.isNaN(porcionesNum) || !Number.isInteger(porcionesNum) || porcionesNum < 0 || porcionesNum > 10000) {
    detalles.push({ campo: 'porciones', mensaje: 'Las porciones deben ser un entero entre 0 y 10,000.', codigo: 'invalid_type' });
  }

  if (Number.isNaN(tiempoNum) || !Number.isInteger(tiempoNum) || tiempoNum < 1 || tiempoNum > 120) {
    detalles.push({ campo: 'tiempoPreparacion', mensaje: 'El tiempo de preparación debe estar entre 1 y 120 min.', codigo: 'invalid_type' });
  }

  if (detalles.length > 0) {
    return { valid: false, detalles };
  }

  return {
    valid: true,
    data: {
      codigo: codigoRaw,
      nombre: nombreRaw,
      descripcion: descRaw,
      categoria: catRaw,
      precio: Number(precioNum.toFixed(2)),
      porciones: porcionesNum,
      tiempoPreparacion: tiempoNum
    }
  };
}

function validarPedidoPayload(body) {
  const detalles = [];
  const clienteNombre = normalizarTexto(body?.clienteNombre || '');
  const tipoServicio = String(body?.tipoServicio || 'En mesa');
  const numeroMesa = normalizarTexto(body?.numeroMesa || '');
  const metodoPago = String(body?.metodoPago || 'Efectivo');
  const notas = normalizarTexto(body?.notas || '');
  const items = Array.isArray(body?.items) ? body.items : [];

  if (!clienteNombre || clienteNombre.length < 2) {
    detalles.push({ campo: 'clienteNombre', mensaje: 'Indica el nombre del cliente o comensal.', codigo: 'too_small' });
  }
  if (!['En mesa', 'Para llevar', 'Domicilio'].includes(tipoServicio)) {
    detalles.push({ campo: 'tipoServicio', mensaje: 'Tipo de servicio inválido.', codigo: 'invalid_enum' });
  }
  if (tipoServicio === 'En mesa' && !numeroMesa) {
    detalles.push({ campo: 'numeroMesa', mensaje: 'Indica el número de mesa para consumo en local.', codigo: 'too_small' });
  }
  if (!['Efectivo', 'Tarjeta', 'Transferencia'].includes(metodoPago)) {
    detalles.push({ campo: 'metodoPago', mensaje: 'Método de pago inválido.', codigo: 'invalid_enum' });
  }
  if (items.length === 0) {
    detalles.push({ campo: 'items', mensaje: 'El pedido debe incluir al menos un ítem del menú.', codigo: 'too_small' });
  }

  const lineas = items.map((i) => ({
    menuId: Number(i?.menuId),
    cantidad: Math.floor(Number(i?.cantidad) || 0)
  }));
  if (lineas.some((l) => !Number.isInteger(l.menuId) || l.cantidad <= 0)) {
    detalles.push({ campo: 'items', mensaje: 'Cada ítem necesita un menuId válido y una cantidad mayor a 0.', codigo: 'invalid_type' });
  }

  if (detalles.length > 0) {
    return { valid: false, detalles };
  }

  // Agrupa líneas repetidas del mismo ítem para validar el stock sobre la cantidad total solicitada
  const agrupadas = new Map();
  for (const l of lineas) {
    agrupadas.set(l.menuId, (agrupadas.get(l.menuId) || 0) + l.cantidad);
  }

  return {
    valid: true,
    data: {
      clienteNombre,
      tipoServicio,
      numeroMesa: tipoServicio === 'En mesa' ? numeroMesa : '',
      metodoPago,
      notas,
      items: [...agrupadas].map(([menuId, cantidad]) => ({ menuId, cantidad }))
    }
  };
}

function errorPayload(codigo, mensaje, detalles = []) {
  return {
    ok: false,
    error: { codigo, mensaje, detalles },
    timestamp: new Date().toISOString()
  };
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const [k, ...rest] = part.trim().split('=');
    if (k) acc[k] = decodeURIComponent(rest.join('='));
    return acc;
  }, {});
}

function signSessionPayload(payloadB64) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(payloadB64).digest('base64url');
}

function createSessionToken(usuario) {
  const payload = Buffer.from(
    JSON.stringify({
      jti: crypto.randomUUID(),
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
      usuario
    }),
    'utf8'
  ).toString('base64url');
  const sig = signSessionPayload(payload);
  const token = `${payload}.${sig}`;
  return token;
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const sid = cookies['connect.sid'];
  if (!sid || revokedSessions.has(sid)) return null;

  const parts = sid.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  if (!safeEqual(signSessionPayload(payloadB64), sig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const ahora = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(parsed?.exp) || parsed.exp <= ahora) return null;
    return parsed?.usuario?.username ? parsed.usuario : null;
  } catch {
    return null;
  }
}

function buildSessionCookieHeader(req, tokenValue, { maxAge } = {}) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const isHttps = proto === 'https' || Boolean(req.socket?.encrypted);
  const origin = req.headers.origin;
  const host = req.headers.host || '';
  let isCrossOrigin = false;
  if (origin) {
    try {
      isCrossOrigin = new URL(origin).host !== host;
    } catch {
      isCrossOrigin = false;
    }
  }

  const sameSite = isCrossOrigin && isHttps ? 'None' : 'Lax';
  const secureFlag = isHttps ? '; Secure' : '';
  const maxAgeFlag = maxAge !== undefined ? `; Max-Age=${maxAge}` : '';
  return `connect.sid=${encodeURIComponent(tokenValue)}; Path=/${maxAgeFlag}; HttpOnly; SameSite=${sameSite}${secureFlag}`;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function tryServeStaticSpa(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (pathname === '/api' || pathname.startsWith('/api/')) return false;
  if (!fs.existsSync(DIST_DIR)) return false;

  const decodedPath = decodeURIComponent(pathname);
  const normalizedRel = path
    .normalize(decodedPath)
    .replace(/^(\.\.(\/|\\|$))+/, '')
    .replace(/^[/\\]+/, '');
  let targetFile = path.join(DIST_DIR, normalizedRel);

  if (targetFile !== DIST_DIR && !targetFile.startsWith(DIST_DIR + path.sep)) {
    return false;
  }

  let isSpaFallback = false;
  if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    const ext = path.extname(normalizedRel);
    if (ext && ext !== '.html') {
      return false;
    }
    targetFile = path.join(DIST_DIR, 'index.html');
    isSpaFallback = true;
    if (!fs.existsSync(targetFile)) {
      return false;
    }
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const isNoCache =
    isSpaFallback ||
    path.basename(targetFile) === 'index.html' ||
    path.basename(targetFile) === 'sw.js' ||
    ext === '.webmanifest';

  const headers = {
    'Content-Type': contentType,
    'Cache-Control': isNoCache ? 'no-cache, no-store, must-revalidate' : 'public, max-age=31536000, immutable',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'DENY',
    ...baseHeaders(req)
  };

  if (path.basename(targetFile) === 'sw.js') {
    headers['Service-Worker-Allowed'] = '/';
  }

  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(fs.readFileSync(targetFile));
  }
  return true;
}

class PayloadTooLargeError extends Error {}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let bytes = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_BODY_BYTES) {
        tooLarge = true;
        raw = '';
        reject(new PayloadTooLargeError(`El cuerpo de la solicitud excede ${MAX_BODY_BYTES / 1024} KB.`));
        return;
      }
      raw += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new SyntaxError('JSON inválido en el cuerpo de la solicitud.'));
      }
    });
    req.on('error', reject);
  });
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // peticiones del mismo origen sin cabecera Origin, curl, health checks
  const normalized = origin.replace(/\/+$/, '');
  try {
    if (new URL(normalized).host === req.headers.host) return true; // mismo origen (front servido por esta API)
  } catch {
    return false;
  }
  if (CORS_ORIGINS.includes(normalized)) return true;
  return !IS_PRODUCTION && DEV_ORIGIN_RE.test(normalized);
}

function baseHeaders(req) {
  const origin = req.headers.origin;
  return {
    'X-Content-Type-Options': 'nosniff',
    ...(req.requestId ? { 'X-Request-Id': req.requestId } : {}),
    ...(IS_PRODUCTION ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
    ...(origin && isOriginAllowed(req)
      ? {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization',
          'Access-Control-Expose-Headers': 'X-Request-Id',
          Vary: 'Origin'
        }
      : {})
  };
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...baseHeaders(req),
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

function escaparCsv(val) {
  let s = val === null || val === undefined ? '' : String(val);
  // Evita inyección de fórmulas al abrir el CSV en Excel/LibreOffice
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

// --- Limitador de intentos de login (por IP, en memoria) ---
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;
const loginAttempts = new Map();

function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local').split(',')[0].trim();
}

function loginBlocked(ip) {
  const now = Date.now();
  for (const [key, entry] of loginAttempts) {
    if (entry.resetAt <= now) loginAttempts.delete(key);
  }
  const entry = loginAttempts.get(ip);
  return entry && entry.count >= LOGIN_MAX_ATTEMPTS ? Math.ceil((entry.resetAt - now) / 1000) : 0;
}

function registerFailedLogin(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + LOGIN_WINDOW_MS };
  entry.count += 1;
  loginAttempts.set(ip, entry);
}

// Hash ficticio para igualar el tiempo de respuesta cuando el usuario no existe
const DUMMY_PASSWORD_HASH =
  'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function routeLabel(pathname) {
  if (!pathname.startsWith('/api/')) return 'static';
  return pathname.replace(/\/\d+(?=\/|$)/g, '/:id');
}

function withTimeout(promise, ms, mensaje) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(mensaje)), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const requireSession = (req, res, mensaje) => {
  const usuario = getSessionUser(req);
  if (!usuario) {
    sendJson(req, res, 401, errorPayload('NO_AUTORIZADO', mensaje));
    return null;
  }
  return usuario;
};

async function routeRequest(req, res, pathname, searchParams) {
  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(req) ? 204 : 403, baseHeaders(req));
    res.end();
    return;
  }

  // Protección CSRF/CORS: las mutaciones solo se aceptan desde orígenes permitidos
  if (!['GET', 'HEAD'].includes(req.method) && !isOriginAllowed(req)) {
    return sendJson(req, res, 403, errorPayload('ORIGEN_NO_PERMITIDO', 'Origen no autorizado para esta operación.'));
  }

  // Healthcheck: comprueba también la conexión con la base de datos
  if (req.method === 'GET' && pathname === '/api/health') {
    let dbStatus = 'UP';
    let storage = 'desconocido';
    try {
      const store = await getStore();
      storage = store.kind;
      await withTimeout(store.ping(), 3000, 'Timeout de base de datos');
    } catch (err) {
      dbStatus = 'DOWN';
      log('error', 'health.db_down', { error: err.message });
    }
    const up = dbStatus === 'UP';
    return sendJson(req, res, up ? 200 : 503, {
      ok: up,
      data: {
        status: up ? 'UP' : 'DEGRADED',
        service: 'AromaPOS API & PWA',
        version: APP_VERSION,
        database: { status: dbStatus, storage },
        uptimeSeg: Math.round(process.uptime())
      },
      timestamp: new Date().toISOString()
    });
  }

  // Auth: POST /api/auth/login
  if (req.method === 'POST' && pathname === '/api/auth/login') {
    const ip = clientIp(req);
    const retryAfter = loginBlocked(ip);
    if (retryAfter) {
      return sendJson(
        req,
        res,
        429,
        errorPayload('DEMASIADOS_INTENTOS', 'Demasiados intentos fallidos. Espera unos minutos e inténtalo de nuevo.'),
        { 'Retry-After': String(retryAfter) }
      );
    }

    const body = await readJsonBody(req);
    const detalles = [];
    if (!body?.username) detalles.push({ campo: 'username', mensaje: 'El usuario es obligatorio.', codigo: 'too_small' });
    if (!body?.password) detalles.push({ campo: 'password', mensaje: 'La contraseña es obligatoria.', codigo: 'too_small' });
    if (detalles.length > 0) {
      return sendJson(req, res, 400, errorPayload('VALIDACION_FALLIDA', 'Campos de acceso incompletos.', detalles));
    }

    const store = await getStore();
    const username = String(body.username).trim().toLowerCase();
    const match = await store.findUserByUsername(username);
    const passwordOk = verifyPassword(body.password, match?.passwordHash || DUMMY_PASSWORD_HASH);
    if (!match || !passwordOk) {
      registerFailedLogin(ip);
      log('warn', 'auth.login_failed', { username, ip, requestId: req.requestId });
      return sendJson(req, res, 401, errorPayload('NO_AUTORIZADO', 'Usuario o contraseña incorrectos.'));
    }

    loginAttempts.delete(ip);
    const usuario = match.perfil;
    const sid = createSessionToken(usuario);
    log('info', 'auth.login_ok', { username, requestId: req.requestId });

    return sendJson(
      req,
      res,
      200,
      { ok: true, data: usuario, meta: { mensaje: 'Turno iniciado en AromaPOS.' } },
      { 'Set-Cookie': buildSessionCookieHeader(req, sid, { maxAge: SESSION_TTL_SECONDS }) }
    );
  }

  // Auth: GET /api/auth/me
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const usuario = getSessionUser(req);
    return sendJson(req, res, 200, { ok: true, data: usuario || null, meta: { activo: Boolean(usuario) } });
  }

  // Auth: POST /api/auth/logout
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    const cookies = parseCookies(req);
    if (cookies['connect.sid']) {
      revokeSession(cookies['connect.sid']);
    }
    return sendJson(
      req,
      res,
      200,
      { ok: true, data: { autenticado: false }, meta: { mensaje: 'Turno cerrado correctamente.' } },
      { 'Set-Cookie': buildSessionCookieHeader(req, '', { maxAge: 0 }) }
    );
  }

  // Métricas operativas: GET /api/metrics (Protegido)
  if (req.method === 'GET' && pathname === '/api/metrics') {
    if (!requireSession(req, res, 'Inicia sesión para consultar las métricas del servicio.')) return;
    const store = await getStore();
    return sendJson(req, res, 200, { ok: true, data: { ...metrics.snapshot(), storage: store.kind, version: APP_VERSION } });
  }

  // Menú: GET /api/menu/exportar/csv (Protegido)
  if (req.method === 'GET' && pathname === '/api/menu/exportar/csv') {
    if (!requireSession(req, res, 'Inicia sesión para exportar la carta.')) return;
    const store = await getStore();
    const menu = await store.listMenu();
    const header = 'ID,Codigo,Nombre,Descripcion,Categoria,Precio,Porciones,TiempoMin,CreadoEn,ActualizadoEn';
    const rows = menu.map((p) =>
      [
        p.id,
        p.codigo,
        p.nombre,
        p.descripcion ?? '',
        p.categoria,
        p.precio,
        p.porciones,
        p.tiempoPreparacion,
        p.creado_en,
        p.actualizado_en
      ]
        .map(escaparCsv)
        .join(',')
    );
    const csv = [header, ...rows].join('\r\n') + '\r\n';
    const filename = `carta_cafeteria_${new Date().toISOString().slice(0, 10)}.csv`;
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      ...baseHeaders(req)
    });
    res.end(csv);
    return;
  }

  // Menú: GET /api/menu
  if (req.method === 'GET' && pathname === '/api/menu') {
    const store = await getStore();
    const filtrados = await store.listMenu({
      busqueda: (searchParams.get('busqueda') || '').trim().toLowerCase().slice(0, 120),
      categoria: (searchParams.get('categoria') || '').trim().slice(0, 80)
    });
    return sendJson(req, res, 200, {
      ok: true,
      data: filtrados.map(enriquecerItemMenu),
      meta: { metricas: calcularMetricasMenu(filtrados) }
    });
  }

  const matchMenuId = pathname.match(/^\/api\/menu\/(\d{1,9})$/);

  // Menú: GET /api/menu/:id
  if (req.method === 'GET' && matchMenuId) {
    const id = Number(matchMenuId[1]);
    const store = await getStore();
    const item = await store.getMenu(id);
    if (!item) {
      return sendJson(req, res, 404, errorPayload('NOT_FOUND', `Ítem de carta #${id} no encontrado.`));
    }
    return sendJson(req, res, 200, { ok: true, data: enriquecerItemMenu(item) });
  }

  // Menú: POST /api/menu (Protegido)
  if (req.method === 'POST' && pathname === '/api/menu') {
    if (!requireSession(req, res, 'Inicia sesión como barista para modificar la carta.')) return;
    const body = await readJsonBody(req);
    const val = validarMenuPayload(body);
    if (!val.valid) {
      return sendJson(req, res, 400, errorPayload('VALIDACION_FALLIDA', 'Revisa los campos del ítem de menú.', val.detalles));
    }

    const store = await getStore();
    const result = await store.createMenu(val.data);
    if (result.conflict) {
      return sendJson(
        req,
        res,
        409,
        errorPayload('CODIGO_DUPLICADO', `Ya existe un ítem en la carta con el código '${val.data.codigo}'.`, [
          { campo: 'codigo', valor: val.data.codigo }
        ])
      );
    }
    return sendJson(req, res, 201, { ok: true, data: enriquecerItemMenu(result.item) });
  }

  // Menú: PUT /api/menu/:id (Protegido)
  if (req.method === 'PUT' && matchMenuId) {
    if (!requireSession(req, res, 'Inicia sesión como barista para actualizar la carta.')) return;
    const id = Number(matchMenuId[1]);
    const body = await readJsonBody(req);
    const val = validarMenuPayload(body);
    if (!val.valid) {
      return sendJson(req, res, 400, errorPayload('VALIDACION_FALLIDA', 'Revisa los campos enviados.', val.detalles));
    }

    const store = await getStore();
    const result = await store.updateMenu(id, val.data);
    if (result.notFound) {
      return sendJson(req, res, 404, errorPayload('NOT_FOUND', `Ítem de carta #${id} no existe.`));
    }
    if (result.conflict) {
      return sendJson(
        req,
        res,
        409,
        errorPayload('CODIGO_DUPLICADO', `El código '${val.data.codigo}' pertenece a otro ítem (#${result.conflict}).`, [
          { campo: 'codigo', valor: val.data.codigo }
        ])
      );
    }
    return sendJson(req, res, 200, { ok: true, data: enriquecerItemMenu(result.item) });
  }

  // Menú: DELETE /api/menu/:id (Protegido)
  if (req.method === 'DELETE' && matchMenuId) {
    if (!requireSession(req, res, 'Inicia sesión como barista para retirar ítems de la carta.')) return;
    const id = Number(matchMenuId[1]);
    const store = await getStore();
    const eliminado = await store.deleteMenu(id);
    if (!eliminado) {
      return sendJson(req, res, 404, errorPayload('NOT_FOUND', `Ítem de carta #${id} no existe.`));
    }
    return sendJson(req, res, 200, {
      ok: true,
      data: eliminado,
      meta: { mensaje: 'Ítem retirado de la carta correctamente.' }
    });
  }

  // Pedidos: GET /api/pedidos (Protegido: contiene nombres de clientes)
  if (req.method === 'GET' && pathname === '/api/pedidos') {
    if (!requireSession(req, res, 'Inicia sesión para consultar las comandas.')) return;
    const store = await getStore();
    const ordenados = await store.listPedidos();
    return sendJson(req, res, 200, {
      ok: true,
      data: ordenados,
      meta: { resumen: calcularResumenPedidos(ordenados) }
    });
  }

  // Pedidos: POST /api/pedidos (Protegido)
  if (req.method === 'POST' && pathname === '/api/pedidos') {
    const usuario = requireSession(req, res, 'Inicia sesión como barista para confirmar pedidos en cocina.');
    if (!usuario) return;

    const body = await readJsonBody(req);
    const val = validarPedidoPayload(body);
    if (!val.valid) {
      return sendJson(req, res, 400, errorPayload('VALIDACION_FALLIDA', 'Datos del pedido inválidos.', val.detalles));
    }

    const store = await getStore();
    const result = await store.createPedido(val.data, usuario);
    if (result.error) {
      return sendJson(req, res, result.error.status, errorPayload(result.error.codigo, result.error.mensaje));
    }
    log('info', 'pedido.creado', { ticket: result.pedido.ticket, total: result.pedido.total, requestId: req.requestId });
    return sendJson(req, res, 201, {
      ok: true,
      data: result.pedido,
      meta: { mensaje: `Pedido ${result.pedido.ticket} enviado a barra/cocina.` }
    });
  }

  // Pedidos: PATCH /api/pedidos/:id/estado (Protegido)
  const matchPedidoEstado = pathname.match(/^\/api\/pedidos\/(\d{1,9})\/estado$/);
  if (req.method === 'PATCH' && matchPedidoEstado) {
    if (!requireSession(req, res, 'Inicia sesión para actualizar el estado del pedido.')) return;
    const id = Number(matchPedidoEstado[1]);
    const body = await readJsonBody(req);
    const nuevoEstado = String(body?.estado || '');
    if (!['EN_PREPARACION', 'LISTO', 'ENTREGADO'].includes(nuevoEstado)) {
      return sendJson(
        req,
        res,
        400,
        errorPayload('VALIDACION_FALLIDA', 'Estado inválido. Usa EN_PREPARACION, LISTO o ENTREGADO.')
      );
    }

    const store = await getStore();
    const pedido = await store.updatePedidoEstado(id, nuevoEstado);
    if (!pedido) {
      return sendJson(req, res, 404, errorPayload('NOT_FOUND', `Pedido #${id} no encontrado.`));
    }
    return sendJson(req, res, 200, { ok: true, data: pedido });
  }

  // Producción / despliegue unificado: archivos estáticos de dist/ y fallback SPA
  if (tryServeStaticSpa(req, res, pathname)) {
    return;
  }

  return sendJson(
    req,
    res,
    404,
    errorPayload('RUTA_NO_ENCONTRADA', `El endpoint '${req.method} ${pathname}' no existe en AromaPOS API.`)
  );
}

export async function handleCafeRequest(req, res) {
  const start = process.hrtime.bigint();
  req.requestId = String(req.headers['x-request-id'] || '').slice(0, 64) || crypto.randomUUID();

  let pathname = '/';
  let searchParams = new URLSearchParams();
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    pathname = url.pathname;
    searchParams = url.searchParams;
  } catch {
    // URL inválida: se responde 404 más abajo
  }

  let finished = false;
  const onFinish = () => {
    if (finished) return;
    finished = true;
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const status = res.statusCode;
    const route = routeLabel(pathname);
    metrics.record({ route, method: req.method, status, ms });
    if (route !== 'static' && route !== '/api/health') {
      log(status >= 500 ? 'error' : 'info', 'http.request', {
        method: req.method,
        route,
        status,
        ms: Number(ms.toFixed(1)),
        requestId: req.requestId
      });
    }
  };
  if (typeof res.on === 'function') res.on('finish', onFinish);

  try {
    await routeRequest(req, res, pathname, searchParams);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(req, res, 413, errorPayload('PAYLOAD_DEMASIADO_GRANDE', err.message), { Connection: 'close' });
    } else if (err instanceof SyntaxError) {
      sendJson(req, res, 400, errorPayload('JSON_INVALIDO', err.message));
    } else if (err instanceof URIError) {
      sendJson(req, res, 400, errorPayload('URL_INVALIDA', 'La URL solicitada no es válida.'));
    } else {
      log('error', 'http.unhandled_error', {
        method: req.method,
        route: routeLabel(pathname),
        error: err?.message,
        stack: IS_PRODUCTION ? undefined : err?.stack,
        requestId: req.requestId
      });
      sendJson(req, res, 500, errorPayload('INTERNAL_SERVER_ERROR', 'Error interno en AromaPOS API.'));
    }
  } finally {
    if (typeof res.on !== 'function') onFinish();
  }
}

export function createCafeServer() {
  const server = http.createServer(handleCafeRequest);
  // Mayor que el timeout de inactividad del balanceador de Render para evitar 502 intermitentes
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const server = createCafeServer();
  server.listen(PORT, HOST, async () => {
    log('info', 'server.started', { port: PORT, host: HOST, env: process.env.NODE_ENV || 'development', version: APP_VERSION });
    try {
      const store = await getStore();
      await store.ping();
      log('info', 'db.connected', { storage: store.kind });
      if (!IS_PRODUCTION && store.kind === 'json') {
        log('info', 'dev.hint', { mensaje: 'Modo desarrollo con almacenamiento JSON local y usuarios de demostración.' });
      }
    } catch (err) {
      log('error', 'db.unavailable', { error: err.message });
    }
  });

  const shutdown = (signal) => {
    log('info', 'server.shutdown', { signal });
    server.close(async () => {
      try {
        const store = await getStore();
        await store.close();
      } catch {
        // sin almacenamiento que cerrar
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
