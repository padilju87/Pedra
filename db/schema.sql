-- Esquema PostgreSQL para Motel Pedra (Amazon RDS PostgreSQL / Aurora / Docker)
-- Se ejecuta automáticamente al iniciar server.ts, o puede ejecutarse manualmente con psql.

CREATE TABLE IF NOT EXISTS motel_state (
  id INTEGER PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  occupancy TEXT NOT NULL DEFAULT 'green',
  room_statuses JSONB NOT NULL,
  promo_title TEXT NOT NULL,
  promo_description TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS promotions_history (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS admin_auth (
  id INTEGER PRIMARY KEY,
  session_secret TEXT NOT NULL,
  pin_salt TEXT,
  pin_hash TEXT,
  recovery_salt TEXT,
  recovery_hash TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fidelización 100% anónima: únicamente almacena el hash criptográfico del código y contadores.
-- Cero datos personales (sin nombre, teléfono, correo, placas ni IP).
CREATE TABLE IF NOT EXISTS loyalty_passes (
  code_hash TEXT PRIMARY KEY,
  visits_count INTEGER NOT NULL DEFAULT 0,
  rewards_redeemed INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_stamped_at TIMESTAMPTZ
);
