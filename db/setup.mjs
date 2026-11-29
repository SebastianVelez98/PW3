/**
 * Aprovisiona la base de datos de AromaPOS (ejecutar con el rol PROPIETARIO, nunca desde la app):
 *   1. Crea/actualiza el esquema (db/schema.sql).
 *   2. Crea los roles de mínimo privilegio:
 *        - aromapos_app    → el que usa la API (DATABASE_URL). Solo DML sobre sus tablas, sin DDL.
 *        - aromapos_backup → solo lectura, para pg_dump.
 *   3. Carga la carta inicial (si está vacía) y los usuarios del personal con contraseña hasheada (scrypt).
 *
 * Variables de entorno:
 *   DATABASE_ADMIN_URL      cadena del rol propietario de Neon (p. ej. neondb_owner)      [obligatoria]
 *   APP_DB_PASSWORD         contraseña para aromapos_app (≥ 24 caracteres)                [obligatoria]
 *   BACKUP_DB_PASSWORD      contraseña para aromapos_backup (≥ 24 caracteres)             [opcional]
 *   SEED_BARISTA_PASSWORD   contraseña del usuario "barista"                               [opcional]
 *   SEED_ADMIN_PASSWORD     contraseña del usuario "admin"                                 [opcional]
 *
 * Uso:  npm run db:setup
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { seedMenu } from '../server/domain.mjs';
import { hashPassword } from '../server/security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROLE = 'aromapos_app';
export const BACKUP_ROLE = 'aromapos_backup';

function assertStrongPassword(name, value) {
  if (!value || value.length < 24) {
    throw new Error(`${name} debe tener al menos 24 caracteres. Genera una con: npm run secret`);
  }
}

async function ensureRole(client, role, password) {
  await client.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
      CREATE ROLE ${role} LOGIN;
    END IF;
  END $$;`);
  // CREATE/ALTER ROLE no admite parámetros ($1): se escapa como literal.
  // En PostgreSQL 16+ (y en Neon) un rol con CREATEROLE que no es superusuario no puede
  // tocar SUPERUSER/BYPASSRLS/CREATEDB: los roles nacen sin ellos y se verifica abajo.
  await client.query(`ALTER ROLE ${role} WITH LOGIN PASSWORD ${client.escapeLiteral(password)}`);
  const { rows } = await client.query(
    'SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = $1',
    [role]
  );
  const attrs = rows[0];
  if (attrs.rolsuper || attrs.rolcreatedb || attrs.rolcreaterole || attrs.rolbypassrls) {
    throw new Error(`El rol ${role} tiene privilegios elevados; elimínalo y vuelve a ejecutar db:setup`);
  }
}

export async function setupDatabase({
  adminUrl,
  appPassword,
  backupPassword,
  seedUsers = [],
  logger = console.log
}) {
  assertStrongPassword('APP_DB_PASSWORD', appPassword);
  if (backupPassword) assertStrongPassword('BACKUP_DB_PASSWORD', backupPassword);

  const client = new pg.Client({ connectionString: adminUrl, application_name: 'aromapos-setup' });
  await client.connect();
  try {
    logger('→ Aplicando esquema...');
    await client.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

    logger(`→ Configurando rol de aplicación ${APP_ROLE}...`);
    await ensureRole(client, APP_ROLE, appPassword);
    const { rows: dbRows } = await client.query('SELECT current_database() AS db');
    const dbName = client.escapeIdentifier(dbRows[0].db);

    await client.query(`
      REVOKE ALL ON DATABASE ${dbName} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${dbName} TO ${APP_ROLE};
      GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${APP_ROLE};
      GRANT SELECT ON usuarios TO ${APP_ROLE};
      GRANT SELECT, INSERT, UPDATE, DELETE ON menu_items TO ${APP_ROLE};
      GRANT SELECT, INSERT ON pedidos TO ${APP_ROLE};
      GRANT UPDATE (estado, actualizado_en) ON pedidos TO ${APP_ROLE};
      GRANT SELECT, INSERT ON pedido_items TO ${APP_ROLE};
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${APP_ROLE};
    `);

    try {
      // En PG15+ ya viene así por defecto; se refuerza para que ningún rol pueda crear objetos en public
      await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    } catch (err) {
      logger(`  (aviso) No se pudo revocar CREATE en public: ${err.message}`);
    }

    if (backupPassword) {
      logger(`→ Configurando rol de respaldo ${BACKUP_ROLE} (solo lectura)...`);
      await ensureRole(client, BACKUP_ROLE, backupPassword);
      await client.query(`
        GRANT CONNECT ON DATABASE ${dbName} TO ${BACKUP_ROLE};
        GRANT USAGE ON SCHEMA public TO ${BACKUP_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${BACKUP_ROLE};
        GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO ${BACKUP_ROLE};
      `);
    }

    const { rows: countRows } = await client.query('SELECT count(*)::int AS n FROM menu_items');
    if (countRows[0].n === 0) {
      logger('→ Cargando carta inicial...');
      for (const item of seedMenu()) {
        await client.query(
          `INSERT INTO menu_items (codigo, nombre, descripcion, categoria, precio, porciones, tiempo_preparacion)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (codigo) DO NOTHING`,
          [item.codigo, item.nombre, item.descripcion, item.categoria, item.precio, item.porciones, item.tiempoPreparacion]
        );
      }
    }

    for (const user of seedUsers) {
      logger(`→ Registrando usuario del personal "${user.username}"...`);
      await client.query(
        `INSERT INTO usuarios (username, nombre, rol, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT (username) DO UPDATE SET nombre = EXCLUDED.nombre, rol = EXCLUDED.rol,
                                              password_hash = EXCLUDED.password_hash, activo = TRUE`,
        [user.username, user.nombre, user.rol, hashPassword(user.password)]
      );
    }

    logger('✓ Base de datos lista.');
  } finally {
    await client.end();
  }
}

/** Construye la DATABASE_URL del rol de aplicación a partir de la del propietario (mismo host/BD). */
export function buildAppUrl(adminUrl, role, password) {
  const url = new URL(adminUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  if (!env.DATABASE_ADMIN_URL) {
    console.error('Falta DATABASE_ADMIN_URL (cadena del rol propietario de Neon).');
    process.exit(1);
  }
  const seedUsers = [];
  if (env.SEED_BARISTA_PASSWORD) {
    seedUsers.push({ username: 'barista', nombre: 'Camila Mendoza', rol: 'barista-encargada', password: env.SEED_BARISTA_PASSWORD });
  }
  if (env.SEED_ADMIN_PASSWORD) {
    seedUsers.push({ username: 'admin', nombre: 'Administrador AromaPOS', rol: 'administrador', password: env.SEED_ADMIN_PASSWORD });
  }

  setupDatabase({
    adminUrl: env.DATABASE_ADMIN_URL,
    appPassword: env.APP_DB_PASSWORD,
    backupPassword: env.BACKUP_DB_PASSWORD,
    seedUsers
  })
    .then(() => {
      const host = new URL(env.DATABASE_ADMIN_URL).host;
      console.log(`\nConfigura en Render la variable DATABASE_URL con el rol ${APP_ROLE}:`);
      console.log(`  postgresql://${APP_ROLE}:<APP_DB_PASSWORD>@${host}/<base>?sslmode=require`);
    })
    .catch((err) => {
      console.error(`✗ Error aprovisionando la base de datos: ${err.message}`);
      process.exit(1);
    });
}
