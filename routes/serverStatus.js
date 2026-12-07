const express = require('express');
const { getDb } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { queryRconServer } = require('../utils/rcon');

const router = express.Router();

const CACHE_TTL_MS = 15_000;
const REFRESH_COOLDOWN_MS = 3_000;

// In-memory cache & single-flight state keyed by packId
const statusCache = new Map(); // packId -> { data, fetchedAt }
const inFlight = new Map(); // packId -> Promise<object>
const detectedTpsCommands = new Map(); // packId -> string

function invalidatePackCache(packId) {
  statusCache.delete(packId);
  inFlight.delete(packId);
  detectedTpsCommands.delete(packId);
}

/**
 * Enrich an array of Minecraft usernames with local skinUrl from SQLite `users` table.
 */
async function attachPlayerSkins(db, playerNames) {
  if (!Array.isArray(playerNames) || playerNames.length === 0) {
    return [];
  }

  const normalized = playerNames
    .map((name) => String(name || '').trim())
    .filter(Boolean);

  if (normalized.length === 0) {
    return [];
  }

  const lowerUnique = [...new Set(normalized.map((n) => n.toLowerCase()))];
  const placeholders = lowerUnique.map(() => '?').join(', ');
  const rows = await db.all(
    `SELECT username, skin_url FROM users WHERE LOWER(username) IN (${placeholders})`,
    lowerUnique
  );

  const skinMap = new Map();
  for (const row of rows) {
    if (!row || !row.username) continue;
    const rawUrl = typeof row.skin_url === 'string' ? row.skin_url.trim() : '';
    const safeUrl = rawUrl && !rawUrl.includes('textures.minecraft.net') ? rawUrl : null;
    skinMap.set(row.username.toLowerCase(), safeUrl);
  }

  return normalized.map((name) => ({
    name,
    skinUrl: skinMap.get(name.toLowerCase()) || null,
  }));
}

async function fetchLivePackStatus(db, row) {
  const packId = row.pack_id;
  const configuredTpsCmd = (row.tps_command || 'auto').trim() || 'auto';
  const isAuto = configuredTpsCmd.toLowerCase() === 'auto';
  const cachedCmd = isAuto ? detectedTpsCommands.get(packId) : null;
  const commandToUse = cachedCmd || configuredTpsCmd;

  try {
    let result = await queryRconServer({
      host: row.rcon_host,
      port: Number(row.rcon_port) || 25575,
      password: row.rcon_password,
      tpsCommand: commandToUse,
      timeoutMs: 4000,
    });

    // If cached auto-detected command stopped returning TPS, retry full auto-detection
    if (isAuto && cachedCmd && result.tps === null) {
      detectedTpsCommands.delete(packId);
      result = await queryRconServer({
        host: row.rcon_host,
        port: Number(row.rcon_port) || 25575,
        password: row.rcon_password,
        tpsCommand: 'auto',
        timeoutMs: 4000,
      });
    }

    if (isAuto && result.detectedTpsCommand) {
      detectedTpsCommands.set(packId, result.detectedTpsCommand);
    }

    const players = await attachPlayerSkins(db, result.players);

    return {
      configured: true,
      online: true,
      publicAddress: row.public_address || '',
      playersOnline: result.playersOnline,
      maxPlayers: result.maxPlayers,
      tps: result.tps,
      mspt: result.mspt,
      players,
      updatedAt: new Date().toISOString(),
    };
  } catch (err) {
    console.warn(`[ServerStatus] RCON query failed for pack "${packId}": ${err.message}`);
    return {
      configured: true,
      online: false,
      publicAddress: row.public_address || '',
      playersOnline: 0,
      maxPlayers: 0,
      tps: null,
      mspt: null,
      players: [],
      updatedAt: new Date().toISOString(),
    };
  }
}

// 1. GET /api/server-status/:packId (public, 15s TTL cache + single-flight)
router.get('/server-status/:packId', asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.json({ configured: false });
  }

  const db = await getDb();
  const row = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId]);
  if (!row || Number(row.enabled) === 0) {
    invalidatePackCache(packId);
    return res.json({ configured: false });
  }

  const now = Date.now();
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const cached = statusCache.get(packId);

  if (cached) {
    const age = now - cached.fetchedAt;
    if (age < CACHE_TTL_MS && (!forceRefresh || age < REFRESH_COOLDOWN_MS)) {
      return res.json(cached.data);
    }
  }

  let promise = inFlight.get(packId);
  if (!promise) {
    promise = fetchLivePackStatus(db, row)
      .then((data) => {
        statusCache.set(packId, { data, fetchedAt: Date.now() });
        return data;
      })
      .finally(() => {
        inFlight.delete(packId);
      });
    inFlight.set(packId, promise);
  }

  const data = await promise;
  return res.json(data);
}));

// 2. GET /api/admin/pack-servers/:packId (requireAdmin)
router.get('/admin/pack-servers/:packId', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.status(400).json({ error: 'Не указан идентификатор сборки' });
  }

  const db = await getDb();
  const row = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId]);
  if (!row) {
    return res.json({
      configured: false,
      enabled: false,
      publicAddress: '',
      rconHost: '',
      rconPort: 25575,
      hasPassword: false,
      tpsCommand: 'auto',
    });
  }

  return res.json({
    configured: true,
    enabled: Number(row.enabled) !== 0,
    publicAddress: row.public_address || '',
    rconHost: row.rcon_host || '',
    rconPort: Number(row.rcon_port) || 25575,
    hasPassword: Boolean(row.rcon_password && row.rcon_password.length > 0),
    tpsCommand: row.tps_command || 'auto',
  });
}));

// 3. PUT /api/admin/pack-servers/:packId (requireAdmin)
router.put('/admin/pack-servers/:packId', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.status(400).json({ error: 'Не указан идентификатор сборки' });
  }

  const {
    enabled,
    publicAddress,
    rconHost,
    rconPort,
    rconPassword,
    tpsCommand,
  } = req.body || {};

  const isEnabled = enabled === undefined ? true : Boolean(enabled);
  const host = typeof rconHost === 'string' ? rconHost.trim() : '';
  const port = rconPort === undefined || rconPort === '' || rconPort === null
    ? 25575
    : Number(rconPort);
  const pubAddr = typeof publicAddress === 'string' ? publicAddress.trim() : '';
  const tpsCmd = (typeof tpsCommand === 'string' ? tpsCommand.trim() : '') || 'auto';
  const pwdInput = typeof rconPassword === 'string' ? rconPassword : '';

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ error: 'Некорректный RCON порт (допустимо от 1 до 65535)' });
  }

  const db = await getDb();
  const existing = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId]);

  let finalPassword = '';
  if (pwdInput.length > 0) {
    finalPassword = pwdInput;
  } else if (existing && existing.rcon_password) {
    finalPassword = existing.rcon_password;
  } else if (isEnabled) {
    return res.status(400).json({ error: 'Укажите пароль RCON для включения мониторинга сервера' });
  }

  if (isEnabled && !host) {
    return res.status(400).json({ error: 'Укажите RCON хост сервера' });
  }

  await db.run(
    `INSERT INTO pack_servers (pack_id, enabled, public_address, rcon_host, rcon_port, rcon_password, tps_command, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(pack_id) DO UPDATE SET
       enabled = excluded.enabled,
       public_address = excluded.public_address,
       rcon_host = excluded.rcon_host,
       rcon_port = excluded.rcon_port,
       rcon_password = excluded.rcon_password,
       tps_command = excluded.tps_command,
       updated_at = CURRENT_TIMESTAMP`,
    [packId, isEnabled ? 1 : 0, pubAddr, host, port, finalPassword, tpsCmd]
  );

  invalidatePackCache(packId);
  return res.json({ success: true });
}));

// 4. DELETE /api/admin/pack-servers/:packId (requireAdmin)
router.delete('/admin/pack-servers/:packId', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.status(400).json({ error: 'Не указан идентификатор сборки' });
  }

  const db = await getDb();
  await db.run('DELETE FROM pack_servers WHERE pack_id = ?', [packId]);
  invalidatePackCache(packId);

  return res.json({ success: true });
}));

// 5. POST /api/admin/pack-servers/:packId/test (requireAdmin)
router.post('/admin/pack-servers/:packId/test', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  const {
    rconHost,
    rconPort,
    rconPassword,
    tpsCommand,
  } = req.body || {};

  const db = await getDb();
  const existing = packId
    ? await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId])
    : null;

  const host = (typeof rconHost === 'string' && rconHost.trim())
    ? rconHost.trim()
    : (existing?.rcon_host || '');
  const port = (rconPort !== undefined && rconPort !== '' && rconPort !== null)
    ? Number(rconPort)
    : (Number(existing?.rcon_port) || 25575);
  const password = (typeof rconPassword === 'string' && rconPassword.length > 0)
    ? rconPassword
    : (existing?.rcon_password || '');
  const tpsCmd = (typeof tpsCommand === 'string' && tpsCommand.trim())
    ? tpsCommand.trim()
    : (existing?.tps_command || 'auto');

  if (!host) {
    return res.json({ success: false, online: false, error: 'Укажите RCON хост сервера' });
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.json({ success: false, online: false, error: 'Некорректный RCON порт' });
  }
  if (!password) {
    return res.json({ success: false, online: false, error: 'Укажите пароль RCON' });
  }

  try {
    const result = await queryRconServer({
      host,
      port,
      password,
      tpsCommand: tpsCmd,
      timeoutMs: 4000,
    });
    const players = await attachPlayerSkins(db, result.players);

    return res.json({
      success: true,
      online: true,
      playersOnline: result.playersOnline,
      maxPlayers: result.maxPlayers,
      tps: result.tps,
      mspt: result.mspt,
      players,
      detectedTpsCommand: result.detectedTpsCommand,
    });
  } catch (err) {
    return res.json({
      success: false,
      online: false,
      error: err.message || 'Не удалось подключиться к RCON',
    });
  }
}));

module.exports = router;
