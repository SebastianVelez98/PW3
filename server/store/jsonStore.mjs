/**
 * Almacenamiento local en archivo JSON. Solo para desarrollo y pruebas automatizadas:
 * en producción se usa PostgreSQL (Neon) mediante DATABASE_URL.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { construirPedido, seedMenu } from '../domain.mjs';
import { hashPassword } from '../security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'cafeteria.json');

function createInitialDb() {
  return { nextMenuId: 7, nextPedidoNum: 1001, menu: seedMenu(), pedidos: [] };
}

function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    const initial = createInitialDb();
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function saveDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
}

/** Usuarios de demostración para desarrollo local (en producción viven en la tabla `usuarios`). */
function createDemoUsers() {
  return new Map([
    [
      'barista',
      {
        perfil: { id: 1, username: 'barista', nombre: 'Camila Mendoza', rol: 'barista-encargada' },
        passwordHash: hashPassword('cafe123')
      }
    ],
    [
      'admin',
      {
        perfil: { id: 2, username: 'admin', nombre: 'Administrador AromaPOS', rol: 'administrador' },
        passwordHash: hashPassword('admin123')
      }
    ]
  ]);
}

export function createJsonStore() {
  let demoUsers = null;

  return {
    kind: 'json',

    async ping() {
      loadDb();
      return true;
    },

    async findUserByUsername(username) {
      demoUsers ??= createDemoUsers();
      return demoUsers.get(username) || null;
    },

    async listMenu({ busqueda = '', categoria = '' } = {}) {
      return loadDb()
        .menu.filter((p) => {
          const matchBusqueda =
            !busqueda ||
            p.nombre.toLowerCase().includes(busqueda) ||
            p.codigo.toLowerCase().includes(busqueda) ||
            (p.descripcion || '').toLowerCase().includes(busqueda);
          return matchBusqueda && (!categoria || p.categoria === categoria);
        })
        .sort((a, b) => b.id - a.id);
    },

    async getMenu(id) {
      return loadDb().menu.find((p) => p.id === id) || null;
    },

    async createMenu(data) {
      const db = loadDb();
      if (db.menu.some((p) => p.codigo.toUpperCase() === data.codigo.toUpperCase())) {
        return { conflict: true };
      }
      const ahora = new Date().toISOString();
      const nuevo = { id: db.nextMenuId++, ...data, creado_en: ahora, actualizado_en: ahora };
      db.menu.push(nuevo);
      saveDb(db);
      return { item: nuevo };
    },

    async updateMenu(id, data) {
      const db = loadDb();
      const idx = db.menu.findIndex((p) => p.id === id);
      if (idx === -1) return { notFound: true };
      const colision = db.menu.find((p) => p.id !== id && p.codigo.toUpperCase() === data.codigo.toUpperCase());
      if (colision) return { conflict: colision.id };
      db.menu[idx] = { ...db.menu[idx], ...data, actualizado_en: new Date().toISOString() };
      saveDb(db);
      return { item: db.menu[idx] };
    },

    async deleteMenu(id) {
      const db = loadDb();
      const idx = db.menu.findIndex((p) => p.id === id);
      if (idx === -1) return null;
      const [eliminado] = db.menu.splice(idx, 1);
      saveDb(db);
      return eliminado;
    },

    async listPedidos() {
      return [...loadDb().pedidos].sort((a, b) => b.id - a.id);
    },

    async createPedido(data, usuario) {
      const db = loadDb();
      const menuPorId = new Map(db.menu.map((m) => [m.id, m]));
      const calculo = construirPedido(menuPorId, data.items);
      if (calculo.error) return { error: calculo.error };

      const ahora = new Date().toISOString();
      for (const reqItem of data.items) {
        const menuItem = menuPorId.get(reqItem.menuId);
        menuItem.porciones -= reqItem.cantidad;
        menuItem.actualizado_en = ahora;
      }

      const ticketNum = db.nextPedidoNum++;
      const pedido = {
        id: ticketNum,
        ticket: `PED-${ticketNum}`,
        fecha: ahora,
        clienteNombre: data.clienteNombre,
        tipoServicio: data.tipoServicio,
        numeroMesa: data.numeroMesa,
        metodoPago: data.metodoPago,
        notas: data.notas,
        atendidoPor: usuario.nombre,
        estado: 'EN_PREPARACION',
        tiempoEstimadoMin: calculo.tiempoEstimadoMin,
        items: calculo.lineas,
        subtotal: calculo.subtotal,
        impuesto: calculo.impuesto,
        total: calculo.total
      };
      db.pedidos.push(pedido);
      saveDb(db);
      return { pedido };
    },

    async updatePedidoEstado(id, estado) {
      const db = loadDb();
      const pedido = db.pedidos.find((p) => p.id === id);
      if (!pedido) return null;
      pedido.estado = estado;
      pedido.actualizado_en = new Date().toISOString();
      saveDb(db);
      return pedido;
    },

    async close() {}
  };
}
