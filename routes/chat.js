const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../db');
const { JWT_SECRET } = require('../config');
const asyncHandler = require('../utils/asyncHandler');
const router = express.Router();

// ─────────────────────────────────────────────
// Middleware: аутентификация по Bearer token
// ─────────────────────────────────────────────
function auth(req) {
  const header = req.headers.authorization || '';
  const token = header.split(' ')[1];
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch (_) {
    return null;
  }
}

// ─────────────────────────────────────────────
// POST /api/user/heartbeat
// Обновляет current_activity пользователя
// Body: { status: 'online'|'offline'|'playing', game?: string }
// ─────────────────────────────────────────────
router.post('/api/user/heartbeat', asyncHandler(async (req, res) => {
  const user = auth(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { status = 'online', game = null } = req.body;
  const allowed = ['online', 'offline', 'playing', 'launcher'];
  const activity = allowed.includes(status) ? status : 'online';

  const db = await getDb();
  await db.run(
    'UPDATE users SET current_activity = ?, current_game = ? WHERE id = ?',
    [activity, activity === 'offline' ? null : (game || null), user.id]
  );
  res.json({ ok: true, activity });
}));

// GET /api/chat/users — список пользователей для мессенджера
router.get('/api/chat/users', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  const db = await getDb();
  const users = await db.all(`
    SELECT id, username, uuid, avatar_url, avatar_type, current_activity, status_emoji, status_text
    FROM users
    ORDER BY username ASC
  `);
  res.json(users);
}));

// ─────────────────────────────────────────────
// CHAT ROUTES
// ─────────────────────────────────────────────

// Инициализация таблиц чата (вызывается при первом запросе)
let chatTablesReady = false;
async function ensureChatTables() {
  if (chatTablesReady) return;
  const db = await getDb();

  // Диалоги: direct (между двумя) или group
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'direct',
      name TEXT,
      avatar TEXT,
      created_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Участники диалога
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chat_members (
      conversation_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      joined_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (conversation_id, user_id)
    )
  `);

  // Сообщения
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL,
      sender_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      read_by TEXT DEFAULT '[]'
    )
  `);

  chatTablesReady = true;
}

// GET /api/chat/conversations — список диалогов текущего пользователя
router.get('/api/chat/conversations', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();

  const rows = await db.all(`
    SELECT 
      c.id, c.type, c.name, c.avatar, c.updated_at,
      m.content AS last_message,
      m.sent_at AS last_message_at,
      u.username AS last_sender
    FROM chat_conversations c
    JOIN chat_members cm ON cm.conversation_id = c.id AND cm.user_id = ?
    LEFT JOIN chat_messages m ON m.id = (
      SELECT id FROM chat_messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1
    )
    LEFT JOIN users u ON u.id = m.sender_id
    ORDER BY COALESCE(m.sent_at, c.created_at) DESC
  `, [me.id]);

  // Для direct — добавляем данные собеседника
  const result = [];
  for (const row of rows) {
    if (row.type === 'direct') {
      const other = await db.get(`
        SELECT u.id, u.username, u.avatar_url, u.avatar_type, u.current_activity, u.status_emoji, u.status_text
        FROM chat_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id = ? AND cm.user_id != ?
      `, [row.id, me.id]);
      result.push({ ...row, other });
    } else {
      // Для группы — участники
      const members = await db.all(`
        SELECT u.id, u.username, u.avatar_url, u.avatar_type
        FROM chat_members cm JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id = ?
      `, [row.id]);
      result.push({ ...row, members });
    }
  }
  res.json(result);
}));

// GET /api/chat/unread-count — количество непрочитанных сообщений
router.get('/api/chat/unread-count', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();

  const result = await db.get(`
    SELECT COUNT(*) AS count
    FROM chat_messages m
    JOIN chat_members cm ON cm.conversation_id = m.conversation_id AND cm.user_id = ?
    WHERE m.sender_id != ? AND (m.read_by IS NULL OR m.read_by NOT LIKE ?)
  `, [me.id, me.id, `%${me.id}%`]);

  res.json({ unread: result ? result.count : 0 });
}));

// GET /api/chat/messages/:conversationId — сообщения диалога
router.get('/api/chat/messages/:conversationId', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { conversationId } = req.params;

  // Маркируем как прочитанные
  try {
    await db.run(`
      UPDATE chat_messages 
      SET read_by = json_insert(read_by, '$[#]', ?)
      WHERE conversation_id = ? AND sender_id != ? AND (read_by IS NULL OR read_by NOT LIKE ?)
    `, [me.id, conversationId, me.id, `%${me.id}%`]);
  } catch (_) {}

  // Проверяем что пользователь является участником
  const member = await db.get(
    'SELECT 1 FROM chat_members WHERE conversation_id = ? AND user_id = ?',
    [conversationId, me.id]
  );
  if (!member) return res.status(403).json({ error: 'Forbidden' });

  const limit = parseInt(req.query.limit) || 50;
  const before = req.query.before; // ISO date for pagination

  let messages;
  if (before) {
    messages = await db.all(`
      SELECT m.*, u.username AS sender_name, u.avatar_url, u.avatar_type
      FROM chat_messages m JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ? AND m.sent_at < ?
      ORDER BY m.sent_at DESC LIMIT ?
    `, [conversationId, before, limit]);
  } else {
    messages = await db.all(`
      SELECT m.*, u.username AS sender_name, u.avatar_url, u.avatar_type
      FROM chat_messages m JOIN users u ON u.id = m.sender_id
      WHERE m.conversation_id = ?
      ORDER BY m.sent_at DESC LIMIT ?
    `, [conversationId, limit]);
  }
  res.json(messages.reverse());
}));

// POST /api/chat/messages — отправить сообщение
router.post('/api/chat/messages', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { conversation_id, content } = req.body;

  if (!content || !content.trim()) return res.status(400).json({ error: 'Empty message' });

  const member = await db.get(
    'SELECT 1 FROM chat_members WHERE conversation_id = ? AND user_id = ?',
    [conversation_id, me.id]
  );
  if (!member) return res.status(403).json({ error: 'Forbidden' });

  const result = await db.run(
    'INSERT INTO chat_messages (conversation_id, sender_id, content) VALUES (?, ?, ?)',
    [conversation_id, me.id, content.trim()]
  );

  // Обновляем updated_at диалога
  await db.run(
    "UPDATE chat_conversations SET updated_at = datetime('now') WHERE id = ?",
    [conversation_id]
  );

  const msg = await db.get(`
    SELECT m.*, u.username AS sender_name, u.avatar_url, u.avatar_type
    FROM chat_messages m JOIN users u ON u.id = m.sender_id
    WHERE m.id = ?
  `, [result.lastID]);

  // Оповещаем через SSE (если подключены)
  broadcastToConversation(conversation_id, { type: 'new_message', message: msg });

  res.json(msg);
}));

// POST /api/chat/conversations/direct — начать/найти диалог с пользователем
router.post('/api/chat/conversations/direct', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { user_id } = req.body;
  if (!user_id || user_id === me.id) return res.status(400).json({ error: 'Invalid user_id' });

  // Поиск существующего direct диалога
  const existing = await db.get(`
    SELECT c.id FROM chat_conversations c
    JOIN chat_members m1 ON m1.conversation_id = c.id AND m1.user_id = ?
    JOIN chat_members m2 ON m2.conversation_id = c.id AND m2.user_id = ?
    WHERE c.type = 'direct'
    LIMIT 1
  `, [me.id, user_id]);

  if (existing) return res.json({ id: existing.id, existing: true });

  // Создать новый
  const r = await db.run(
    "INSERT INTO chat_conversations (type, created_by) VALUES ('direct', ?)",
    [me.id]
  );
  await db.run('INSERT INTO chat_members (conversation_id, user_id) VALUES (?, ?)', [r.lastID, me.id]);
  await db.run('INSERT INTO chat_members (conversation_id, user_id) VALUES (?, ?)', [r.lastID, user_id]);

  res.json({ id: r.lastID, existing: false });
}));

// POST /api/chat/conversations/group — создать группу
router.post('/api/chat/conversations/group', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { name, member_ids = [] } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'Group name required' });

  const r = await db.run(
    "INSERT INTO chat_conversations (type, name, created_by) VALUES ('group', ?, ?)",
    [name.trim(), me.id]
  );
  const convId = r.lastID;

  // Добавляем создателя + участников (без дублей)
  const allMembers = [...new Set([me.id, ...member_ids.map(Number)])];
  for (const uid of allMembers) {
    await db.run('INSERT OR IGNORE INTO chat_members (conversation_id, user_id) VALUES (?, ?)', [convId, uid]);
  }

  res.json({ id: convId });
}));

// POST /api/chat/conversations/:id/invite — пригласить в группу
router.post('/api/chat/conversations/:id/invite', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { id } = req.params;
  const { user_id } = req.body;

  const conv = await db.get('SELECT * FROM chat_conversations WHERE id = ?', [id]);
  if (!conv || conv.type !== 'group') return res.status(404).json({ error: 'Group not found' });

  const isMember = await db.get('SELECT 1 FROM chat_members WHERE conversation_id = ? AND user_id = ?', [id, me.id]);
  if (!isMember) return res.status(403).json({ error: 'Forbidden' });

  await db.run('INSERT OR IGNORE INTO chat_members (conversation_id, user_id) VALUES (?, ?)', [id, user_id]);
  res.json({ ok: true });
}));

// DELETE /api/chat/conversations/:id — удалить диалог или выйти из него
router.delete('/api/chat/conversations/:id', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { id } = req.params;

  const conv = await db.get('SELECT * FROM chat_conversations WHERE id = ?', [id]);
  if (!conv) return res.status(404).json({ error: 'Conversation not found' });

  await db.run('DELETE FROM chat_members WHERE conversation_id = ? AND user_id = ?', [id, me.id]);

  const remaining = await db.get('SELECT COUNT(*) AS count FROM chat_members WHERE conversation_id = ?', [id]);
  if (!remaining || remaining.count === 0 || conv.created_by === me.id) {
    await db.run('DELETE FROM chat_conversations WHERE id = ?', [id]);
    await db.run('DELETE FROM chat_messages WHERE conversation_id = ?', [id]);
    await db.run('DELETE FROM chat_members WHERE conversation_id = ?', [id]);
  }

  res.json({ ok: true });
}));

// GET /api/chat/conversations/:id/members — список участников группы
router.get('/api/chat/conversations/:id/members', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { id } = req.params;

  const isMember = await db.get('SELECT 1 FROM chat_members WHERE conversation_id = ? AND user_id = ?', [id, me.id]);
  if (!isMember) return res.status(403).json({ error: 'Forbidden' });

  const members = await db.all(`
    SELECT u.id, u.username, u.uuid, u.avatar_url, u.avatar_type, u.current_activity, u.status_emoji, u.status_text
    FROM chat_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.conversation_id = ?
    ORDER BY u.username ASC
  `, [id]);

  res.json(members);
}));

// DELETE /api/chat/conversations/:id/members/:userId — исключить участника из группы
router.delete('/api/chat/conversations/:id/members/:userId', asyncHandler(async (req, res) => {
  const me = auth(req);
  if (!me) return res.status(401).json({ error: 'Unauthorized' });
  await ensureChatTables();
  const db = await getDb();
  const { id, userId } = req.params;

  const conv = await db.get('SELECT * FROM chat_conversations WHERE id = ?', [id]);
  if (!conv || conv.type !== 'group') return res.status(404).json({ error: 'Group not found' });

  if (conv.created_by !== me.id && String(me.id) !== String(userId)) {
    return res.status(403).json({ error: 'Only group creator can kick members' });
  }

  await db.run('DELETE FROM chat_members WHERE conversation_id = ? AND user_id = ?', [id, userId]);
  res.json({ ok: true });
}));

// ─────────────────────────────────────────────
// SSE: Server-Sent Events для real-time (замена WebSocket без доп. зависимостей)
// GET /api/chat/events?token=...
// ─────────────────────────────────────────────
const sseClients = new Map(); // userId → Set of res objects

function broadcastToConversation(conversationId, payload) {
  // Оповещаем всех SSE-клиентов у которых есть доступ к этому диалогу
  // Простой broadcast всем — каждый клиент проверит conversation_id сам
  for (const [userId, clients] of sseClients.entries()) {
    for (const client of clients) {
      try {
        client.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch (_) {}
    }
  }
}

router.get('/api/chat/events', asyncHandler(async (req, res) => {
  const tokenParam = req.query.token;
  if (!tokenParam) return res.status(401).end();
  let me;
  try { me = jwt.verify(tokenParam, JWT_SECRET); } catch (_) { return res.status(401).end(); }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');

  if (!sseClients.has(me.id)) sseClients.set(me.id, new Set());
  sseClients.get(me.id).add(res);

  // Heartbeat ping каждые 25 сек чтобы соединение не падало
  const pingInterval = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) { clearInterval(pingInterval); }
  }, 25000);

  req.on('close', () => {
    clearInterval(pingInterval);
    const set = sseClients.get(me.id);
    if (set) { set.delete(res); if (set.size === 0) sseClients.delete(me.id); }
  });
}));

module.exports = router;
