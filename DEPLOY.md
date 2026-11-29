# Despliegue de AromaPOS en producción (Render + Neon)

Arquitectura: **un servicio web en Render** (Node 22) sirve la PWA compilada (`dist/`) y la API REST (`/api/*`) en el mismo dominio HTTPS; la persistencia vive en **Neon PostgreSQL**. GitHub Actions ejecuta pruebas, build, migración y deploy.

```
Navegador (PWA) ──HTTPS──▶ Render: aromapos-pwa (server/cafe-api.mjs) ──TLS (sslmode=require)──▶ Neon PostgreSQL
                                     ▲                                        roles: neondb_owner (solo migraciones)
GitHub (main) ──▶ Actions: build → test (Postgres 17) → db:setup → Deploy Hook      aromapos_app (API, solo DML)
                                                                                    aromapos_backup (solo lectura)
```

> Ningún secreto se guarda en el repositorio. Los valores reales viven en: panel de Render (Environment), GitHub Secrets y tu `.env` local (ignorado por git). Genera cada contraseña o secreto con `npm run secret`.

---

## 1. Base de datos en Neon

1. Crea un proyecto en [Neon](https://console.neon.tech) en la región **AWS US East 2 (Ohio)** (la misma que Render `ohio`) con PostgreSQL 17.
2. En **Connection Details** copia la cadena del rol propietario (`neondb_owner`). Esa es `DATABASE_ADMIN_URL`: **solo** se usa para aprovisionar, nunca en Render.
3. En tu `.env` local completa:
   ```
   DATABASE_ADMIN_URL=postgresql://neondb_owner:...@ep-xxxx.us-east-2.aws.neon.tech/neondb?sslmode=require
   APP_DB_PASSWORD=<npm run secret>
   BACKUP_DB_PASSWORD=<npm run secret>
   SEED_BARISTA_PASSWORD=<contraseña del personal>
   SEED_ADMIN_PASSWORD=<contraseña del administrador>
   ```
4. Aprovisiona (idempotente, se puede repetir):
   ```powershell
   npm run db:setup
   ```
   Crea las tablas (`db/schema.sql`), los roles y la carta inicial, y registra los usuarios con contraseña hasheada (scrypt).

### Usuario de mínimo privilegio y reglas de acceso

| Rol | Uso | Privilegios |
|---|---|---|
| `neondb_owner` | Migraciones (`db:setup`, job `migrate` de CI) | Propietario. Nunca configurado en la app |
| `aromapos_app` | La API en Render (`DATABASE_URL`) | `SELECT` en `usuarios`; `SELECT/INSERT/UPDATE/DELETE` en `menu_items`; `SELECT/INSERT` en `pedidos` y `pedido_items`; `UPDATE` **solo** de `estado, actualizado_en` en `pedidos`. Sin DDL, sin `DELETE` de pedidos, sin escritura en `usuarios`, sin superusuario |
| `aromapos_backup` | `pg_dump` del workflow de respaldo | Solo `SELECT` |

Reglas adicionales:
- Conexiones **solo por TLS** (`sslmode=require`); se revocan `CONNECT` y `CREATE` en `public` al rol `PUBLIC`.
- Restricciones en la BD (`CHECK porciones >= 0`, enums de estado, `UNIQUE codigo`): aunque falle la app, no se puede vender stock inexistente.
- Los pedidos se crean en una **transacción con `SELECT … FOR UPDATE`**: pedidos simultáneos no pueden sobrevender (probado en `tests/pgStore.test.js`).
- La prueba `el rol de aplicación tiene privilegios mínimos` verifica en CI que `aromapos_app` **no** puede hacer `DROP TABLE`, `CREATE TABLE`, `DELETE FROM pedidos` ni modificar `usuarios`.

Construye la `DATABASE_URL` de la app con el host **pooled** de Neon (el que contiene `-pooler`):
```
postgresql://aromapos_app:<APP_DB_PASSWORD>@ep-xxxx-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require
```

### Respaldo
- **Neon**: historial con restauración a un punto en el tiempo (*Restore* / *Branches → Create branch from a point in time*), con la ventana que incluya tu plan.
- **Lógico diario**: `.github/workflows/backup.yml` ejecuta `pg_dump` con `aromapos_backup` a las 01:00 (Ecuador) y guarda el `.dump` como artefacto de GitHub por 14 días. También se puede lanzar a mano (*Actions → Backup BD → Run workflow*).
- **Restaurar un volcado** (en una rama nueva de Neon para validar antes):
  ```powershell
  docker run --rm -v ${PWD}:/in postgres:17 pg_restore --clean --if-exists --no-owner -d "<DATABASE_ADMIN_URL de la rama>" /in/aromapos-AAAAMMDD.dump
  ```

---

## 2. Servicio web en Render

1. **New → Blueprint** y selecciona este repositorio: Render lee `render.yaml` (Node 22, `npm ci --include=dev && npm run build`, `npm start`, health check `/api/health`, `SESSION_SECRET` generado).
2. En **Environment** carga los valores `sync: false`:
   - `DATABASE_URL`: la del rol `aromapos_app` (paso anterior).
   - `CORS_ORIGINS`: vacío si el front se sirve desde el mismo servicio (lo normal aquí). Solo si usas otro dominio, por ejemplo `https://mi-front.example`.
3. `PORT` lo inyecta Render y el servidor lo lee (`process.env.PORT`). HTTPS lo termina Render con un certificado automático; la app añade `Strict-Transport-Security` y cookies `Secure`.
4. En **Settings → Deploy Hook** copia la URL (es un secreto).

## 3. GitHub Actions (CI/CD)

En *Settings → Secrets and variables → Actions* del repositorio:

| Tipo | Nombre | Valor |
|---|---|---|
| Secret | `DATABASE_ADMIN_URL` | Cadena de `neondb_owner` |
| Secret | `APP_DB_PASSWORD` | La misma que usaste en `db:setup` |
| Secret | `BACKUP_DB_PASSWORD` | La misma que usaste en `db:setup` |
| Secret | `BACKUP_DATABASE_URL` | `postgresql://aromapos_backup:...@ep-xxxx.us-east-2.aws.neon.tech/neondb?sslmode=require` |
| Secret | `RENDER_DEPLOY_HOOK_URL` | Deploy Hook de Render |
| Variable | `PRODUCTION_URL` | `https://aromapos-pwa.onrender.com` (tu URL) |

Crea también el *Environment* `production` (puedes exigir aprobación manual para los deploys).

Flujo en cada `push` a `main` (`.github/workflows/ci.yml`):
1. **test-build**: `npm ci` → `npm run build` → `npm test` (unitarias, API, SPA compilada e **integración con PostgreSQL 17 real**) → `npm audit`.
2. **migrate**: `node db/setup.mjs` contra Neon (idempotente).
3. **deploy**: llama al Deploy Hook y espera a que `/api/health` responda `UP` **con la versión del commit**. Si no, el job falla.

En pull requests solo corre `test-build`.

### Reproducir en local
```powershell
npm ci
npm run build
npm test
npm start
```
Sin `DATABASE_URL`, el servidor usa un archivo JSON local con usuarios de demostración (`barista` / `cafe123`). Para las pruebas de integración con Postgres:
```powershell
docker run -d --name pg -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=aromapos_test postgres:17
```
```powershell
$env:TEST_DATABASE_ADMIN_URL="postgresql://postgres:postgres@localhost:5432/aromapos_test"; npm test
```

---

## 4. Estrategia de reversión (rollback)

| Situación | Acción | Tiempo |
|---|---|---|
| El nuevo deploy no pasa el health check | **Automático**: Render no enruta tráfico a la nueva instancia y mantiene la versión anterior | 0 min |
| Deploy sano pero con un bug funcional | Render → *Events* → deploy anterior → **Rollback** | 1–2 min |
| Revertir de forma permanente en el código | `git revert <sha>` + `git push` (CI vuelve a probar y desplegar) | 5–8 min |
| Datos dañados o borrados | Neon → restaurar a un punto en el tiempo antes del incidente (primero en una rama para validar) o `pg_restore` del último artefacto de respaldo | 5–15 min |

Reglas para que la reversión de la app sea siempre segura: las migraciones de `db/schema.sql` son **aditivas** (`CREATE … IF NOT EXISTS`, nuevas columnas con `DEFAULT`), así una versión anterior del código sigue funcionando con el esquema nuevo. Un cambio destructivo (borrar o renombrar una columna) se hace en dos deploys: primero el código deja de usarla y después se elimina.

---

## 5. Observabilidad y rendimiento

- **Health check**: `GET /api/health` → `200 {status: "UP", database: {status: "UP", storage: "postgres"}, version}` o `503` si la BD no responde (Render lo usa para reiniciar y para no publicar deploys rotos).
- **Logs**: una línea JSON por petición de la API (`method, route, status, ms, requestId`), más eventos `auth.login_failed`, `pedido.creado`, `db.pool_error` y `http.unhandled_error`. Se ven en Render → *Logs* (se puede filtrar por `"level":"error"`). Cada respuesta lleva `X-Request-Id` para correlacionar.
- **Métricas** (`GET /api/metrics`, requiere sesión): total de peticiones, peticiones/min, distribución 2xx/4xx/5xx, tasa de errores 5xx, latencia p50/p95/p99 de la API, promedio por ruta y memoria RSS.
- **Prueba de carga** (autocannon, 4 escenarios, guarda JSON en `perf/`):
  ```powershell
  npm run perf -- https://aromapos-pwa.onrender.com
  ```
- **Lighthouse** (rendimiento, accesibilidad y buenas prácticas del front):
  ```powershell
  npx --yes lighthouse@12 https://aromapos-pwa.onrender.com --only-categories=performance,accessibility,best-practices --output=html --output-path=perf/lighthouse.html
  ```

> El plan gratuito de Render suspende el servicio tras 15 min sin tráfico. La primera petición tarda unos 30–50 s (arranque en frío). Haz una petición de calentamiento antes de medir y menciónalo en el informe.

---

## 6. Evidencia para la entrega (sin secretos)

- [ ] URL pública de la app y de `/api/health` respondiendo `UP` con `storage: "postgres"`.
- [ ] Captura de Render → *Environment* con los valores **ocultos**.
- [ ] Captura de Neon → *Roles* mostrando `aromapos_app` y `aromapos_backup`.
- [ ] Ejecución verde de *Actions → CI/CD* (test-build, migrate, deploy) y una de *Backup BD* con su artefacto.
- [ ] Captura de Render → *Logs* con líneas `http.request`.
- [ ] Resultado de `npm run perf` (archivo en `perf/`) y reporte de Lighthouse.
- [ ] `git log -p | Select-String -Pattern "neon.tech.*:.*@"` sin resultados (no hay cadenas con contraseña en el historial).
