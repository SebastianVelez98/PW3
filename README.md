# AromaPOS · Cafetería, Menú y Pedidos (SPA/PWA en Vue 3 + API REST + PostgreSQL)

Aplicación de una sola página (**SPA**) e instalable (**PWA**) construida con **Vue 3**, **Vite 6**, **Vue Router 4** y **Tailwind CSS v4**, respaldada por una **API REST en Node.js** con persistencia en **Neon PostgreSQL** (en producción) y almacenamiento **JSON local** (en desarrollo), desplegada en **Render** con pipeline **CI/CD en GitHub Actions**.

- **URL en Producción (Render):** [https://aromapos-pwa.onrender.com](https://aromapos-pwa.onrender.com)
- **Health Check (API + PostgreSQL):** [https://aromapos-pwa.onrender.com/api/health](https://aromapos-pwa.onrender.com/api/health)

---

## Características implementadas

- **API REST y Persistencia Dual (`server/cafe-api.mjs`, `server/store/`):**
  - **Autenticación y sesiones seguras (`POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`):** Cookies `HttpOnly` firmadas con HMAC-SHA256 (expiración de 8 horas por turno y revocación en logout), contraseñas hasheadas con `scrypt` (`server/security.mjs`) y comparación en tiempo constante (`timingSafeEqual`).
  - **Menú del día y métricas (`GET /api/menu`, `GET /api/menu/:id`):** Búsqueda en vivo, filtro por categoría, cálculo de IVA (15%), clasificación de stock (`OPTIMO`, `BAJO`, `CRITICO`, `AGOTADO`) y resumen proyectado (`meta.metricas`).
  - **Gestión CRUD de carta y exportación (`POST /api/menu`, `PUT /api/menu/:id`, `DELETE /api/menu/:id`, `GET /api/menu/exportar/csv`):** Rutas protegidas por sesión con validación de esquema, detección de código duplicado (`409 CODIGO_DUPLICADO`) y sanitización contra inyección de fórmulas en CSV.
  - **Toma de pedidos POS y tablero de cocina (`GET /api/pedidos`, `POST /api/pedidos`, `PATCH /api/pedidos/:id/estado`):** Descuento atómico de porciones mediante transacciones PostgreSQL con bloqueo de filas (`SELECT ... FOR UPDATE`) y restricción `CHECK (porciones >= 0)` para impedir sobreventa ante pedidos concurrentes.
- **Seguridad en Base de Datos y Hardening HTTP (`db/schema.sql`, `db/setup.mjs`):**
  - Separación de roles en PostgreSQL bajo principio de **mínimo privilegio**: `neondb_owner` (solo migraciones), `aromapos_app` (solo DML en tablas de negocio y `UPDATE` restringido a `estado, actualizado_en` en `pedidos`) y `aromapos_backup` (solo `SELECT` para `pg_dump`).
  - Limitador de intentos de login por IP (`429 DEMASIADOS_INTENTOS` + `Retry-After`), límite de cuerpo JSON a 100 KB (`413 PAYLOAD_DEMASIADO_GRANDE`), lista blanca de CORS/CSRF (`403 ORIGEN_NO_PERMITIDO`) y cabeceras de seguridad (`Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`).
- **Cliente HTTP centralizado (`src/services/httpClient.js`):**
  - Validación explícita de `response.ok` y `payload.ok`, normalización en `ApiError` (`400`, `401`, `404`, `409`, `413`, `429`, red y timeout).
  - Prevención de condiciones de carrera (*Last-One-Wins*) mediante `createLatestRequestGuard()` (`AbortController` + secuencia monotónica `latestSeq`) y control de época de sesión (`authEpoch`) en `useAuth.js`.
- **PWA instalable y modo offline limitado y seguro (`public/manifest.webmanifest`, `public/sw.js`):**
  - Precacheo automático del *App Shell* con inyección de assets con hash en tiempo de compilación (`pwaPrecacheAssetsPlugin` en `vite.config.js`).
  - Estrategia *Network-First* únicamente para lecturas seguras (`GET /api/menu` y `GET /api/menu/:id`) en `aromapos-api-read-v1` con cabecera `X-AromaPOS-Offline-Cache: HIT`.
  - Exclusión estricta de `/api/auth/*`, `/api/pedidos*`, `/api/metrics` y CSV, más bloqueo seguro (`503 OFFLINE_MUTATION_BLOCKED`) de mutaciones sin conexión.
- **Observabilidad, CI/CD y Pruebas de Rendimiento (`server/observability.mjs`, `.github/workflows/`):**
  - Logs estructurados en JSON por petición con correlación `X-Request-Id`, healthcheck con ping a base de datos (`GET /api/health`) y endpoint de métricas operativas (`GET /api/metrics` con latencias `p50`/`p95`/`p99`, RPM, tasa de errores 5xx y memoria RSS).
  - Pipeline CI/CD (`.github/workflows/ci.yml`) con pruebas contra `postgres:17`, auditoría `npm audit`, migración automática en Neon y despliegue verificado en Render; más respaldo diario automatizado con `pg_dump` (`.github/workflows/backup.yml`).

---

## Estructura del proyecto

```text
├── .github/workflows/
│   ├── ci.yml                # Pipeline CI/CD (build + tests con Postgres 17 + migración Neon + deploy Render)
│   └── backup.yml            # Respaldo lógico diario (pg_dump con rol aromapos_backup)
├── db/
│   ├── schema.sql            # Esquema PostgreSQL 15+ idempotente con restricciones CHECK
│   └── setup.mjs             # Aprovisionamiento de esquema, roles de mínimo privilegio y datos semilla
├── perf/                     # Evidencias JSON de pruebas de carga con autocannon
├── public/
│   ├── icons/                # Iconos PWA (192x192, 512x512, maskable y SVG)
│   ├── manifest.webmanifest  # Web App Manifest instalable
│   └── sw.js                 # Service Worker con estrategia offline limitada y segura
├── scripts/
│   ├── generate-icons.mjs    # Generador reproducible de iconos PNG sin dependencias externas
│   └── load-test.mjs         # Benchmark de carga HTTP con autocannon (4 escenarios)
├── server/
│   ├── cafe-api.mjs          # Servidor HTTP unificado (API REST + hosting estático SPA/PWA)
│   ├── domain.mjs            # Lógica de dominio pura (cálculos de IVA, stock, métricas y pedidos)
│   ├── observability.mjs     # Logger JSON estructurado y recolector de métricas/percentiles
│   ├── security.mjs          # Hash de contraseñas con scrypt y comparación en tiempo constante
│   └── store/
│       ├── pgStore.mjs       # Adaptador PostgreSQL (Neon) con pool y transacciones FOR UPDATE
│       └── jsonStore.mjs     # Adaptador JSON local para desarrollo y pruebas sin BD externa
├── src/                      # Frontend Vue 3 (components/, views/, composables/, services/, router/, utils/)
├── tests/                    # Pruebas unitarias, de contrato HTTP, Service Worker e integración PostgreSQL
├── DEPLOY.md                 # Guía detallada de despliegue, seguridad, respaldos, rollback y observabilidad
├── INFORME_TECNICO.md        # Informe técnico de arquitectura SPA/PWA, consumo HTTP y estrategia de caché
└── render.yaml               # Blueprint IaC de despliegue en Render
```

---

## Requisitos e instalación

- **Node.js** 20+ (recomendado Node.js 22 LTS) y **npm** 10+.

```powershell
npm install
```

Copia la plantilla de variables de entorno si deseas personalizar puertos o conectar una base de datos PostgreSQL:

```powershell
Copy-Item .env.example .env
```

---

## Ejecución local y demostración funcional

### Opción 1 — Modo Producción Unificado (1 sola terminal)

El servidor `server/cafe-api.mjs` sirve tanto la **API REST (`/api/*`)** como la **PWA compilada (`dist/`)** con fallback de rutas SPA en el mismo puerto (`3000` o `process.env.PORT`):

```powershell
npm run build
npm start
```
- Abre **`http://localhost:3000`** en Chrome o Edge.

### Opción 2 — Modo Desarrollo en 2 terminales

**Terminal 1 — Iniciar la API REST de AromaPOS (puerto `3000`):**
```powershell
npm run api
```

**Terminal 2 — Servidor de desarrollo Vite (puerto `5173`) o vista previa PWA (puerto `4173`):**
```powershell
npm run dev
```
*(O `npm run build && npm run preview` para probar el Service Worker compilado en `http://localhost:4173`).*

### Credenciales y pruebas en el navegador
- **En desarrollo local (sin `DATABASE_URL`):** el servidor usa almacenamiento JSON local con las credenciales de demostración **`barista`** / **`cafe123`** (o **`admin`** / **`admin123`**), incluyendo el botón **Autocompletar** en `/login` cuando se ejecuta con `npm run dev`.
- **En producción (con `DATABASE_URL` en Neon):** los usuarios se aprovisionan con contraseñas seguras mediante `npm run db:setup` (`SEED_BARISTA_PASSWORD` y `SEED_ADMIN_PASSWORD`).
- En DevTools → **Application** puedes inspeccionar el `Manifest`, el `Service Worker` (`sw.js`), instalar la PWA y activar la casilla **Offline** para verificar la consulta de la carta desde caché (`X-AromaPOS-Offline-Cache: HIT`) y el bloqueo seguro (`503`) de pedidos y mutaciones.

---

## Scripts disponibles

| Comando | Descripción |
|---|---|
| `npm run dev` | Inicia Vite en modo desarrollo con HMR (`http://localhost:5173`) y proxy `/api` → `:3000` |
| `npm run build` | Compila la SPA en `dist/` e inyecta la lista de assets con hash en `dist/sw.js` |
| `npm run preview` | Sirve el bundle compilado `dist/` con Vite Preview (`http://localhost:4173`) |
| `npm run api` | Inicia `server/cafe-api.mjs` cargando variables desde `.env` si existe |
| `npm start` | Inicia el servidor unificado de producción (`API REST` + `dist/`) en `PORT` (`3000`) |
| `npm run db:setup` | Aprovisiona tablas, roles (`aromapos_app`, `aromapos_backup`), carta inicial y usuarios en PostgreSQL |
| `npm test` | Ejecuta la suite completa de pruebas con Vitest |
| `npm run perf` | Ejecuta la prueba de carga con `autocannon` y guarda resultados en `perf/` |
| `npm run perf:lighthouse` | Genera el reporte de rendimiento, accesibilidad y buenas prácticas con Lighthouse |
| `npm run secret` | Genera un secreto criptográfico aleatorio de 32 bytes en `base64url` |
| `npm run icons` | Regenera los iconos PNG de la PWA en `public/icons/` |

---

## Despliegue en producción (Render + Neon PostgreSQL)

La documentación paso a paso de despliegue, aprovisionamiento de roles, secretos de CI/CD, respaldos, estrategia de rollback y monitoreo se encuentra en **[DEPLOY.md](./DEPLOY.md)**.

- **Servicio Web (Render — `render.yaml`):** Un único servicio web en Node 22 (`region: ohio`) sirve la PWA compilada (`dist/`) y la API (`/api/*`) bajo el mismo dominio HTTPS.
- **Base de Datos (Neon PostgreSQL 17):** Conectada por TLS (`sslmode=require`) mediante el pooler de Neon usando exclusivamente el rol de mínimo privilegio `aromapos_app` (`DATABASE_URL`).
- **CI/CD y Backups (`.github/workflows/`):**
  - `ci.yml`: Ejecuta build, pruebas unitarias y de integración contra PostgreSQL 17, auditoría de dependencias, migración idempotente en Neon (`node db/setup.mjs`) y disparo del Deploy Hook de Render con verificación posterior de `/api/health`.
  - `backup.yml`: Genera diariamente un volcado lógico (`pg_dump`) usando el rol de solo lectura `aromapos_backup` y lo almacena como artefacto en GitHub Actions por 14 días.

---

## Pruebas automatizadas y de rendimiento

```powershell
npm test
```

La suite verifica:
- `tests/httpClient.test.js`: validación de `response.ok`, normalización en `ApiError`, detección de caché offline y prevención de condiciones de carrera con `AbortController` (`createLatestRequestGuard`).
- `tests/validators.test.js`: validadores de carta, pedidos, login, mapeo de errores del servidor y cálculo de subtotal, IVA 15% y tiempos de preparación.
- `tests/swSafety.test.js`: reglas de caché segura del Service Worker (`aromapos-shell-v1`, `aromapos-api-read-v1` y bloqueo `503` de mutaciones/auth).
- `tests/cafeApi.test.js`: contrato HTTP integral de `server/cafe-api.mjs` (sesiones firmadas, CRUD, descuento de stock, agrupación de líneas duplicadas, exportación CSV, CORS/CSRF, límite 413, métricas, healthcheck y fallback SPA).
- `tests/pgStore.test.js`: pruebas de integración contra PostgreSQL real (idempotencia de `db:setup`, CRUD, bloqueo `FOR UPDATE` contra sobreventa en pedidos concurrentes y verificación de privilegios mínimos `42501` del rol `aromapos_app`).

Para ejecutar la prueba de carga contra producción o local:

```powershell
npm run perf -- https://aromapos-pwa.onrender.com
```

---

## Documentación técnica

- **Informe Técnico (Arquitectura SPA/PWA, HTTP y Caché):** [INFORME_TECNICO.md](./INFORME_TECNICO.md)
- **Manual de Despliegue, Seguridad, CI/CD y Observabilidad:** [DEPLOY.md](./DEPLOY.md)
