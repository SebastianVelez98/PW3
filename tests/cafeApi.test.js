import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleCafeRequest } from '../server/cafe-api.mjs';

const DATA_FILE = path.resolve(process.cwd(), 'server', 'data', 'cafeteria.json');

async function callApi(method, urlPath, { body, headers = {} } = {}) {
  const payload = body !== undefined ? JSON.stringify(body) : '';
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = urlPath;
  req.headers = {
    host: 'localhost:3000',
    ...(payload ? { 'content-type': 'application/json' } : {}),
    ...headers
  };

  let statusCode = 200;
  let resHeaders = {};
  let rawBody = '';

  await new Promise((resolve, reject) => {
    const res = {
      writeHead(status, hdrs = {}) {
        statusCode = status;
        resHeaders = Object.fromEntries(
          Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v])
        );
      },
      end(chunk = '') {
        rawBody += String(chunk);
        resolve();
      }
    };
    handleCafeRequest(req, res).catch(reject);
  });

  const isJson = (resHeaders['content-type'] || '').includes('application/json');
  return {
    status: statusCode,
    headers: resHeaders,
    body: isJson && rawBody ? JSON.parse(rawBody) : rawBody
  };
}

describe('AromaPOS API - verificación integral de endpoints de cafetería', () => {
  let cookieHeader = '';
  let createdMenuId = null;
  let createdOrderId = null;

  let originalDbContent = null;

  beforeAll(() => {
    if (fs.existsSync(DATA_FILE)) {
      originalDbContent = fs.readFileSync(DATA_FILE, 'utf8');
      fs.unlinkSync(DATA_FILE);
    }
  });

  afterAll(() => {
    if (originalDbContent !== null) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, originalDbContent, 'utf8');
    } else if (fs.existsSync(DATA_FILE)) {
      fs.unlinkSync(DATA_FILE);
    }
  });

  it('consulta /api/auth/me sin sesión sin emitir 401 y rechaza mutaciones sin sesión (401)', async () => {
    const meAnonRes = await callApi('GET', '/api/auth/me');
    expect(meAnonRes.status).toBe(200);
    expect(meAnonRes.body.data).toBeNull();
    expect(meAnonRes.body.meta.activo).toBe(false);

    const res = await callApi('POST', '/api/menu', {
      body: { codigo: 'NO-AUTH', nombre: 'Espresso', categoria: 'Café', precio: 2.5, porciones: 5 }
    });
    expect(res.status).toBe(401);
    expect(res.body.error.codigo).toBe('NO_AUTORIZADO');
  });

  it('autentica barista, ejecuta CRUD de carta y procesa pedidos descontando porciones', async () => {
    const loginRes = await callApi('POST', '/api/auth/login', {
      body: { username: 'barista', password: 'cafe123' }
    });
    expect(loginRes.status).toBe(200);
    cookieHeader = loginRes.headers['set-cookie'].split(';')[0];

    const meRes = await callApi('GET', '/api/auth/me', { headers: { cookie: cookieHeader } });
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.username).toBe('barista');

    // Validación 400
    const badRes = await callApi('POST', '/api/menu', {
      headers: { cookie: cookieHeader },
      body: { codigo: '', nombre: '', precio: -1, porciones: 1.5, tiempoPreparacion: 0 }
    });
    expect(badRes.status).toBe(400);

    // Crear plato/bebida 201
    const codigo = `CAFE-${Date.now()}`;
    const createRes = await callApi('POST', '/api/menu', {
      headers: { cookie: cookieHeader },
      body: {
        codigo,
        nombre: 'Flat White Doble',
        descripcion: 'Doble ristretto y microespuma sedosa',
        categoria: 'Café de Especialidad',
        precio: 4.0,
        porciones: 5,
        tiempoPreparacion: 3
      }
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.calculos.impuesto).toBe(0.6);
    expect(createRes.body.data.calculos.estadoStock).toBe('BAJO');
    createdMenuId = createRes.body.data.id;

    // Código duplicado 409
    const dupRes = await callApi('POST', '/api/menu', {
      headers: { cookie: cookieHeader },
      body: { codigo, nombre: 'Duplicado', categoria: 'Café', precio: 4, porciones: 3, tiempoPreparacion: 2 }
    });
    expect(dupRes.status).toBe(409);

    // Confirmar pedido descontando 2 porciones -> quedan 3
    const orderRes = await callApi('POST', '/api/pedidos', {
      headers: { cookie: cookieHeader },
      body: {
        clienteNombre: 'Lucía Torres',
        tipoServicio: 'En mesa',
        numeroMesa: 'Mesa 2',
        metodoPago: 'Tarjeta',
        notas: 'Sin azúcar',
        items: [{ menuId: createdMenuId, cantidad: 2 }]
      }
    });
    expect(orderRes.status).toBe(201);
    expect(orderRes.body.data.ticket).toMatch(/^PED-/);
    expect(orderRes.body.data.total).toBe(9.2);
    createdOrderId = orderRes.body.data.id;

    // Verificar descuento de porciones
    const detailAfterOrder = await callApi('GET', `/api/menu/${createdMenuId}`);
    expect(detailAfterOrder.status).toBe(200);
    expect(detailAfterOrder.body.data.porciones).toBe(3);

    // Avanzar estado del ticket en cocina
    const patchRes = await callApi('PATCH', `/api/pedidos/${createdOrderId}/estado`, {
      headers: { cookie: cookieHeader },
      body: { estado: 'LISTO' }
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.data.estado).toBe('LISTO');

    // Exportar CSV (requiere sesión)
    expect((await callApi('GET', '/api/menu/exportar/csv')).status).toBe(401);
    const csvRes = await callApi('GET', '/api/menu/exportar/csv', { headers: { cookie: cookieHeader } });
    expect(csvRes.status).toBe(200);
    expect(csvRes.body).toContain('ID,Codigo,Nombre,Descripcion,Categoria,Precio,Porciones,TiempoMin');

    // Líneas duplicadas del mismo ítem se suman: 2 + 2 > 3 disponibles -> 409 sin descontar
    const dupLinesRes = await callApi('POST', '/api/pedidos', {
      headers: { cookie: cookieHeader },
      body: {
        clienteNombre: 'Pedido Duplicado',
        tipoServicio: 'Para llevar',
        items: [
          { menuId: createdMenuId, cantidad: 2 },
          { menuId: createdMenuId, cantidad: 2 }
        ]
      }
    });
    expect(dupLinesRes.status).toBe(409);
    expect(dupLinesRes.body.error.codigo).toBe('PORCIONES_INSUFICIENTES');
    const detailAfterDup = await callApi('GET', `/api/menu/${createdMenuId}`);
    expect(detailAfterDup.body.data.porciones).toBe(3);

    // Eliminar ítem 200 y verificar 404
    const delRes = await callApi('DELETE', `/api/menu/${createdMenuId}`, {
      headers: { cookie: cookieHeader }
    });
    expect(delRes.status).toBe(200);

    const notFoundRes = await callApi('GET', `/api/menu/${createdMenuId}`);
    expect(notFoundRes.status).toBe(404);
  });

  it('rechaza cookies de sesión manipuladas o expiradas y no revela credenciales', async () => {
    const [payloadB64, sig] = decodeURIComponent(cookieHeader.split('=')[1]).split('.');
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));

    const forged = Buffer.from(JSON.stringify({ ...payload, exp: 1 })).toString('base64url');
    const forgedRes = await callApi('GET', '/api/auth/me', {
      headers: { cookie: `connect.sid=${forged}.${sig}` }
    });
    expect(forgedRes.body.data).toBeNull();

    const badLogin = await callApi('POST', '/api/auth/login', {
      body: { username: 'barista', password: 'incorrecta' }
    });
    expect(badLogin.status).toBe(401);
    expect(badLogin.body.error.mensaje).not.toContain('cafe123');
  });

  it('protege el tablero de pedidos y aplica la lista blanca de CORS', async () => {
    expect((await callApi('GET', '/api/pedidos')).status).toBe(401);
    const pedidosRes = await callApi('GET', '/api/pedidos', { headers: { cookie: cookieHeader } });
    expect(pedidosRes.status).toBe(200);
    expect(pedidosRes.body.meta.resumen.totalPedidos).toBeGreaterThan(0);

    // Origen ajeno: sin cabeceras CORS y mutaciones rechazadas (protección CSRF)
    const evil = { origin: 'https://sitio-malicioso.example' };
    const evilGet = await callApi('GET', '/api/menu', { headers: evil });
    expect(evilGet.headers['access-control-allow-origin']).toBeUndefined();
    const evilPost = await callApi('POST', '/api/auth/logout', { headers: { ...evil, cookie: cookieHeader } });
    expect(evilPost.status).toBe(403);
    expect(evilPost.body.error.codigo).toBe('ORIGEN_NO_PERMITIDO');

    // Mismo origen y localhost en desarrollo: permitidos
    const sameOrigin = await callApi('GET', '/api/menu', { headers: { origin: 'http://localhost:3000' } });
    expect(sameOrigin.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    const devOrigin = await callApi('GET', '/api/menu', { headers: { origin: 'http://localhost:5173' } });
    expect(devOrigin.headers['access-control-allow-origin']).toBe('http://localhost:5173');

    // Métricas operativas (protegidas)
    expect((await callApi('GET', '/api/metrics')).status).toBe(401);
    const metricsRes = await callApi('GET', '/api/metrics', { headers: { cookie: cookieHeader } });
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.body.data.totalPeticiones).toBeGreaterThan(0);
    expect(metricsRes.body.data.latenciaApiMs).toHaveProperty('p95');
  });

  it('rechaza cuerpos JSON demasiado grandes con 413', async () => {
    const res = await callApi('POST', '/api/auth/login', {
      body: { username: 'x'.repeat(200 * 1024), password: 'y' }
    });
    expect(res.status).toBe(413);
    expect(res.body.error.codigo).toBe('PAYLOAD_DEMASIADO_GRANDE');
  });

  it('responde healthcheck /api/health y sirve la SPA compilada desde dist/ con fallback history', async () => {
    const healthRes = await callApi('GET', '/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.ok).toBe(true);
    expect(healthRes.body.data.status).toBe('UP');
    expect(healthRes.body.data.database).toEqual({ status: 'UP', storage: 'json' });

    const rootRes = await callApi('GET', '/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers['content-type']).toContain('text/html');
    expect(rootRes.body).toContain('<div id="app"></div>');

    const spaRouteRes = await callApi('GET', '/pedidos');
    expect(spaRouteRes.status).toBe(200);
    expect(spaRouteRes.headers['content-type']).toContain('text/html');
  });
});
