/**
 * Almacenamiento en PostgreSQL (Neon). Se conecta con el rol de mínimo privilegio `aromapos_app`
 * mediante DATABASE_URL (nunca con el rol propietario). Consultas siempre parametrizadas.
 */
import pg from 'pg';
import { construirPedido } from '../domain.mjs';
import { log } from '../observability.mjs';

// NUMERIC llega como string: se convierte explícitamente en los mapeadores
const iso = (v) => (v instanceof Date ? v.toISOString() : v);

function mapMenu(row) {
  return {
    id: row.id,
    codigo: row.codigo,
    nombre: row.nombre,
    descripcion: row.descripcion,
    categoria: row.categoria,
    precio: Number(row.precio),
    porciones: row.porciones,
    tiempoPreparacion: row.tiempo_preparacion,
    creado_en: iso(row.creado_en),
    actualizado_en: iso(row.actualizado_en)
  };
}

function mapPedido(row) {
  return {
    id: row.id,
    ticket: `PED-${row.id}`,
    fecha: iso(row.fecha),
    clienteNombre: row.cliente_nombre,
    tipoServicio: row.tipo_servicio,
    numeroMesa: row.numero_mesa,
    metodoPago: row.metodo_pago,
    notas: row.notas,
    atendidoPor: row.atendido_por,
    estado: row.estado,
    tiempoEstimadoMin: row.tiempo_estimado_min,
    items: (row.items || []).map((i) => ({
      menuId: i.menuId,
      codigo: i.codigo,
      nombre: i.nombre,
      cantidad: i.cantidad,
      precioUnitario: Number(i.precioUnitario),
      subtotalLinea: Number(i.subtotalLinea)
    })),
    subtotal: Number(row.subtotal),
    impuesto: Number(row.impuesto),
    total: Number(row.total),
    ...(row.actualizado_en ? { actualizado_en: iso(row.actualizado_en) } : {})
  };
}

const PEDIDOS_SELECT = `
  SELECT p.*,
         COALESCE(
           json_agg(
             json_build_object(
               'menuId', pi.menu_id, 'codigo', pi.codigo, 'nombre', pi.nombre, 'cantidad', pi.cantidad,
               'precioUnitario', pi.precio_unitario, 'subtotalLinea', pi.subtotal_linea
             ) ORDER BY pi.linea
           ) FILTER (WHERE pi.pedido_id IS NOT NULL),
           '[]'
         ) AS items
    FROM pedidos p
    LEFT JOIN pedido_items pi ON pi.pedido_id = p.id`;

const MAX_PEDIDOS_LISTADO = 500;

export function createPgStore(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000, // Neon puede tardar unos segundos en despertar el cómputo suspendido
    statement_timeout: 10_000,
    application_name: 'aromapos-api'
  });

  pool.on('error', (err) => log('error', 'db.pool_error', { error: err.message }));

  async function getPedido(client, id) {
    const { rows } = await client.query(`${PEDIDOS_SELECT} WHERE p.id = $1 GROUP BY p.id`, [id]);
    return rows[0] ? mapPedido(rows[0]) : null;
  }

  return {
    kind: 'postgres',

    async ping() {
      await pool.query('SELECT 1');
      return true;
    },

    async findUserByUsername(username) {
      const { rows } = await pool.query(
        'SELECT id, username, nombre, rol, password_hash FROM usuarios WHERE username = $1 AND activo',
        [username]
      );
      if (!rows[0]) return null;
      const { password_hash: passwordHash, ...perfil } = rows[0];
      return { perfil, passwordHash };
    },

    async listMenu({ busqueda = '', categoria = '' } = {}) {
      const { rows } = await pool.query(
        `SELECT * FROM menu_items
          WHERE ($1 = '' OR strpos(lower(nombre), $1) > 0 OR strpos(lower(codigo), $1) > 0
                 OR strpos(lower(descripcion), $1) > 0)
            AND ($2 = '' OR categoria = $2)
          ORDER BY id DESC`,
        [busqueda, categoria]
      );
      return rows.map(mapMenu);
    },

    async getMenu(id) {
      const { rows } = await pool.query('SELECT * FROM menu_items WHERE id = $1', [id]);
      return rows[0] ? mapMenu(rows[0]) : null;
    },

    async createMenu(data) {
      try {
        const { rows } = await pool.query(
          `INSERT INTO menu_items (codigo, nombre, descripcion, categoria, precio, porciones, tiempo_preparacion)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [data.codigo, data.nombre, data.descripcion, data.categoria, data.precio, data.porciones, data.tiempoPreparacion]
        );
        return { item: mapMenu(rows[0]) };
      } catch (err) {
        if (err.code === '23505') return { conflict: true };
        throw err;
      }
    },

    async updateMenu(id, data) {
      try {
        const { rows } = await pool.query(
          `UPDATE menu_items
              SET codigo = $2, nombre = $3, descripcion = $4, categoria = $5, precio = $6,
                  porciones = $7, tiempo_preparacion = $8, actualizado_en = now()
            WHERE id = $1 RETURNING *`,
          [id, data.codigo, data.nombre, data.descripcion, data.categoria, data.precio, data.porciones, data.tiempoPreparacion]
        );
        return rows[0] ? { item: mapMenu(rows[0]) } : { notFound: true };
      } catch (err) {
        if (err.code === '23505') {
          const { rows } = await pool.query('SELECT id FROM menu_items WHERE codigo = $1', [data.codigo]);
          return { conflict: rows[0]?.id ?? true };
        }
        throw err;
      }
    },

    async deleteMenu(id) {
      const { rows } = await pool.query('DELETE FROM menu_items WHERE id = $1 RETURNING *', [id]);
      return rows[0] ? mapMenu(rows[0]) : null;
    },

    async listPedidos() {
      const { rows } = await pool.query(`${PEDIDOS_SELECT} GROUP BY p.id ORDER BY p.id DESC LIMIT $1`, [MAX_PEDIDOS_LISTADO]);
      return rows.map(mapPedido);
    },

    /**
     * Transacción: bloquea las filas de carta implicadas (FOR UPDATE) para que dos pedidos simultáneos
     * no puedan vender las mismas porciones. El CHECK (porciones >= 0) es la última barrera.
     */
    async createPedido(data, usuario) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ids = data.items.map((i) => i.menuId);
        const { rows } = await client.query(
          'SELECT * FROM menu_items WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
          [ids]
        );
        const menuPorId = new Map(rows.map((r) => [r.id, mapMenu(r)]));
        const calculo = construirPedido(menuPorId, data.items);
        if (calculo.error) {
          await client.query('ROLLBACK');
          return { error: calculo.error };
        }

        for (const item of data.items) {
          await client.query(
            'UPDATE menu_items SET porciones = porciones - $2, actualizado_en = now() WHERE id = $1',
            [item.menuId, item.cantidad]
          );
        }

        const { rows: inserted } = await client.query(
          `INSERT INTO pedidos (cliente_nombre, tipo_servicio, numero_mesa, metodo_pago, notas, atendido_por,
                                estado, tiempo_estimado_min, subtotal, impuesto, total)
           VALUES ($1, $2, $3, $4, $5, $6, 'EN_PREPARACION', $7, $8, $9, $10) RETURNING id`,
          [
            data.clienteNombre,
            data.tipoServicio,
            data.numeroMesa,
            data.metodoPago,
            data.notas,
            usuario.nombre,
            calculo.tiempoEstimadoMin,
            calculo.subtotal,
            calculo.impuesto,
            calculo.total
          ]
        );
        const pedidoId = inserted[0].id;

        for (const [idx, linea] of calculo.lineas.entries()) {
          await client.query(
            `INSERT INTO pedido_items (pedido_id, linea, menu_id, codigo, nombre, cantidad, precio_unitario, subtotal_linea)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [pedidoId, idx + 1, linea.menuId, linea.codigo, linea.nombre, linea.cantidad, linea.precioUnitario, linea.subtotalLinea]
          );
        }

        const pedido = await getPedido(client, pedidoId);
        await client.query('COMMIT');
        return { pedido };
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },

    async updatePedidoEstado(id, estado) {
      const { rowCount } = await pool.query(
        'UPDATE pedidos SET estado = $2, actualizado_en = now() WHERE id = $1',
        [id, estado]
      );
      return rowCount ? getPedido(pool, id) : null;
    },

    async close() {
      await pool.end();
    }
  };
}
