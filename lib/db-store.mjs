import pg from 'pg';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const { Pool } = pg;

export const VALID_OCCUPANCY = new Set(['green', 'amber', 'red']);
export const VALID_ROOM_IDS = ['estandar', 'junior', 'alberca', 'master'];
export const VALID_ROOM_STATUS = new Set(['Disponible', 'Pocas unidades', 'Llena']);
export const STAMPS_PER_REWARD = 5;

export const DEFAULT_STATE = {
  version: 1,
  updatedAt: new Date().toISOString(),
  occupancy: 'green',
  roomStatuses: {
    estandar: 'Disponible',
    junior: 'Disponible',
    alberca: 'Pocas unidades',
    master: 'Disponible',
  },
  promo: {
    title: 'Estancia Extendida de 12 Horas de domingo a jueves en habitaciones seleccionadas',
    description:
      'Aprovecha el doble de tiempo para tu descanso con cochera eléctrica privada, acceso directo y total discreción. Válida en llegada directa de domingo a jueves.',
  },
};

const DATA_DIR = path.resolve(process.cwd(), '.data');
const LOCAL_DB_FILE = path.join(DATA_DIR, 'motel-pedra-db.json');
const AWS_RDS_CA_BUNDLE = '/etc/ssl/certs/aws-rds-global-bundle.pem';

const inMemoryFallbackSecret = crypto.randomBytes(32).toString('hex');

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

export function constantTimeEquals(a, b) {
  const da = crypto.createHash('sha256').update(String(a)).digest();
  const db = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
}

export function hashSecret(secret, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return { salt, hash };
}

export function verifySecretHash(secret, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const derived = crypto.scryptSync(String(secret), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function generateRecoveryCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += alphabet[bytes[i] % alphabet.length];
    part2 += alphabet[bytes[i + 4] % alphabet.length];
  }
  return `PEDRA-${part1}-${part2}`;
}

export function generateLoyaltyCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i++) {
    part1 += alphabet[bytes[i] % alphabet.length];
    part2 += alphabet[bytes[i + 4] % alphabet.length];
  }
  return `PDR-${part1}-${part2}`;
}

export function normalizeLoyaltyCode(rawCode) {
  if (typeof rawCode !== 'string') return '';
  const cleaned = rawCode.trim().toUpperCase().replace(/\s+/g, '');
  if (!/^PDR-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(cleaned)) return '';
  return cleaned;
}

export function formatPassSummary(row) {
  const visitsCount = Number(row?.visits_count ?? row?.visitsCount ?? 0);
  const rewardsRedeemed = Number(row?.rewards_redeemed ?? row?.rewardsRedeemed ?? 0);
  const totalEarned = Math.floor(visitsCount / STAMPS_PER_REWARD);
  const rewardsAvailable = Math.max(0, totalEarned - rewardsRedeemed);
  const mod = visitsCount % STAMPS_PER_REWARD;
  const currentCycleStamps = visitsCount > 0 && mod === 0 && rewardsAvailable > 0 ? STAMPS_PER_REWARD : mod;

  return {
    visitsCount,
    rewardsRedeemed,
    rewardsAvailable,
    currentCycleStamps,
    stampsPerReward: STAMPS_PER_REWARD,
  };
}

export function signToken(secret) {
  const payload = Buffer.from(
    JSON.stringify({
      role: 'reception',
      exp: Date.now() + 8 * 60 * 60 * 1000,
      jti: crypto.randomBytes(12).toString('hex'),
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyToken(token, secret) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data && data.role === 'reception' && typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}

export function validateMutation(body, currentState) {
  if (!body || typeof body !== 'object') {
    return { error: 'Cuerpo de solicitud inválido.' };
  }

  const next = {
    version: (Number(currentState.version) || 1) + 1,
    updatedAt: new Date().toISOString(),
    occupancy: currentState.occupancy,
    roomStatuses: { ...currentState.roomStatuses },
    promo: { ...currentState.promo },
  };

  let promoChanged = false;

  if (body.occupancy !== undefined) {
    if (typeof body.occupancy !== 'string' || !VALID_OCCUPANCY.has(body.occupancy)) {
      return { error: 'Nivel de ocupación inválido.' };
    }
    next.occupancy = body.occupancy;
  }

  if (body.roomStatuses !== undefined) {
    if (!body.roomStatuses || typeof body.roomStatuses !== 'object' || Array.isArray(body.roomStatuses)) {
      return { error: 'Estados de habitación inválidos.' };
    }
    for (const key of Object.keys(body.roomStatuses)) {
      if (!VALID_ROOM_IDS.includes(key)) {
        return { error: 'Tipo de habitación no reconocido.' };
      }
      const val = body.roomStatuses[key];
      if (typeof val !== 'string' || !VALID_ROOM_STATUS.has(val)) {
        return { error: 'Estado de habitación inválido.' };
      }
      next.roomStatuses[key] = val;
    }
  }

  if (body.promo !== undefined) {
    if (!body.promo || typeof body.promo !== 'object') {
      return { error: 'Promoción inválida.' };
    }
    const title = typeof body.promo.title === 'string' ? body.promo.title.trim() : '';
    const description = typeof body.promo.description === 'string' ? body.promo.description.trim() : '';
    if (!title || title.length > 180 || !description || description.length > 500) {
      return { error: 'Título (máx. 180 caracteres) y descripción (máx. 500 caracteres) son obligatorios.' };
    }
    next.promo = { title, description };
    promoChanged = true;
  }

  return { state: next, promoChanged };
}

function parseValidPostgresUrl(rawValue) {
  if (typeof rawValue !== 'string') return '';
  const cleaned = rawValue.trim().replace(/^['"]|['"]$/g, '').trim();
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'postgres:' && proto !== 'postgresql:') return '';
    if (!parsed.hostname || !parsed.username) return '';
    if (!parsed.pathname || parsed.pathname === '/') return '';
    return cleaned;
  } catch {
    return '';
  }
}

function buildPgPoolConfig() {
  const url = parseValidPostgresUrl(process.env.DATABASE_URL);
  const pgHost = (process.env.PGHOST || '').trim();
  const pgUser = (process.env.PGUSER || '').trim();
  const pgDb = (process.env.PGDATABASE || '').trim();

  let baseConfig = null;
  let hostForSslCheck = '';

  if (url) {
    baseConfig = { connectionString: url };
    hostForSslCheck = new URL(url).hostname.toLowerCase();
  } else if (pgHost && pgUser && pgDb) {
    baseConfig = {
      host: pgHost,
      port: Number(process.env.PGPORT) || 5432,
      user: pgUser,
      password: process.env.PGPASSWORD || '',
      database: pgDb,
    };
    hostForSslCheck = pgHost.toLowerCase();
  }

  if (!baseConfig) return null;

  const isAwsRds = hostForSslCheck.includes('rds.amazonaws.com') || hostForSslCheck.includes('.amazonaws.com');
  const sslMode = (process.env.PGSSLMODE || process.env.DB_SSL || '').trim().toLowerCase();
  const wantsSsl =
    sslMode === 'require' ||
    sslMode === 'verify-full' ||
    sslMode === 'true' ||
    (isAwsRds && sslMode !== 'disable' && sslMode !== 'false');

  if (wantsSsl) {
    const customCaPath = (process.env.PGSSLROOTCERT || process.env.AWS_RDS_CA_BUNDLE || AWS_RDS_CA_BUNDLE).trim();
    if (customCaPath && fs.existsSync(customCaPath)) {
      baseConfig.ssl = {
        ca: fs.readFileSync(customCaPath, 'utf8'),
        rejectUnauthorized: true,
      };
    } else {
      baseConfig.ssl = {
        rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true',
      };
    }
  }

  return {
    ...baseConfig,
    max: Number(process.env.PG_POOL_MAX) || 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
  };
}

async function ensurePgSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS motel_state (
      id INTEGER PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1,
      occupancy TEXT NOT NULL DEFAULT 'green',
      room_statuses JSONB NOT NULL,
      promo_title TEXT NOT NULL,
      promo_description TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS promotions_history (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      is_active BOOLEAN NOT NULL DEFAULT TRUE
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_auth (
      id INTEGER PRIMARY KEY,
      session_secret TEXT NOT NULL,
      pin_salt TEXT,
      pin_hash TEXT,
      recovery_salt TEXT,
      recovery_hash TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS loyalty_passes (
      code_hash TEXT PRIMARY KEY,
      visits_count INTEGER NOT NULL DEFAULT 0,
      rewards_redeemed INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_stamped_at TIMESTAMPTZ
    )
  `);
}

function readLocalDb() {
  try {
    if (!fs.existsSync(LOCAL_DB_FILE)) return null;
    return JSON.parse(fs.readFileSync(LOCAL_DB_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeLocalDb(data) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function createInitialDbSnapshot() {
  const now = new Date().toISOString();
  return {
    state: { ...DEFAULT_STATE, updatedAt: now },
    promotions: [
      {
        id: 1,
        title: DEFAULT_STATE.promo.title,
        description: DEFAULT_STATE.promo.description,
        publishedAt: now,
        isActive: true,
      },
    ],
    nextPromoId: 2,
    auth: {
      sessionSecret: (process.env.SESSION_SECRET || '').trim() || inMemoryFallbackSecret,
      pinSalt: null,
      pinHash: null,
      recoverySalt: null,
      recoveryHash: null,
    },
    loyaltyPasses: {},
  };
}

function loadLocalStore() {
  const existing = readLocalDb();
  if (existing && existing.state) {
    return {
      engine: 'local',
      data: existing,
      save: async (nextData) => {
        writeLocalDb(nextData);
      },
    };
  }
  const created = createInitialDbSnapshot();
  writeLocalDb(created);
  return {
    engine: 'local',
    data: created,
    save: async (nextData) => {
      writeLocalDb(nextData);
    },
  };
}

export async function createDbAdapter() {
  const poolConfig = buildPgPoolConfig();

  if (poolConfig) {
    const pool = new Pool(poolConfig);
    try {
      await ensurePgSchema(pool);

      return {
        engine: 'postgres',

        async close() {
          await pool.end();
        },

        async getAuthConfig() {
          const { rows } = await pool.query('SELECT * FROM admin_auth WHERE id = 1 LIMIT 1');
          if (rows.length > 0) {
            const r = rows[0];
            return {
              sessionSecret: r.session_secret,
              pinSalt: r.pin_salt,
              pinHash: r.pin_hash,
              recoverySalt: r.recovery_salt,
              recoveryHash: r.recovery_hash,
            };
          }
          const secret = (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
          await pool.query(
            'INSERT INTO admin_auth (id, session_secret) VALUES (1, $1) ON CONFLICT (id) DO NOTHING',
            [secret]
          );
          return {
            sessionSecret: secret,
            pinSalt: null,
            pinHash: null,
            recoverySalt: null,
            recoveryHash: null,
          };
        },

        async saveAuthPin({ pinSalt, pinHash, recoverySalt, recoveryHash }) {
          const current = await this.getAuthConfig();
          const nextRecSalt = recoverySalt !== undefined ? recoverySalt : current.recoverySalt;
          const nextRecHash = recoveryHash !== undefined ? recoveryHash : current.recoveryHash;
          await pool.query(
            `UPDATE admin_auth
             SET pin_salt = $1,
                 pin_hash = $2,
                 recovery_salt = $3,
                 recovery_hash = $4,
                 updated_at = NOW()
             WHERE id = 1`,
            [pinSalt, pinHash, nextRecSalt, nextRecHash]
          );
        },

        async saveRecoveryHash({ recoverySalt, recoveryHash }) {
          await this.getAuthConfig();
          await pool.query(
            `UPDATE admin_auth
             SET recovery_salt = $1,
                 recovery_hash = $2,
                 updated_at = NOW()
             WHERE id = 1`,
            [recoverySalt, recoveryHash]
          );
        },

        async getLiveState() {
          const { rows } = await pool.query('SELECT * FROM motel_state WHERE id = 1 LIMIT 1');
          if (rows.length === 0) {
            await pool.query(
              `INSERT INTO motel_state (id, version, occupancy, room_statuses, promo_title, promo_description)
               VALUES (1, 1, $1, $2::jsonb, $3, $4)
               ON CONFLICT (id) DO NOTHING`,
              [
                DEFAULT_STATE.occupancy,
                JSON.stringify(DEFAULT_STATE.roomStatuses),
                DEFAULT_STATE.promo.title,
                DEFAULT_STATE.promo.description,
              ]
            );
            const { rows: promoCount } = await pool.query('SELECT COUNT(*)::int AS cnt FROM promotions_history');
            if ((promoCount[0]?.cnt || 0) === 0) {
              await pool.query(
                'INSERT INTO promotions_history (title, description, is_active) VALUES ($1, $2, TRUE)',
                [DEFAULT_STATE.promo.title, DEFAULT_STATE.promo.description]
              );
            }
            return DEFAULT_STATE;
          }
          const row = rows[0];
          const parsedRooms = typeof row.room_statuses === 'string' ? JSON.parse(row.room_statuses) : row.room_statuses;
          return {
            version: Number(row.version) || 1,
            updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : DEFAULT_STATE.updatedAt,
            occupancy: VALID_OCCUPANCY.has(row.occupancy) ? row.occupancy : DEFAULT_STATE.occupancy,
            roomStatuses: { ...DEFAULT_STATE.roomStatuses, ...(parsedRooms || {}) },
            promo: {
              title: row.promo_title || DEFAULT_STATE.promo.title,
              description: row.promo_description || DEFAULT_STATE.promo.description,
            },
          };
        },

        async saveLiveState(nextState, recordPromo) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            await client.query(
              `UPDATE motel_state
               SET version = $1,
                   occupancy = $2,
                   room_statuses = $3::jsonb,
                   promo_title = $4,
                   promo_description = $5,
                   updated_at = NOW()
               WHERE id = 1`,
              [
                nextState.version,
                nextState.occupancy,
                JSON.stringify(nextState.roomStatuses),
                nextState.promo.title,
                nextState.promo.description,
              ]
            );
            if (recordPromo) {
              await client.query('UPDATE promotions_history SET is_active = FALSE WHERE is_active = TRUE');
              await client.query(
                'INSERT INTO promotions_history (title, description, is_active) VALUES ($1, $2, TRUE)',
                [nextState.promo.title, nextState.promo.description]
              );
            }
            await client.query('COMMIT');
          } catch (err) {
            await client.query('ROLLBACK');
            throw err;
          } finally {
            client.release();
          }
          return nextState;
        },

        async listPromotions(limit = 25) {
          const { rows } = await pool.query(
            `SELECT id, title, description, published_at, is_active
             FROM promotions_history
             ORDER BY id DESC
             LIMIT $1`,
            [limit]
          );
          return rows.map((r) => ({
            id: r.id,
            title: r.title,
            description: r.description,
            publishedAt: new Date(r.published_at).toISOString(),
            isActive: Boolean(r.is_active),
          }));
        },

        async createLoyaltyPass() {
          for (let attempt = 0; attempt < 5; attempt++) {
            const code = generateLoyaltyCode();
            const codeHash = sha256Hex(code);
            const { rows } = await pool.query(
              `INSERT INTO loyalty_passes (code_hash, visits_count, rewards_redeemed)
               VALUES ($1, 0, 0)
               ON CONFLICT (code_hash) DO NOTHING
               RETURNING visits_count, rewards_redeemed`,
              [codeHash]
            );
            if (rows.length > 0) {
              return { code, pass: formatPassSummary(rows[0]) };
            }
          }
          throw new Error('No se pudo generar un código único.');
        },

        async getLoyaltyPass(code) {
          const normalized = normalizeLoyaltyCode(code);
          if (!normalized) return null;
          const codeHash = sha256Hex(normalized);
          const { rows } = await pool.query(
            'SELECT visits_count, rewards_redeemed FROM loyalty_passes WHERE code_hash = $1 LIMIT 1',
            [codeHash]
          );
          if (rows.length === 0) return null;
          return formatPassSummary(rows[0]);
        },

        async stampLoyaltyPass(code) {
          const normalized = normalizeLoyaltyCode(code);
          if (!normalized) return { error: 'Formato de código inválido (usa PDR-XXXX-XXXX).' };
          const codeHash = sha256Hex(normalized);
          const { rows } = await pool.query(
            `UPDATE loyalty_passes
             SET visits_count = visits_count + 1,
                 last_stamped_at = NOW()
             WHERE code_hash = $1
             RETURNING visits_count, rewards_redeemed`,
            [codeHash]
          );
          if (rows.length === 0) return { error: 'Pase anónimo no encontrado.' };
          return { pass: formatPassSummary(rows[0]) };
        },

        async redeemLoyaltyPass(code) {
          const normalized = normalizeLoyaltyCode(code);
          if (!normalized) return { error: 'Formato de código inválido (usa PDR-XXXX-XXXX).' };
          const codeHash = sha256Hex(normalized);
          const { rows: existing } = await pool.query(
            'SELECT visits_count, rewards_redeemed FROM loyalty_passes WHERE code_hash = $1 LIMIT 1',
            [codeHash]
          );
          if (existing.length === 0) return { error: 'Pase anónimo no encontrado.' };
          const summary = formatPassSummary(existing[0]);
          if (summary.rewardsAvailable < 1) {
            return { error: `Aún no tiene recompensas disponibles (${summary.currentCycleStamps}/${STAMPS_PER_REWARD} sellos).` };
          }
          const { rows } = await pool.query(
            `UPDATE loyalty_passes
             SET rewards_redeemed = rewards_redeemed + 1
             WHERE code_hash = $1
               AND FLOOR(visits_count / $2) > rewards_redeemed
             RETURNING visits_count, rewards_redeemed`,
            [codeHash, STAMPS_PER_REWARD]
          );
          if (rows.length === 0) {
            return { error: 'No hay recompensas disponibles para canjear.' };
          }
          return { pass: formatPassSummary(rows[0]) };
        },

        async getLoyaltyStats() {
          const { rows } = await pool.query(
            `SELECT
               COUNT(*)::int AS total_passes,
               COALESCE(SUM(visits_count), 0)::int AS total_visits,
               COALESCE(SUM(rewards_redeemed), 0)::int AS total_redeemed
             FROM loyalty_passes`
          );
          const r = rows[0] || {};
          return {
            totalPasses: Number(r.total_passes) || 0,
            totalVisits: Number(r.total_visits) || 0,
            totalRedeemed: Number(r.total_redeemed) || 0,
          };
        },
      };
    } catch (err) {
      await pool.end().catch(() => {});
      console.warn('AWS PostgreSQL unavailable, falling back to local store:', err?.message || err);
    }
  }

  const localStore = loadLocalStore();

  return {
    engine: localStore.engine,

    async close() {},

    async getAuthConfig() {
      if (!localStore.data.auth) {
        localStore.data.auth = {
          sessionSecret: (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex'),
          pinSalt: null,
          pinHash: null,
          recoverySalt: null,
          recoveryHash: null,
        };
        await localStore.save(localStore.data);
      }
      return localStore.data.auth;
    },

    async saveAuthPin({ pinSalt, pinHash, recoverySalt, recoveryHash }) {
      const auth = await this.getAuthConfig();
      auth.pinSalt = pinSalt;
      auth.pinHash = pinHash;
      if (recoverySalt !== undefined) auth.recoverySalt = recoverySalt;
      if (recoveryHash !== undefined) auth.recoveryHash = recoveryHash;
      await localStore.save(localStore.data);
    },

    async saveRecoveryHash({ recoverySalt, recoveryHash }) {
      const auth = await this.getAuthConfig();
      auth.recoverySalt = recoverySalt;
      auth.recoveryHash = recoveryHash;
      await localStore.save(localStore.data);
    },

    async getLiveState() {
      return localStore.data.state;
    },

    async saveLiveState(nextState, recordPromo) {
      localStore.data.state = nextState;
      if (recordPromo) {
        localStore.data.promotions = (localStore.data.promotions || []).map((p) => ({ ...p, isActive: false }));
        const nextId = Number(localStore.data.nextPromoId) || (localStore.data.promotions.length + 1);
        localStore.data.nextPromoId = nextId + 1;
        localStore.data.promotions.unshift({
          id: nextId,
          title: nextState.promo.title,
          description: nextState.promo.description,
          publishedAt: nextState.updatedAt,
          isActive: true,
        });
        localStore.data.promotions = localStore.data.promotions.slice(0, 50);
      }
      await localStore.save(localStore.data);
      return nextState;
    },

    async listPromotions(limit = 25) {
      return (localStore.data.promotions || []).slice(0, limit);
    },

    async createLoyaltyPass() {
      if (!localStore.data.loyaltyPasses) localStore.data.loyaltyPasses = {};
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = generateLoyaltyCode();
        const codeHash = sha256Hex(code);
        if (!localStore.data.loyaltyPasses[codeHash]) {
          localStore.data.loyaltyPasses[codeHash] = {
            visitsCount: 0,
            rewardsRedeemed: 0,
            createdAt: new Date().toISOString(),
            lastStampedAt: null,
          };
          await localStore.save(localStore.data);
          return { code, pass: formatPassSummary(localStore.data.loyaltyPasses[codeHash]) };
        }
      }
      throw new Error('No se pudo generar un código único.');
    },

    async getLoyaltyPass(code) {
      const normalized = normalizeLoyaltyCode(code);
      if (!normalized) return null;
      const codeHash = sha256Hex(normalized);
      const record = localStore.data.loyaltyPasses?.[codeHash];
      return record ? formatPassSummary(record) : null;
    },

    async stampLoyaltyPass(code) {
      const normalized = normalizeLoyaltyCode(code);
      if (!normalized) return { error: 'Formato de código inválido (usa PDR-XXXX-XXXX).' };
      const codeHash = sha256Hex(normalized);
      const record = localStore.data.loyaltyPasses?.[codeHash];
      if (!record) return { error: 'Pase anónimo no encontrado.' };
      record.visitsCount += 1;
      record.lastStampedAt = new Date().toISOString();
      await localStore.save(localStore.data);
      return { pass: formatPassSummary(record) };
    },

    async redeemLoyaltyPass(code) {
      const normalized = normalizeLoyaltyCode(code);
      if (!normalized) return { error: 'Formato de código inválido (usa PDR-XXXX-XXXX).' };
      const codeHash = sha256Hex(normalized);
      const record = localStore.data.loyaltyPasses?.[codeHash];
      if (!record) return { error: 'Pase anónimo no encontrado.' };
      const summary = formatPassSummary(record);
      if (summary.rewardsAvailable < 1) {
        return { error: `Aún no tiene recompensas disponibles (${summary.currentCycleStamps}/${STAMPS_PER_REWARD} sellos).` };
      }
      record.rewardsRedeemed += 1;
      await localStore.save(localStore.data);
      return { pass: formatPassSummary(record) };
    },

    async getLoyaltyStats() {
      const passes = Object.values(localStore.data.loyaltyPasses || {});
      return {
        totalPasses: passes.length,
        totalVisits: passes.reduce((acc, p) => acc + (Number(p.visitsCount) || 0), 0),
        totalRedeemed: passes.reduce((acc, p) => acc + (Number(p.rewardsRedeemed) || 0), 0),
      };
    },
  };
}
