const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { getDb } = require('../db');
const { JWT_SECRET, R2_MODS_BUCKET, R2_MODS_PUBLIC_URL, getR2ModsClient } = require('../config');
const { requireAdmin } = require('../middleware/auth');
const { syncLuckPermsUser, syncLuckPermsGroup } = require('../luckperms');
const asyncHandler = require('../utils/asyncHandler');
const router = express.Router();

const uploadR2Memory = multer({ storage: multer.memoryStorage(), limits: { fileSize: 500 * 1024 * 1024 } });

// Helper: stream to buffer
async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// GET /api/users - List users for logged in users
router.get('/api/users', asyncHandler(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).send();
  const token = authHeader.split(' ')[1];
  try {
    jwt.verify(token, JWT_SECRET);
    const db = await getDb();
    const users = await db.all(`
      SELECT id, username, uuid, skin_url, cape_url, is_admin, badge, bio,
             profile_bg_type, profile_bg_value, skin_model, avatar_type, avatar_url,
             status_emoji, status_text, avatar_border_color, current_activity, current_game
      FROM users
    `);

    res.json(users);
  } catch (err) {
    res.status(401).send();
  }
}));

// GET /api/admin/users
router.get('/api/admin/users', asyncHandler(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).send();
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = await getDb();
    const currentUser = await db.get('SELECT is_admin FROM users WHERE id = ?', [decoded.id]);
    if (!currentUser || !currentUser.is_admin) return res.status(403).json({ error: 'Not an admin' });
    
    const users = await db.all('SELECT id, username, uuid, skin_url, cape_url, is_admin, badge FROM users');
    res.json(users);
  } catch (err) {
    res.status(401).send();
  }
}));

// DELETE /api/admin/users/:id
router.delete('/api/admin/users/:id', asyncHandler(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).send();
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = await getDb();
    const currentUser = await db.get('SELECT is_admin FROM users WHERE id = ?', [decoded.id]);
    if (!currentUser || !currentUser.is_admin) return res.status(403).json({ error: 'Not an admin' });
    
    if (parseInt(req.params.id) === decoded.id) {
      return res.status(400).json({ error: 'Cannot delete yourself' });
    }
    await db.run('DELETE FROM users WHERE id = ?', [req.params.id]);
    res.json({ message: 'User deleted' });
  } catch (err) {
    res.status(401).send();
  }
}));

// PUT /api/admin/users/:id
router.put('/api/admin/users/:id', asyncHandler(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).send();
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = await getDb();
    const currentUser = await db.get('SELECT is_admin FROM users WHERE id = ?', [decoded.id]);
    if (!currentUser || !currentUser.is_admin) return res.status(403).json({ error: 'Not an admin' });

    const { is_admin, badge, bio } = req.body;
    
    if (parseInt(req.params.id) === decoded.id && is_admin !== undefined && parseInt(is_admin) === 0) {
      return res.status(400).json({ error: 'Cannot demote yourself' });
    }

    const updates = [];
    const params = [];
    if (is_admin !== undefined) {
      updates.push('is_admin = ?');
      params.push(is_admin ? 1 : 0);
    }
    if (badge !== undefined) {
      updates.push('badge = ?');
      params.push(badge === '' || badge === null ? null : badge);
    }
    if (bio !== undefined) {
      updates.push('bio = ?');
      params.push(bio === '' || bio === null ? null : bio);
    }

    if (updates.length > 0) {
      params.push(req.params.id);
      await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);

      if (badge !== undefined) {
        const updatedUser = await db.get('SELECT username, uuid, badge FROM users WHERE id = ?', [req.params.id]);
        if (updatedUser) {
          await syncLuckPermsUser(updatedUser.uuid, updatedUser.username, updatedUser.badge);
        }
      }
    }

    res.json({ message: 'User updated successfully' });
  } catch (err) {
    console.error('Error updating user in admin panel:', err);
    res.status(401).send();
  }
}));

// POST /api/admin/promote/:id
router.post('/api/admin/promote/:id', asyncHandler(async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).send();
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const db = await getDb();
    const currentUser = await db.get('SELECT is_admin FROM users WHERE id = ?', [decoded.id]);
    if (!currentUser || !currentUser.is_admin) return res.status(403).json({ error: 'Not an admin' });
    
    await db.run('UPDATE users SET is_admin = 1 WHERE id = ?', [req.params.id]);
    res.json({ message: 'User promoted to admin' });
  } catch (err) {
    res.status(401).send();
  }
}));

// --- Badges Admin Routes ---

// POST /api/admin/badges
router.post('/api/admin/badges', requireAdmin, asyncHandler(async (req, res) => {
  const { code, text, gradient_start, gradient_end, border_color, lp_group, lp_prefix, lp_priority } = req.body;
  if (!code || !text || !gradient_start || !gradient_end || !border_color) {
    return res.status(400).json({ error: 'MissingRequiredFields', errorMessage: 'Missing required badge fields' });
  }
  const cleanCode = code.toUpperCase().trim();
  const db = await getDb();
  try {
    const result = await db.run(
      `INSERT INTO badges (code, text, gradient_start, gradient_end, border_color, lp_group, lp_prefix, lp_priority)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [cleanCode, text.trim(), gradient_start.trim(), gradient_end.trim(), border_color.trim(), lp_group ? lp_group.trim() : null, lp_prefix ? lp_prefix.trim() : null, lp_priority ? parseInt(lp_priority, 10) : 80]
    );
    
    if (lp_group) {
      await syncLuckPermsGroup(lp_group, lp_prefix, lp_priority);
    }
    
    const newBadge = await db.get('SELECT * FROM badges WHERE id = ?', [result.lastID]);
    res.status(201).json(newBadge);
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: 'BadgeExists', errorMessage: 'A badge with this code already exists' });
    }
    throw err;
  }
}));

// PUT /api/admin/badges/:id
router.put('/api/admin/badges/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { code, text, gradient_start, gradient_end, border_color, lp_group, lp_prefix, lp_priority } = req.body;
  if (!code || !text || !gradient_start || !gradient_end || !border_color) {
    return res.status(400).json({ error: 'MissingRequiredFields', errorMessage: 'Missing required badge fields' });
  }
  const cleanCode = code.toUpperCase().trim();
  const db = await getDb();
  
  const oldBadge = await db.get('SELECT code, lp_group FROM badges WHERE id = ?', [req.params.id]);
  if (!oldBadge) {
    return res.status(404).json({ error: 'BadgeNotFound', errorMessage: 'Badge not found' });
  }
  
  try {
    await db.run(
      `UPDATE badges 
       SET code = ?, text = ?, gradient_start = ?, gradient_end = ?, border_color = ?, lp_group = ?, lp_prefix = ?, lp_priority = ?
       WHERE id = ?`,
      [cleanCode, text.trim(), gradient_start.trim(), gradient_end.trim(), border_color.trim(), lp_group ? lp_group.trim() : null, lp_prefix ? lp_prefix.trim() : null, lp_priority ? parseInt(lp_priority, 10) : 80, req.params.id]
    );
    
    if (oldBadge.code !== cleanCode) {
      await db.run('UPDATE users SET badge = ? WHERE UPPER(badge) = ?', [cleanCode, oldBadge.code]);
    }
    
    if (lp_group) {
      await syncLuckPermsGroup(lp_group, lp_prefix, lp_priority);
    }
    
    const updatedBadge = await db.get('SELECT * FROM badges WHERE id = ?', [req.params.id]);
    res.json(updatedBadge);
  } catch (err) {
    if (err.message.includes('UNIQUE')) {
      return res.status(400).json({ error: 'BadgeExists', errorMessage: 'A badge with this code already exists' });
    }
    throw err;
  }
}));

// DELETE /api/admin/badges/:id
router.delete('/api/admin/badges/:id', requireAdmin, asyncHandler(async (req, res) => {
  const db = await getDb();
  const badge = await db.get('SELECT code FROM badges WHERE id = ?', [req.params.id]);
  if (!badge) {
    return res.status(404).json({ error: 'BadgeNotFound', errorMessage: 'Badge not found' });
  }
  
  const usersToSync = await db.all('SELECT username, uuid FROM users WHERE UPPER(badge) = ?', [badge.code]);
  await db.run('UPDATE users SET badge = NULL WHERE UPPER(badge) = ?', [badge.code]);
  await db.run('DELETE FROM badges WHERE id = ?', [req.params.id]);
  
  for (const u of usersToSync) {
    await syncLuckPermsUser(u.uuid, u.username, null);
  }
  
  res.json({ message: 'Badge deleted successfully and users updated' });
}));

// --- Admin R2 Routes ---

const R2_PUBLIC_BASE = R2_MODS_PUBLIC_URL.replace(/\/+$/, '');
const R2_SINGLE_PUT_THRESHOLD = 5 * 1024 * 1024; // 5 MB

function isRetryableR2Error(err) {
  if (!err) return false;
  const status = err.$metadata?.httpStatusCode || err.statusCode || err.status;
  if (status === 404 || status === 400 || status === 401 || status === 403) return false;
  if (status >= 500 || status === 429 || status === 408) return true;
  const name = String(err.name || err.Code || err.code || '');
  if (/InternalServerError|InternalError|ServiceUnavailable|SlowDown|RequestTimeout|TimeoutError|NetworkingError|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN/i.test(name)) {
    return true;
  }
  const msg = String(err.message || '');
  if (/InternalServerError|Internal Server Error|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|temporarily unavailable/i.test(msg)) {
    return true;
  }
  return false;
}

async function withR2Retry(fn, { label = 'R2', retries = 3, baseDelayMs = 400 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !isRetryableR2Error(err)) {
        throw err;
      }
      const delay = Math.round(baseDelayMs * Math.pow(2, attempt) + Math.random() * 150);
      console.warn(`[${label}] Transient R2 error (attempt ${attempt + 1}/${retries + 1}): ${err.name || 'Error'} (HTTP ${err.$metadata?.httpStatusCode || 'n/a'}) - ${err.message}. Retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function sendR2Error(res, label, key, err) {
  const status = err.$metadata?.httpStatusCode;
  const httpStatus = (Number.isInteger(status) && status >= 400 && status < 600) ? status : 500;
  const detail = `${err.name || 'R2Error'}${status ? ` (HTTP ${status})` : ''}: ${err.message || 'Unknown R2 error'}`;
  console.error(`[${label}] failed for key="${key}": ${detail}`);
  return res.status(httpStatus).json({
    error: err.name || 'R2Error',
    message: `[${label}] ${detail}`,
    errorMessage: `[${label}] ${detail}`,
    key
  });
}

// Helper: safely extract R2 object key from explicit `key` or public `url`
function resolveR2Key({ key, url }) {
  let rawKey = '';
  if (typeof key === 'string' && key.trim()) {
    rawKey = key.trim();
  } else if (typeof url === 'string' && url.trim()) {
    let parsed;
    try {
      parsed = new URL(url.trim());
    } catch {
      return { error: 'Invalid url parameter' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { error: 'URL must use http or https protocol' };
    }
    try {
      rawKey = decodeURIComponent(parsed.pathname);
    } catch {
      return { error: 'Malformed URL pathname' };
    }
  } else {
    return { error: 'Missing key or url parameter' };
  }

  rawKey = rawKey.replace(/^\/+/, '');
  if (!rawKey) {
    return { error: 'Resolved R2 key is empty' };
  }
  if (rawKey.includes('\0') || rawKey.includes('\\')) {
    return { error: 'Invalid characters in R2 key' };
  }
  const segments = rawKey.split('/');
  if (segments.some(seg => seg === '..' || seg === '.')) {
    return { error: 'Path traversal is not allowed in R2 key' };
  }

  return { key: rawKey };
}

// Helper: validate files.json manifest structure and entries
function validateFilesManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return 'Manifest must be a JSON object';
  }
  if (!Array.isArray(manifest.files)) {
    return 'Manifest must contain a "files" array';
  }
  for (let i = 0; i < manifest.files.length; i++) {
    const entry = manifest.files[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `files[${i}] must be an object`;
    }
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      return `files[${i}].path must be a non-empty string`;
    }
    const p = entry.path;
    if (p.includes('\0') || p.startsWith('/') || p.startsWith('\\') || /^[a-zA-Z]:/.test(p)) {
      return `files[${i}].path must be a relative path without leading slash or drive letter`;
    }
    if (p.split(/[/\\]/).some(seg => seg === '..')) {
      return `files[${i}].path must not contain path traversal ("..")`;
    }
    if (typeof entry.url !== 'string' || !entry.url.trim()) {
      return `files[${i}].url must be a non-empty string`;
    }
  }
  return null;
}

// GET /api/admin/r2/list
router.get('/api/admin/r2/list', requireAdmin, asyncHandler(async (req, res) => {
  const { prefix = '', recursive } = req.query;
  const isRecursive = recursive === 'true' || recursive === '1';
  console.log(`[R2 list] bucket=${R2_MODS_BUCKET} prefix="${prefix}" recursive=${isRecursive}`);
  const s3 = getR2ModsClient();

  const allContents = [];
  const allCommonPrefixes = [];
  let continuationToken;

  do {
    const params = {
      Bucket: R2_MODS_BUCKET,
      Prefix: prefix
    };
    if (!isRecursive) {
      params.Delimiter = '/';
    }
    if (continuationToken) {
      params.ContinuationToken = continuationToken;
    }
    const data = await withR2Retry(
      () => s3.send(new ListObjectsV2Command(params)),
      { label: `R2 list ${prefix}`, retries: 3 }
    );
    if (data.Contents) allContents.push(...data.Contents);
    if (data.CommonPrefixes) allCommonPrefixes.push(...data.CommonPrefixes);
    continuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (continuationToken);

  console.log(`[R2 list] Contents=${allContents.length} Prefixes=${allCommonPrefixes.length}`);
  const files = allContents
    .filter(obj => obj.Key !== prefix && !obj.Key.endsWith('/'))
    .map(obj => ({
      key: obj.Key,
      name: obj.Key.startsWith(prefix) ? obj.Key.slice(prefix.length) : obj.Key,
      size: obj.Size,
      lastModified: obj.LastModified,
      url: `${R2_PUBLIC_BASE}/${obj.Key}`
    }));

  const seenFolders = new Set();
  const folders = [];
  for (const cp of allCommonPrefixes) {
    if (!cp.Prefix || seenFolders.has(cp.Prefix)) continue;
    seenFolders.add(cp.Prefix);
    const rel = cp.Prefix.startsWith(prefix) ? cp.Prefix.slice(prefix.length) : cp.Prefix;
    folders.push({
      key: cp.Prefix,
      name: rel.replace(/\/$/, ''),
      isFolder: true
    });
  }

  res.json({ success: true, files, folders, prefix });
}));

// POST /api/admin/r2/upload
router.post('/api/admin/r2/upload', requireAdmin, (req, res, next) => {
  uploadR2Memory.single('file')(req, res, (err) => {
    if (err) return next(err);
    next();
  });
}, asyncHandler(async (req, res) => {
  const resolved = resolveR2Key({ key: req.query.key });
  if (resolved.error) return res.status(400).json({ error: 'InvalidKey', message: resolved.error, errorMessage: resolved.error });
  if (!req.file) return res.status(400).json({ error: 'NoFile', message: 'No file provided', errorMessage: 'No file provided' });

  const r2Key = resolved.key;
  const buffer = req.file.buffer;
  const contentType = req.file.mimetype || 'application/octet-stream';
  console.log(`[R2 upload] bucket=${R2_MODS_BUCKET} key="${r2Key}" size=${buffer.length} contentType="${contentType}"`);
  const s3 = getR2ModsClient();

  try {
    await withR2Retry(async () => {
      if (buffer.length <= R2_SINGLE_PUT_THRESHOLD) {
        await s3.send(new PutObjectCommand({
          Bucket: R2_MODS_BUCKET,
          Key: r2Key,
          Body: buffer,
          ContentLength: buffer.length,
          ContentType: contentType
        }));
      } else {
        const upload = new Upload({
          client: s3,
          params: {
            Bucket: R2_MODS_BUCKET,
            Key: r2Key,
            Body: buffer,
            ContentType: contentType
          },
          queueSize: 4,
          partSize: 10 * 1024 * 1024,
          leavePartsOnError: false
        });
        await upload.done();
      }
    }, { label: `R2 upload ${r2Key}`, retries: 3 });

    res.json({ success: true, key: r2Key, url: `${R2_PUBLIC_BASE}/${r2Key}` });
  } catch (err) {
    return sendR2Error(res, 'R2 upload', r2Key, err);
  }
}));

// DELETE /api/admin/r2/delete
router.delete('/api/admin/r2/delete', requireAdmin, asyncHandler(async (req, res) => {
  const { key } = req.query;
  if (!key) return res.status(400).json({ error: 'Missing key query param' });
  console.log(`[R2 delete] bucket=${R2_MODS_BUCKET} key="${key}"`);
  const s3 = getR2ModsClient();
  await s3.send(new DeleteObjectCommand({ Bucket: R2_MODS_BUCKET, Key: key }));
  res.json({ success: true, key });
}));

// POST /api/admin/r2/delete-prefix
router.post('/api/admin/r2/delete-prefix', requireAdmin, asyncHandler(async (req, res) => {
  const { prefix, keys } = req.body || {};

  // Validate prefix: must be DivLauncher/<packId>/ and not a protected folder
  const rawPrefix = typeof prefix === 'string' ? prefix.trim() : '';
  const prefixMatch = rawPrefix.match(/^DivLauncher\/([a-z0-9_-]+)\/$/i);
  if (!prefixMatch) {
    return res.status(400).json({
      error: 'InvalidPrefix',
      message: 'Prefix must match DivLauncher/<packId>/'
    });
  }
  const packSegment = prefixMatch[1].toLowerCase();
  if (packSegment === 'updates' || packSegment === 'packs') {
    return res.status(400).json({
      error: 'ProtectedPrefix',
      message: `Deleting protected prefix "${rawPrefix}" is not allowed`
    });
  }

  // Validate optional extra keys
  if (keys !== undefined && !Array.isArray(keys)) {
    return res.status(400).json({
      error: 'InvalidKeys',
      message: 'keys must be an array of strings'
    });
  }

  const validatedKeys = [];
  for (const rawKey of (keys || [])) {
    const resolved = resolveR2Key({ key: rawKey });
    if (resolved.error) {
      return res.status(400).json({
        error: 'InvalidKey',
        message: resolved.error
      });
    }
    if (resolved.key.toLowerCase() === 'divlauncher/modpacks.json') {
      return res.status(400).json({
        error: 'ProtectedKey',
        message: 'Deleting DivLauncher/modpacks.json is not allowed'
      });
    }
    validatedKeys.push(resolved.key);
  }

  const s3 = getR2ModsClient();
  const keySet = new Set();
  let continuationToken;

  do {
    const params = {
      Bucket: R2_MODS_BUCKET,
      Prefix: rawPrefix
    };
    if (continuationToken) {
      params.ContinuationToken = continuationToken;
    }
    const data = await withR2Retry(
      () => s3.send(new ListObjectsV2Command(params)),
      { label: `R2 delete-prefix list ${rawPrefix}`, retries: 3 }
    );
    if (data.Contents) {
      for (const obj of data.Contents) {
        if (obj.Key && obj.Key.toLowerCase() !== 'divlauncher/modpacks.json') {
          keySet.add(obj.Key);
        }
      }
    }
    continuationToken = data.IsTruncated ? data.NextContinuationToken : undefined;
  } while (continuationToken);

  for (const k of validatedKeys) {
    if (k.toLowerCase() !== 'divlauncher/modpacks.json') {
      keySet.add(k);
    }
  }

  const allKeys = Array.from(keySet);
  let deletedCount = 0;

  for (let i = 0; i < allKeys.length; i += 1000) {
    const chunk = allKeys.slice(i, i + 1000);
    const result = await withR2Retry(
      () => s3.send(new DeleteObjectsCommand({
        Bucket: R2_MODS_BUCKET,
        Delete: {
          Objects: chunk.map(Key => ({ Key })),
          Quiet: true
        }
      })),
      { label: `R2 delete-prefix batch ${rawPrefix}`, retries: 3 }
    );
    const errorCount = Array.isArray(result.Errors) ? result.Errors.length : 0;
    if (errorCount > 0) {
      console.error('[R2 delete-prefix] DeleteObjectsCommand errors:', result.Errors);
    }
    deletedCount += chunk.length - errorCount;
  }

  console.log(`[R2 delete-prefix] bucket=${R2_MODS_BUCKET} prefix="${rawPrefix}" extraKeys=${validatedKeys.length} total=${allKeys.length} deleted=${deletedCount}`);
  res.json({ success: true, deletedCount });
}));

// GET /api/admin/r2/mods-json
router.get('/api/admin/r2/mods-json', requireAdmin, asyncHandler(async (req, res) => {
  const resolved = resolveR2Key({ key: req.query.key });
  if (resolved.error) return res.status(400).json({ error: 'InvalidKey', message: resolved.error, errorMessage: resolved.error });
  const r2Key = resolved.key;
  console.log(`[R2 mods-json GET] bucket=${R2_MODS_BUCKET} key="${r2Key}"`);
  const s3 = getR2ModsClient();
  try {
    const buf = await withR2Retry(async () => {
      const data = await s3.send(new GetObjectCommand({ Bucket: R2_MODS_BUCKET, Key: r2Key }));
      return await streamToBuffer(data.Body);
    }, { label: `R2 mods-json GET ${r2Key}`, retries: 3 });
    console.log(`[R2 mods-json GET] success, bytes=${buf.length}`);
    res.setHeader('Content-Type', 'application/json');
    res.send(buf);
  } catch (err) {
    console.error(`[R2 mods-json GET] error: ${err.name} - ${err.message}`);
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      res.set('X-R2-Not-Found', '1');
      res.json([]);
    } else {
      return sendR2Error(res, 'R2 mods-json GET', r2Key, err);
    }
  }
}));

// PUT /api/admin/r2/mods-json
router.put('/api/admin/r2/mods-json', requireAdmin, asyncHandler(async (req, res) => {
  const resolved = resolveR2Key({ key: req.query.key });
  if (resolved.error) return res.status(400).json({ error: 'InvalidKey', message: resolved.error, errorMessage: resolved.error });
  const r2Key = resolved.key;
  const content = typeof req.body === 'string' ? req.body : JSON.stringify(req.body, null, 2);
  const buf = Buffer.from(content, 'utf8');
  console.log(`[R2 mods-json PUT] bucket=${R2_MODS_BUCKET} key="${r2Key}" bytes=${buf.length}`);
  const s3 = getR2ModsClient();
  try {
    await withR2Retry(() => s3.send(new PutObjectCommand({
      Bucket: R2_MODS_BUCKET,
      Key: r2Key,
      Body: buf,
      ContentLength: buf.length,
      ContentType: 'application/json'
    })), { label: `R2 mods-json PUT ${r2Key}`, retries: 3 });
    res.json({ success: true, key: r2Key, url: `${R2_PUBLIC_BASE}/${r2Key}` });
  } catch (err) {
    return sendR2Error(res, 'R2 mods-json PUT', r2Key, err);
  }
}));

// GET /api/admin/r2/files-manifest
router.get('/api/admin/r2/files-manifest', requireAdmin, asyncHandler(async (req, res) => {
  const resolved = resolveR2Key({ key: req.query.key, url: req.query.url });
  if (resolved.error) {
    return res.status(400).json({ error: 'InvalidKey', message: resolved.error, errorMessage: resolved.error });
  }
  const r2Key = resolved.key;
  console.log(`[R2 files-manifest GET] bucket=${R2_MODS_BUCKET} key="${r2Key}"`);
  const s3 = getR2ModsClient();
  try {
    const buf = await withR2Retry(async () => {
      const data = await s3.send(new GetObjectCommand({ Bucket: R2_MODS_BUCKET, Key: r2Key }));
      return await streamToBuffer(data.Body);
    }, { label: `R2 files-manifest GET ${r2Key}`, retries: 3 });
    console.log(`[R2 files-manifest GET] success, bytes=${buf.length}`);
    let manifest;
    try {
      manifest = JSON.parse(buf.toString('utf8'));
    } catch (parseErr) {
      return res.status(422).json({ error: 'InvalidManifestJson', message: `Failed to parse manifest JSON: ${parseErr.message}` });
    }
    res.json({ success: true, manifest });
  } catch (err) {
    console.error(`[R2 files-manifest GET] error: ${err.name} - ${err.message}`);
    if (err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      res.json({ success: true, manifest: { version: 1, files: [] }, notFound: true });
    } else {
      return sendR2Error(res, 'R2 files-manifest GET', r2Key, err);
    }
  }
}));

// PUT /api/admin/r2/files-manifest
router.put('/api/admin/r2/files-manifest', requireAdmin, asyncHandler(async (req, res) => {
  const { key: bodyKey, url: bodyUrl, manifest } = req.body || {};
  const resolved = resolveR2Key({
    key: bodyKey !== undefined ? bodyKey : req.query.key,
    url: bodyUrl !== undefined ? bodyUrl : req.query.url
  });
  if (resolved.error) {
    return res.status(400).json({ error: 'InvalidKey', message: resolved.error, errorMessage: resolved.error });
  }
  const r2Key = resolved.key;

  const validationError = validateFilesManifest(manifest);
  if (validationError) {
    return res.status(400).json({ error: 'InvalidManifest', message: validationError, errorMessage: validationError });
  }

  const content = JSON.stringify(manifest, null, 2);
  const buf = Buffer.from(content, 'utf8');
  console.log(`[R2 files-manifest PUT] bucket=${R2_MODS_BUCKET} key="${r2Key}" files=${manifest.files.length} bytes=${buf.length}`);
  const s3 = getR2ModsClient();
  try {
    await withR2Retry(() => s3.send(new PutObjectCommand({
      Bucket: R2_MODS_BUCKET,
      Key: r2Key,
      Body: buf,
      ContentLength: buf.length,
      ContentType: 'application/json'
    })), { label: `R2 files-manifest PUT ${r2Key}`, retries: 3 });
    res.json({ success: true, key: r2Key, url: `${R2_PUBLIC_BASE}/${r2Key}` });
  } catch (err) {
    return sendR2Error(res, 'R2 files-manifest PUT', r2Key, err);
  }
}));

// Helper: check if an object exists on R2 using HeadObjectCommand
async function r2ObjectExists(s3, key) {
  try {
    await withR2Retry(
      () => s3.send(new HeadObjectCommand({ Bucket: R2_MODS_BUCKET, Key: key })),
      { label: `R2 head ${key}`, retries: 3 }
    );
    return true;
  } catch (err) {
    if (err.name === 'NotFound' || err.name === 'NoSuchKey' || err.$metadata?.httpStatusCode === 404) {
      return false;
    }
    throw err;
  }
}

// Helper: check whether a URL belongs to our R2 public origin (non-URLs are treated as local R2 keys)
function isExternalManifestUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsedUrl = new URL(trimmed);
    const r2Base = new URL(R2_PUBLIC_BASE);
    return parsedUrl.origin.toLowerCase() !== r2Base.origin.toLowerCase();
  } catch {
    return false;
  }
}

// POST /api/admin/r2/ensure-pack-manifests
router.post('/api/admin/r2/ensure-pack-manifests', requireAdmin, asyncHandler(async (req, res) => {
  const { packId, modsJsonUrl, filesManifestUrl } = req.body || {};
  const cleanId = typeof packId === 'string'
    ? packId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
    : '';

  const s3 = getR2ModsClient();
  const created = { modsJson: false, filesJson: false };
  const skipped = { modsJson: false, filesJson: false };

  // 1. Ensure mods.json
  const rawModsTarget = (typeof modsJsonUrl === 'string' && modsJsonUrl.trim())
    ? modsJsonUrl.trim()
    : (cleanId ? `DivLauncher/${cleanId}/mods.json` : '');

  if (!rawModsTarget || isExternalManifestUrl(rawModsTarget)) {
    skipped.modsJson = true;
  } else {
    const resolvedMods = /^https?:\/\//i.test(rawModsTarget)
      ? resolveR2Key({ url: rawModsTarget })
      : resolveR2Key({ key: rawModsTarget });
    if (resolvedMods.error) {
      return res.status(400).json({ error: 'InvalidModsJsonKey', message: resolvedMods.error });
    }
    const exists = await r2ObjectExists(s3, resolvedMods.key);
    if (exists) {
      skipped.modsJson = true;
    } else {
      console.log(`[R2 ensure-pack-manifests] Creating missing mods.json at "${resolvedMods.key}"`);
      const modsBuf = Buffer.from(JSON.stringify([], null, 2), 'utf8');
      await withR2Retry(() => s3.send(new PutObjectCommand({
        Bucket: R2_MODS_BUCKET,
        Key: resolvedMods.key,
        Body: modsBuf,
        ContentLength: modsBuf.length,
        ContentType: 'application/json'
      })), { label: `R2 ensure mods.json ${resolvedMods.key}`, retries: 3 });
      created.modsJson = true;
    }
  }

  // 2. Ensure files.json (only when filesManifestUrl is provided)
  const rawFilesTarget = (typeof filesManifestUrl === 'string' && filesManifestUrl.trim())
    ? filesManifestUrl.trim()
    : '';

  if (!rawFilesTarget || isExternalManifestUrl(rawFilesTarget)) {
    skipped.filesJson = true;
  } else {
    const resolvedFiles = /^https?:\/\//i.test(rawFilesTarget)
      ? resolveR2Key({ url: rawFilesTarget })
      : resolveR2Key({ key: rawFilesTarget });
    if (resolvedFiles.error) {
      return res.status(400).json({ error: 'InvalidFilesManifestKey', message: resolvedFiles.error });
    }
    const exists = await r2ObjectExists(s3, resolvedFiles.key);
    if (exists) {
      skipped.filesJson = true;
    } else {
      console.log(`[R2 ensure-pack-manifests] Creating missing files.json at "${resolvedFiles.key}"`);
      const filesBuf = Buffer.from(JSON.stringify({ version: 1, files: [] }, null, 2), 'utf8');
      await withR2Retry(() => s3.send(new PutObjectCommand({
        Bucket: R2_MODS_BUCKET,
        Key: resolvedFiles.key,
        Body: filesBuf,
        ContentLength: filesBuf.length,
        ContentType: 'application/json'
      })), { label: `R2 ensure files.json ${resolvedFiles.key}`, retries: 3 });
      created.filesJson = true;
    }
  }

  res.json({ success: true, created, skipped });
}));

module.exports = router;
