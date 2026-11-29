-- Esquema de AromaPOS para PostgreSQL 15+ (Neon).
-- Idempotente: se puede ejecutar varias veces sin perder datos (npm run db:setup).

CREATE TABLE IF NOT EXISTS usuarios (
  id            INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username      VARCHAR(40)  NOT NULL UNIQUE CHECK (username = lower(username)),
  nombre        VARCHAR(120) NOT NULL,
  rol           VARCHAR(40)  NOT NULL,
  password_hash TEXT         NOT NULL,
  activo        BOOLEAN      NOT NULL DEFAULT TRUE,
  creado_en     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS menu_items (
  id                 INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  codigo             VARCHAR(40)   NOT NULL UNIQUE,
  nombre             VARCHAR(120)  NOT NULL,
  descripcion        VARCHAR(400)  NOT NULL DEFAULT '',
  categoria          VARCHAR(80)   NOT NULL,
  precio             NUMERIC(10,2) NOT NULL CHECK (precio > 0 AND precio <= 5000),
  porciones          INTEGER       NOT NULL CHECK (porciones >= 0 AND porciones <= 10000),
  tiempo_preparacion INTEGER       NOT NULL CHECK (tiempo_preparacion BETWEEN 1 AND 120),
  creado_en          TIMESTAMPTZ   NOT NULL DEFAULT now(),
  actualizado_en     TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS menu_items_categoria_idx ON menu_items (categoria);

CREATE TABLE IF NOT EXISTS pedidos (
  id                  INTEGER GENERATED ALWAYS AS IDENTITY (START WITH 1001) PRIMARY KEY,
  fecha               TIMESTAMPTZ   NOT NULL DEFAULT now(),
  cliente_nombre      VARCHAR(120)  NOT NULL,
  tipo_servicio       VARCHAR(20)   NOT NULL CHECK (tipo_servicio IN ('En mesa', 'Para llevar', 'Domicilio')),
  numero_mesa         VARCHAR(40)   NOT NULL DEFAULT '',
  metodo_pago         VARCHAR(20)   NOT NULL CHECK (metodo_pago IN ('Efectivo', 'Tarjeta', 'Transferencia')),
  notas               VARCHAR(400)  NOT NULL DEFAULT '',
  atendido_por        VARCHAR(120)  NOT NULL,
  estado              VARCHAR(20)   NOT NULL CHECK (estado IN ('EN_PREPARACION', 'LISTO', 'ENTREGADO')),
  tiempo_estimado_min INTEGER       NOT NULL,
  subtotal            NUMERIC(10,2) NOT NULL CHECK (subtotal >= 0),
  impuesto            NUMERIC(10,2) NOT NULL CHECK (impuesto >= 0),
  total               NUMERIC(10,2) NOT NULL CHECK (total >= 0),
  actualizado_en      TIMESTAMPTZ
);

-- Las líneas guardan una copia (snapshot) del ítem: el histórico no cambia si la carta se edita o se borra.
CREATE TABLE IF NOT EXISTS pedido_items (
  pedido_id       INTEGER       NOT NULL REFERENCES pedidos (id) ON DELETE CASCADE,
  linea           SMALLINT      NOT NULL,
  menu_id         INTEGER       NOT NULL,
  codigo          VARCHAR(40)   NOT NULL,
  nombre          VARCHAR(120)  NOT NULL,
  cantidad        INTEGER       NOT NULL CHECK (cantidad > 0),
  precio_unitario NUMERIC(10,2) NOT NULL,
  subtotal_linea  NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (pedido_id, linea)
);
