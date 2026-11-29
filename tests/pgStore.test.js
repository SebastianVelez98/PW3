/**
 * Pruebas de integración contra PostgreSQL real. Se ejecutan solo si existe TEST_DATABASE_ADMIN_URL
 * (en CI la provee un contenedor postgres:17; en local: docker run -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:17).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_ROLE, buildAppUrl, setupDatabase } from '../db/setup.mjs';
import { createPgStore } from '../server/store/pgStore.mjs';
import { seedMenu } from '../server/domain.mjs';

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL;
const APP_PASSWORD = 'test-app-password-0123456789abcdef';

describe.skipIf(!ADMIN_URL)('PostgreSQL store (integración)', () => {
  let admin;
  let store;
  let appClient;

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query('DROP TABLE IF EXISTS pedido_items, pedidos, menu_items, usuarios CASCADE');

    await setupDatabase({
      adminUrl: ADMIN_URL,
      appPassword: APP_PASSWORD,
      backupPassword: 'test-backup-password-0123456789ab',
      seedUsers: [{ username: 'barista', nombre: 'Camila Mendoza', rol: 'barista-encargada', password: 'clave-de-prueba' }],
      logger: () => {}
    });
    // Idempotencia: una segunda ejecución no debe fallar ni duplicar la carta
    await setupDatabase({ adminUrl: ADMIN_URL, appPassword: APP_PASSWORD, logger: () => {} });

    const appUrl = buildAppUrl(ADMIN_URL, APP_ROLE, APP_PASSWORD);
    store = createPgStore(appUrl);
    appClient = new pg.Client({ connectionString: appUrl });
    await appClient.connect();
  });

  afterAll(async () => {
    await store?.close();
    await appClient?.end();
    await admin?.end();
  });

  it('carga la carta inicial una sola vez y autentica usuarios con hash', async () => {
    const menu = await store.listMenu();
    expect(menu.length).toBe(seedMenu().length);
    expect(typeof menu[0].precio).toBe('number');

    const filtrado = await store.listMenu({ busqueda: 'vainilla' });
    expect(filtrado.map((m) => m.codigo)).toEqual(['CAF-LAT-01']);

    const user = await store.findUserByUsername('barista');
    expect(user.perfil.nombre).toBe('Camila Mendoza');
    expect(user.passwordHash).toMatch(/^scrypt\$/);
    expect(await store.findUserByUsername('nadie')).toBeNull();
  });

  it('CRUD de carta con detección de código duplicado', async () => {
    const data = { codigo: 'PG-TEST-01', nombre: 'Prueba', descripcion: '', categoria: 'Café', precio: 3.5, porciones: 4, tiempoPreparacion: 2 };
    const { item } = await store.createMenu(data);
    expect(item.id).toBeGreaterThan(0);
    expect(await store.createMenu(data)).toEqual({ conflict: true });

    const upd = await store.updateMenu(item.id, { ...data, nombre: 'Prueba 2', porciones: 6 });
    expect(upd.item.nombre).toBe('Prueba 2');
    expect((await store.updateMenu(999999, data)).notFound).toBe(true);

    const otro = await store.createMenu({ ...data, codigo: 'PG-TEST-02' });
    expect((await store.updateMenu(otro.item.id, data)).conflict).toBe(item.id);

    expect((await store.deleteMenu(otro.item.id)).codigo).toBe('PG-TEST-02');
    expect(await store.deleteMenu(otro.item.id)).toBeNull();
  });

  it('pedidos concurrentes no venden más porciones de las disponibles', async () => {
    const { item } = await store.createMenu({
      codigo: 'PG-STOCK-01', nombre: 'Stock', descripcion: '', categoria: 'Café', precio: 2, porciones: 3, tiempoPreparacion: 1
    });
    const usuario = { nombre: 'Camila Mendoza' };
    const pedido = (cantidad) =>
      store.createPedido(
        { clienteNombre: 'Cliente', tipoServicio: 'Para llevar', numeroMesa: '', metodoPago: 'Efectivo', notas: '', items: [{ menuId: item.id, cantidad }] },
        usuario
      );

    const resultados = await Promise.all([pedido(2), pedido(2), pedido(2)]);
    const ok = resultados.filter((r) => r.pedido);
    expect(ok).toHaveLength(1);
    expect(resultados.filter((r) => r.error?.codigo === 'PORCIONES_INSUFICIENTES')).toHaveLength(2);
    expect((await store.getMenu(item.id)).porciones).toBe(1);

    const creado = ok[0].pedido;
    expect(creado.ticket).toMatch(/^PED-\d+$/);
    expect(creado.items[0]).toMatchObject({ menuId: item.id, cantidad: 2, precioUnitario: 2, subtotalLinea: 4 });
    expect(creado.total).toBe(4.6);

    const actualizado = await store.updatePedidoEstado(creado.id, 'LISTO');
    expect(actualizado.estado).toBe('LISTO');
    expect((await store.listPedidos())[0].id).toBe(creado.id);
  });

  it('el rol de aplicación tiene privilegios mínimos', async () => {
    const denied = async (sql) => {
      await expect(appClient.query(sql)).rejects.toMatchObject({ code: '42501' });
    };
    await denied('DROP TABLE menu_items');
    await denied('CREATE TABLE intruso (id int)');
    await denied('DELETE FROM pedidos');
    await denied("UPDATE pedidos SET total = 0");
    await denied("UPDATE usuarios SET rol = 'administrador'");
    await denied("INSERT INTO usuarios (username, nombre, rol, password_hash) VALUES ('x', 'x', 'x', 'x')");

    const { rows } = await appClient.query('SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user');
    expect(rows[0]).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false });
  });
});
