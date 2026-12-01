import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import {
  constantTimeEquals,
  createDbAdapter,
  generateRecoveryCode,
  hashSecret,
  normalizeLoyaltyCode,
  signToken,
  validateMutation,
  verifySecretHash,
  verifyToken,
} from './lib/db-store.mjs';
import type { DbAdapter, MotelState } from './lib/db-store.d.ts';

const PORT = Number(process.env.PORT) || 3000;

function extractBearer(req: express.Request): string {
  const authHeader = req.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '32kb' }));

  const db = (await createDbAdapter()) as DbAdapter;
  const sseClients = new Set<express.Response>();

  function broadcastState(state: MotelState): void {
    const data = `data: ${JSON.stringify({ state })}\n\n`;
    for (const client of sseClients) {
      client.write(data);
    }
  }

  async function getAuthFlags() {
    const envPin = (process.env.ADMIN_PIN || '').trim();
    const envRecovery = (process.env.ADMIN_RECOVERY_CODE || '').trim();
    const authConfig = await db.getAuthConfig();
    const sessionSecret = (process.env.SESSION_SECRET || '').trim() || authConfig.sessionSecret;
    const hasEnvPin = envPin.length > 0;
    const hasEnvRecovery = envRecovery.length > 0;
    const adminConfigured = hasEnvPin || Boolean(authConfig.pinHash && authConfig.pinSalt);
    const hasRecoveryConfigured = hasEnvRecovery || Boolean(authConfig.recoveryHash && authConfig.recoverySalt);
    return { envPin, envRecovery, authConfig, sessionSecret, hasEnvPin, hasEnvRecovery, adminConfigured, hasRecoveryConfigured };
  }

  // Healthcheck para AWS App Runner, ALB y ECS
  app.get('/api/health', async (_req, res) => {
    try {
      await db.getLiveState();
      res.status(200).json({
        ok: true,
        engine: db.engine,
        uptime: Math.round(process.uptime()),
      });
    } catch {
      res.status(503).json({ ok: false, engine: db.engine });
    }
  });

  app.get('/api/stream', async (req, res, next) => {
    try {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      sseClients.add(res);
      const live = await db.getLiveState();
      res.write(`data: ${JSON.stringify({ state: live })}\n\n`);

      const keepAlive = setInterval(() => {
        res.write(': ping\n\n');
      }, 25000);

      req.on('close', () => {
        clearInterval(keepAlive);
        sseClients.delete(res);
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/state', async (_req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      const flags = await getAuthFlags();
      const state = await db.getLiveState();
      res.json({
        state,
        adminConfigured: flags.adminConfigured,
        hasEnvPin: flags.hasEnvPin,
        hasRecoveryConfigured: flags.hasRecoveryConfigured,
        storageEngine: db.engine,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/promotions', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión no autorizada.' });
        return;
      }
      const promotions = await db.listPromotions(25);
      res.json({ promotions });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/loyalty/stats', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión no autorizada.' });
        return;
      }
      const stats = await db.getLoyaltyStats();
      res.json({ stats });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loyalty/create', async (_req, res, next) => {
    try {
      const created = await db.createLoyaltyPass();
      res.status(201).json(created);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loyalty/status', async (req, res, next) => {
    try {
      const normalized = normalizeLoyaltyCode(req.body?.code);
      if (!normalized) {
        res.status(400).json({ error: 'Código inválido. Usa el formato PDR-XXXX-XXXX.' });
        return;
      }
      const pass = await db.getLoyaltyPass(normalized);
      if (!pass) {
        res.status(404).json({ error: 'No encontramos un pase con ese código.' });
        return;
      }
      res.json({ code: normalized, pass });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loyalty/stamp', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión de recepción expirada o no autorizada.' });
        return;
      }
      const result = await db.stampLoyaltyPass(req.body?.code);
      if (result.error) {
        res.status(404).json({ error: result.error });
        return;
      }
      const stats = await db.getLoyaltyStats();
      res.json({ pass: result.pass, stats });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/loyalty/redeem', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión de recepción expirada o no autorizada.' });
        return;
      }
      const result = await db.redeemLoyaltyPass(req.body?.code);
      if (result.error) {
        res.status(400).json({ error: result.error });
        return;
      }
      const stats = await db.getLoyaltyStats();
      res.json({ pass: result.pass, stats });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/setup', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (flags.adminConfigured) {
        res.status(409).json({ error: 'El PIN de recepción ya se encuentra configurado.' });
        return;
      }
      const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
      if (pin.length < 4 || pin.length > 12) {
        res.status(400).json({ error: 'El PIN debe tener entre 4 y 12 caracteres.' });
        return;
      }
      const { salt: pinSalt, hash: pinHash } = hashSecret(pin);
      const recoveryCode = generateRecoveryCode();
      const { salt: recoverySalt, hash: recoveryHash } = hashSecret(recoveryCode);

      await db.saveAuthPin({ pinSalt, pinHash, recoverySalt, recoveryHash });
      const token = signToken(flags.sessionSecret);
      res.json({
        token,
        adminConfigured: true,
        hasRecoveryConfigured: true,
        recoveryCode,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/login', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!flags.adminConfigured) {
        res.status(400).json({ error: 'Primero debes configurar el PIN de recepción.' });
        return;
      }
      const pin = typeof req.body?.pin === 'string' ? req.body.pin.trim() : '';
      if (!pin) {
        res.status(400).json({ error: 'Ingresa el PIN.' });
        return;
      }
      const valid = flags.hasEnvPin
        ? constantTimeEquals(pin, flags.envPin)
        : verifySecretHash(pin, flags.authConfig.pinSalt, flags.authConfig.pinHash);

      if (!valid) {
        res.status(401).json({ error: 'PIN incorrecto. Verifica e intenta de nuevo.' });
        return;
      }

      const token = signToken(flags.sessionSecret);
      res.json({
        token,
        adminConfigured: true,
        hasEnvPin: flags.hasEnvPin,
        hasRecoveryConfigured: flags.hasRecoveryConfigured,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/change-pin', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión de recepción expirada o no autorizada.' });
        return;
      }
      if (flags.hasEnvPin) {
        res.status(400).json({ error: 'El PIN está fijado por la variable ADMIN_PIN en el entorno.' });
        return;
      }
      const currentPin = typeof req.body?.currentPin === 'string' ? req.body.currentPin.trim() : '';
      const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
      if (!currentPin || newPin.length < 4 || newPin.length > 12) {
        res.status(400).json({ error: 'Ingresa tu PIN actual y un nuevo PIN (4 a 12 caracteres).' });
        return;
      }
      const valid = verifySecretHash(currentPin, flags.authConfig.pinSalt, flags.authConfig.pinHash);
      if (!valid) {
        res.status(401).json({ error: 'El PIN actual es incorrecto.' });
        return;
      }
      const { salt: pinSalt, hash: pinHash } = hashSecret(newPin);
      await db.saveAuthPin({ pinSalt, pinHash });
      const token = signToken(flags.sessionSecret);
      res.json({ ok: true, token });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/regenerate-recovery', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión de recepción expirada o no autorizada.' });
        return;
      }
      const recoveryCode = generateRecoveryCode();
      const { salt: recoverySalt, hash: recoveryHash } = hashSecret(recoveryCode);
      await db.saveRecoveryHash({ recoverySalt, recoveryHash });
      res.json({ recoveryCode, hasRecoveryConfigured: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/recover-pin', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (flags.hasEnvPin) {
        res.status(400).json({ error: 'El PIN está fijado por la variable ADMIN_PIN en el entorno.' });
        return;
      }
      if (!flags.hasRecoveryConfigured) {
        res.status(400).json({ error: 'No hay código de recuperación configurado.' });
        return;
      }
      const recoveryCode = typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode.trim().toUpperCase() : '';
      const newPin = typeof req.body?.newPin === 'string' ? req.body.newPin.trim() : '';
      if (!recoveryCode || newPin.length < 4 || newPin.length > 12) {
        res.status(400).json({ error: 'Ingresa el código de recuperación y un nuevo PIN (4 a 12 caracteres).' });
        return;
      }
      const validEnv = flags.hasEnvRecovery && constantTimeEquals(recoveryCode, flags.envRecovery.toUpperCase());
      const validDb = Boolean(flags.authConfig.recoveryHash && flags.authConfig.recoverySalt)
        && verifySecretHash(recoveryCode, flags.authConfig.recoverySalt, flags.authConfig.recoveryHash);

      if (!validEnv && !validDb) {
        res.status(401).json({ error: 'Código de recuperación incorrecto.' });
        return;
      }

      const { salt: pinSalt, hash: pinHash } = hashSecret(newPin);
      await db.saveAuthPin({ pinSalt, pinHash });
      const token = signToken(flags.sessionSecret);
      res.json({ token, adminConfigured: true, ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/state', async (req, res, next) => {
    try {
      const flags = await getAuthFlags();
      if (!verifyToken(extractBearer(req), flags.sessionSecret)) {
        res.status(401).json({ error: 'Sesión de recepción expirada o no autorizada.' });
        return;
      }

      const currentState = await db.getLiveState();
      const result = validateMutation(req.body, currentState);
      if (result.error || !result.state) {
        res.status(400).json({ error: result.error || 'Solicitud inválida.' });
        return;
      }

      await db.saveLiveState(result.state, Boolean(result.promoChanged));
      broadcastState(result.state);
      const promotions = result.promoChanged ? await db.listPromotions(25) : undefined;
      res.json({ state: result.state, promotions });
    } catch (err) {
      next(err);
    }
  });

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('Server API error:', err);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Error interno al procesar la solicitud en el servidor.' });
    }
  });

  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Motel Pedra AWS server (${db.engine}) listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = async () => {
    for (const client of sseClients) {
      client.end();
    }
    sseClients.clear();
    server.close(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start Motel Pedra server:', err);
  process.exit(1);
});
