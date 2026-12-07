const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../db');
const { requireAdmin } = require('../middleware/auth');
const asyncHandler = require('../utils/asyncHandler');
const { queryRconServer } = require('../utils/rcon');

const router = express.Router();

const CACHE_TTL_MS = 15_000;
const REFRESH_COOLDOWN_MS = 3_000;
const MOD_SNAPSHOT_TTL_MS = 45_000;

// In-memory cache & single-flight state keyed by packId
const statusCache = new Map(); // packId -> { data, fetchedAt }
const inFlight = new Map(); // packId -> Promise<object>
const detectedTpsCommands = new Map(); // packId -> string
const modSnapshots = new Map(); // packId -> { playersOnline, maxPlayers, tps, mspt, players, receivedAt }

function normalizeMode(mode) {
  return String(mode || '').trim().toLowerCase() === 'mod' ? 'mod' : 'rcon';
}

function tokensEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const bufA = Buffer.from(provided, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractModToken(req) {
  const authHeader = req.headers && req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      return match[1].trim();
    }
  }
  const serverTokenHeader = req.headers && req.headers['x-server-token'];
  if (typeof serverTokenHeader === 'string' && serverTokenHeader.trim()) {
    return serverTokenHeader.trim();
  }
  return '';
}

function extractPlayerNames(players) {
  if (!Array.isArray(players)) return [];
  const names = [];
  for (const item of players) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) names.push(trimmed);
    } else if (item && typeof item === 'object' && typeof item.name === 'string') {
      const trimmed = item.name.trim();
      if (trimmed) names.push(trimmed);
    }
  }
  return names;
}

function invalidatePackCache(packId, { clearModSnapshot = false } = {}) {
  statusCache.delete(packId);
  inFlight.delete(packId);
  detectedTpsCommands.delete(packId);
  if (clearModSnapshot) {
    modSnapshots.delete(packId);
  }
}

function sanitizeSkinUrl(rawSkinUrl) {
  const rawUrl = typeof rawSkinUrl === 'string' ? rawSkinUrl.trim() : '';
  return rawUrl && !rawUrl.includes('textures.minecraft.net') ? rawUrl : null;
}

/**
 * Enrich an array of Minecraft usernames with local id and skinUrl from SQLite `users` table.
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
    `SELECT id, username, skin_url FROM users WHERE LOWER(username) IN (${placeholders})`,
    lowerUnique
  );

  const userMap = new Map();
  for (const row of rows) {
    if (!row || !row.username) continue;
    const parsedId = typeof row.id === 'number' ? row.id : Number(row.id);
    userMap.set(row.username.toLowerCase(), {
      id: Number.isFinite(parsedId) ? parsedId : null,
      skinUrl: sanitizeSkinUrl(row.skin_url),
    });
  }

  return normalized.map((name) => {
    const info = userMap.get(name.toLowerCase());
    return {
      id: info ? info.id : null,
      name,
      skinUrl: info ? info.skinUrl : null,
    };
  });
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
      mode: 'rcon',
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
      mode: 'rcon',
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

// 0. POST /api/server-status/report (Server Mod Push endpoint)
router.post('/server-status/report', asyncHandler(async (req, res) => {
  const {
    packId,
    playersOnline,
    maxPlayers,
    tps,
    mspt,
    players,
  } = req.body || {};

  const cleanPackId = typeof packId === 'string' ? packId.trim() : '';
  if (!cleanPackId) {
    return res.status(400).json({ error: 'packId is required' });
  }

  const db = await getDb();
  const row = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [cleanPackId]);
  if (!row || Number(row.enabled) === 0 || normalizeMode(row.mode) !== 'mod') {
    return res.status(404).json({ error: 'Pack server is not configured in mod mode' });
  }

  const providedToken = extractModToken(req);
  const expectedToken = typeof row.mod_token === 'string' ? row.mod_token.trim() : '';
  if (!expectedToken || !tokensEqual(providedToken, expectedToken)) {
    return res.status(401).json({ error: 'Invalid server token' });
  }

  const playerNames = extractPlayerNames(players);
  const parsedOnline = Number(playersOnline);
  const parsedMax = Number(maxPlayers);
  const parsedTps = tps === null || tps === undefined || tps === '' ? NaN : Number(tps);
  const parsedMspt = mspt === null || mspt === undefined || mspt === '' ? NaN : Number(mspt);

  modSnapshots.set(cleanPackId, {
    playersOnline: Number.isFinite(parsedOnline) ? Math.max(0, Math.floor(parsedOnline)) : playerNames.length,
    maxPlayers: Number.isFinite(parsedMax) ? Math.max(0, Math.floor(parsedMax)) : 0,
    tps: Number.isFinite(parsedTps) ? Math.min(20, Math.max(0, Math.round(parsedTps * 100) / 100)) : null,
    mspt: Number.isFinite(parsedMspt) ? Math.max(0, Math.round(parsedMspt * 100) / 100) : null,
    players: playerNames,
    receivedAt: Date.now(),
  });

  return res.status(200).json({ ok: true });
}));

// 1. GET /api/server-status/:packId (public, mod push snapshot or RCON 15s TTL cache + single-flight)
router.get('/server-status/:packId', asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.json({ configured: false });
  }

  const db = await getDb();
  const row = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId]);
  if (!row || Number(row.enabled) === 0) {
    invalidatePackCache(packId, { clearModSnapshot: true });
    return res.json({ configured: false });
  }

  if (normalizeMode(row.mode) === 'mod') {
    const snapshot = modSnapshots.get(packId);
    if (snapshot && (Date.now() - snapshot.receivedAt) <= MOD_SNAPSHOT_TTL_MS) {
      const enrichedPlayers = await attachPlayerSkins(db, snapshot.players);
      return res.json({
        configured: true,
        online: true,
        mode: 'mod',
        publicAddress: row.public_address || '',
        playersOnline: snapshot.playersOnline,
        maxPlayers: snapshot.maxPlayers,
        tps: snapshot.tps,
        mspt: snapshot.mspt,
        players: enrichedPlayers,
        updatedAt: new Date(snapshot.receivedAt).toISOString(),
      });
    }

    return res.json({
      configured: true,
      online: false,
      mode: 'mod',
      publicAddress: row.public_address || '',
      playersOnline: 0,
      maxPlayers: 0,
      tps: null,
      mspt: null,
      players: [],
      updatedAt: new Date().toISOString(),
    });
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

// 1b. GET /api/pack-players?pack=<packName> (public)
router.get('/pack-players', asyncHandler(async (req, res) => {
  const packName = typeof req.query.pack === 'string' ? req.query.pack.trim() : '';
  if (!packName) {
    return res.json({ players: [] });
  }

  const db = await getDb();
  const rows = await db.all(
    `SELECT id, username, skin_url
     FROM users
     WHERE current_activity = 'playing' AND LOWER(TRIM(current_game)) = LOWER(?)
     ORDER BY username COLLATE NOCASE ASC`,
    [packName]
  );

  const players = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.username)
    .map((row) => {
      const parsedId = typeof row.id === 'number' ? row.id : Number(row.id);
      return {
        id: Number.isFinite(parsedId) ? parsedId : null,
        name: row.username,
        skinUrl: sanitizeSkinUrl(row.skin_url),
      };
    });

  return res.json({ players });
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
      mode: 'rcon',
      publicAddress: '',
      rconHost: '',
      rconPort: 25575,
      hasPassword: false,
      tpsCommand: 'auto',
      modToken: '',
      hasModToken: false,
    });
  }

  const modTokenValue = typeof row.mod_token === 'string' ? row.mod_token : '';

  return res.json({
    configured: true,
    enabled: Number(row.enabled) !== 0,
    mode: normalizeMode(row.mode),
    publicAddress: row.public_address || '',
    rconHost: row.rcon_host || '',
    rconPort: Number(row.rcon_port) || 25575,
    hasPassword: Boolean(row.rcon_password && row.rcon_password.length > 0),
    tpsCommand: row.tps_command || 'auto',
    modToken: modTokenValue,
    hasModToken: Boolean(modTokenValue && modTokenValue.length > 0),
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
    mode,
    publicAddress,
    rconHost,
    rconPort,
    rconPassword,
    tpsCommand,
    modToken,
  } = req.body || {};

  const db = await getDb();
  const existing = await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId]);

  const isEnabled = enabled === undefined ? true : Boolean(enabled);
  const finalMode = mode !== undefined ? normalizeMode(mode) : normalizeMode(existing?.mode);
  const host = typeof rconHost === 'string'
    ? rconHost.trim()
    : (existing?.rcon_host || '');
  const port = rconPort === undefined || rconPort === '' || rconPort === null
    ? (Number(existing?.rcon_port) || 25575)
    : Number(rconPort);
  const pubAddr = typeof publicAddress === 'string' ? publicAddress.trim() : '';
  const tpsCmd = (typeof tpsCommand === 'string' ? tpsCommand.trim() : '') || (existing?.tps_command || 'auto');
  const pwdInput = typeof rconPassword === 'string' ? rconPassword : '';
  const modTokenInput = typeof modToken === 'string' ? modToken.trim() : '';

  let finalPassword = '';
  if (pwdInput.length > 0) {
    finalPassword = pwdInput;
  } else if (existing && existing.rcon_password) {
    finalPassword = existing.rcon_password;
  }

  let finalPort = 25575;
  if (finalMode === 'rcon') {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return res.status(400).json({ error: 'Некорректный RCON порт (допустимо от 1 до 65535)' });
    }
    finalPort = port;
    if (isEnabled && !host) {
      return res.status(400).json({ error: 'Укажите RCON хост сервера' });
    }
    if (isEnabled && !finalPassword) {
      return res.status(400).json({ error: 'Укажите пароль RCON для включения мониторинга сервера' });
    }
  } else {
    finalPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 25575;
  }

  let finalModToken = '';
  if (modTokenInput.length > 0) {
    finalModToken = modTokenInput;
  } else if (existing && existing.mod_token) {
    finalModToken = existing.mod_token;
  } else if (finalMode === 'mod') {
    finalModToken = crypto.randomBytes(16).toString('hex');
  }

  await db.run(
    `INSERT INTO pack_servers (pack_id, enabled, mode, public_address, rcon_host, rcon_port, rcon_password, tps_command, mod_token, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(pack_id) DO UPDATE SET
       enabled = excluded.enabled,
       mode = excluded.mode,
       public_address = excluded.public_address,
       rcon_host = excluded.rcon_host,
       rcon_port = excluded.rcon_port,
       rcon_password = excluded.rcon_password,
       tps_command = excluded.tps_command,
       mod_token = excluded.mod_token,
       updated_at = CURRENT_TIMESTAMP`,
    [packId, isEnabled ? 1 : 0, finalMode, pubAddr, host, finalPort, finalPassword, tpsCmd, finalModToken]
  );

  const tokenChanged = Boolean(existing && existing.mod_token && existing.mod_token !== finalModToken);
  invalidatePackCache(packId, {
    clearModSnapshot: !isEnabled || finalMode !== 'mod' || tokenChanged,
  });

  return res.json({ success: true, modToken: finalModToken });
}));

// 4. DELETE /api/admin/pack-servers/:packId (requireAdmin)
router.delete('/admin/pack-servers/:packId', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  if (!packId) {
    return res.status(400).json({ error: 'Не указан идентификатор сборки' });
  }

  const db = await getDb();
  await db.run('DELETE FROM pack_servers WHERE pack_id = ?', [packId]);
  invalidatePackCache(packId, { clearModSnapshot: true });

  return res.json({ success: true });
}));

// 5. POST /api/admin/pack-servers/:packId/test (requireAdmin)
router.post('/admin/pack-servers/:packId/test', requireAdmin, asyncHandler(async (req, res) => {
  const packId = String(req.params.packId || '').trim();
  const {
    mode,
    rconHost,
    rconPort,
    rconPassword,
    tpsCommand,
  } = req.body || {};

  const db = await getDb();
  const existing = packId
    ? await db.get('SELECT * FROM pack_servers WHERE pack_id = ?', [packId])
    : null;

  const effectiveMode = mode !== undefined ? normalizeMode(mode) : normalizeMode(existing?.mode);

  if (effectiveMode === 'mod') {
    const snapshot = packId ? modSnapshots.get(packId) : null;
    if (snapshot && (Date.now() - snapshot.receivedAt) <= MOD_SNAPSHOT_TTL_MS) {
      const players = await attachPlayerSkins(db, snapshot.players);
      return res.json({
        success: true,
        online: true,
        playersOnline: snapshot.playersOnline,
        maxPlayers: snapshot.maxPlayers,
        tps: snapshot.tps,
        mspt: snapshot.mspt,
        players,
      });
    }

    return res.json({
      success: false,
      online: false,
      error: 'Данные от серверного мода ещё не поступали (установите DivStatus .jar в папку mods сервера и перезапустите сервер)',
    });
  }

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

router._modSnapshots = modSnapshots;
router._helpers = {
  MOD_SNAPSHOT_TTL_MS,
  normalizeMode,
  tokensEqual,
  extractModToken,
  extractPlayerNames,
};

module.exports = router;
