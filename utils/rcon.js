const net = require('net');

const PACKET_TYPE = {
  RESPONSE_VALUE: 0,
  EXECCOMMAND: 2,
  AUTH_RESPONSE: 2,
  AUTH: 3,
};

const AUTO_TPS_COMMANDS = ['neoforge tps', 'forge tps', 'spark tps', 'tps'];
const MAX_PACKET_SIZE = 1024 * 1024; // 1 MB safety guard

/**
 * Encode a Source RCON packet into a Buffer.
 * Layout: [length: Int32LE][id: Int32LE][type: Int32LE][payload: UTF-8][0x00][0x00]
 */
function encodeRconPacket(id, type, payload = '') {
  const payloadBuf = Buffer.from(String(payload), 'utf8');
  const bodyLength = 4 + 4 + payloadBuf.length + 2;
  const buf = Buffer.allocUnsafe(4 + bodyLength);
  buf.writeInt32LE(bodyLength, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  payloadBuf.copy(buf, 12);
  buf[12 + payloadBuf.length] = 0;
  buf[13 + payloadBuf.length] = 0;
  return buf;
}

/**
 * Strip Minecraft §-formatting codes and ANSI escape sequences.
 */
function stripMcFormatting(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  return text
    // ANSI CSI / escape sequences
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // Minecraft formatting codes (§0-§9, §a-§f, §k-§o, §r, §x)
    .replace(/§[0-9a-fk-orx]/gi, '')
    .replace(/\r\n/g, '\n');
}

function parseLocaleFloat(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(',', '.');
  if (!cleaned) return null;
  const num = Number.parseFloat(cleaned);
  return Number.isFinite(num) ? num : null;
}

function roundMetric(num) {
  if (num === null || num === undefined || !Number.isFinite(num)) return null;
  return Math.round(num * 100) / 100;
}

/**
 * Parse output of Minecraft `list` command.
 * Returns { playersOnline, maxPlayers, players: string[] }.
 */
function parseListOutput(raw) {
  const clean = stripMcFormatting(raw).trim();
  if (!clean) {
    return { playersOnline: 0, maxPlayers: 0, players: [] };
  }

  let playersOnline = 0;
  let maxPlayers = 0;
  let tail = '';
  let matched = false;

  const patterns = [
    // Vanilla / Forge / NeoForge / Paper: "There are 3 of a max of 20 players online: A, B, C"
    /There are\s+(\d+)\s+of a max(?:imum)? of\s+(\d+)\s+players online\s*:?\s*([\s\S]*)/i,
    // EssentialsX / Spigot: "There are 2 out of maximum 20 players online.\n..."
    /There are\s+(\d+)\s+out of max(?:imum)?\s+(\d+)\s+players online\.?\s*:?\s*([\s\S]*)/i,
    // Older MC: "There are 2/20 players online: A, B"
    /There are\s+(\d+)\s*\/\s*(\d+)\s+players online\s*:?\s*([\s\S]*)/i,
    // Russian localization: "Сейчас 3 из 20 игроков на сервере: A, B"
    /(?:Сейчас|Игроков онлайн:?)\s+(\d+)\s*(?:из|\/)\s*(\d+)[^:\n]*:?\s*([\s\S]*)/i,
  ];

  for (const re of patterns) {
    const m = clean.match(re);
    if (m) {
      playersOnline = Number.parseInt(m[1], 10) || 0;
      maxPlayers = Number.parseInt(m[2], 10) || 0;
      tail = (m[3] || '').trim();
      matched = true;
      break;
    }
  }

  if (!matched) {
    return { playersOnline: 0, maxPlayers: 0, players: [] };
  }

  const players = [];
  if (tail) {
    const lines = tail.split('\n');
    for (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;
      // EssentialsX group prefix like "default: Steve, Alex"
      const groupIdx = line.indexOf(':');
      if (groupIdx !== -1 && !line.slice(0, groupIdx).includes(',')) {
        line = line.slice(groupIdx + 1).trim();
      }
      if (!line) continue;

      for (const part of line.split(',')) {
        // Strip optional UUID suffix from `list uuids`: "Steve (069a79f4-...)"
        const name = part.replace(/\s*\([0-9a-f-]{32,36}\)\s*$/i, '').trim();
        if (name) {
          players.push(name);
        }
      }
    }
  }

  return { playersOnline, maxPlayers, players };
}

/**
 * Parse TPS & MSPT from NeoForge, Forge, Spark, Paper/Spigot outputs.
 * Returns { tps: number|null, mspt: number|null }.
 */
function parseTpsOutput(raw) {
  const clean = stripMcFormatting(raw).trim();
  if (!clean) {
    return { tps: null, mspt: null };
  }

  let tps = null;
  let mspt = null;

  // 1. NeoForge / Forge: "Overall: Mean tick time: 12.345 ms. Mean TPS: 20.000"
  const overallMatch = clean.match(
    /Overall\s*:\s*Mean tick time\s*:\s*([\d.,]+)\s*ms\.?\s*Mean TPS\s*:\s*([\d.,]+)/i
  );
  if (overallMatch) {
    mspt = parseLocaleFloat(overallMatch[1]);
    tps = parseLocaleFloat(overallMatch[2]);
  }

  // Fallback for Forge/NeoForge dimension-only line if Overall is missing
  if (tps === null) {
    const dimMatches = [
      ...clean.matchAll(/Mean tick time\s*:\s*([\d.,]+)\s*ms\.?\s*Mean TPS\s*:\s*([\d.,]+)/gi),
    ];
    if (dimMatches.length > 0) {
      const last = dimMatches[dimMatches.length - 1];
      mspt = parseLocaleFloat(last[1]);
      tps = parseLocaleFloat(last[2]);
    }
  }

  // 2. Spark / Paper / Spigot:
  // Spark:
  //   [⚡] TPS from last 5s, 10s, 1m, 5m, 15m:
  //   [⚡]  *20.0, *20.0, *20.0, *20.0, *20.0
  //   [⚡] Tick durations (min/med/95%ile/max ms) from last 10s, 1m:
  //   [⚡]  5.2/8.4/14.1/22.3; 5.1/8.6/15.0/25.4
  // Paper:
  //   TPS from last 1m, 5m, 15m: *20.0, *20.0, *20.0
  if (tps === null) {
    const tpsLineMatch = clean.match(
      /TPS from last [^:\n]+:\s*(?:[^\d*\n]*?)?\*?(\d+(?:[.,]\d+)?)/i
    );
    if (tpsLineMatch) {
      tps = parseLocaleFloat(tpsLineMatch[1]);
    }
  }

  // Spark tick durations (min/med/95%ile/max ms) -> take median (2nd value) as MSPT
  if (mspt === null) {
    const tickDurMatch = clean.match(
      /Tick durations[^\n:]*:\s*(?:[^\d\n]*?)?(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)/i
    );
    if (tickDurMatch) {
      mspt = parseLocaleFloat(tickDurMatch[2]);
    }
  }

  // Paper / Purpur MSPT line: "MSPT from last 5s, 10s, 1m: 11.4, 12.0, 12.5"
  if (mspt === null) {
    const msptLineMatch = clean.match(
      /MSPT(?:\s+from last [^:\n]+)?\s*[:=]\s*(?:[^\d\n]*?)?(\d+(?:[.,]\d+)?)/i
    );
    if (msptLineMatch) {
      mspt = parseLocaleFloat(msptLineMatch[1]);
    }
  }

  // Generic fallback: "TPS: 19.8"
  if (tps === null) {
    const genericTps = clean.match(/\bTPS\s*[:=]\s*\*?(\d+(?:[.,]\d+)?)/i);
    if (genericTps) {
      tps = parseLocaleFloat(genericTps[1]);
    }
  }

  // Sanity bounds
  if (tps !== null && (tps < 0 || tps > 100)) {
    tps = null;
  }
  if (mspt !== null && (mspt < 0 || mspt > 60000)) {
    mspt = null;
  }

  return {
    tps: roundMetric(tps),
    mspt: roundMetric(mspt),
  };
}

/**
 * Low-level Source RCON TCP client with multi-packet response support.
 */
class RconClient {
  constructor({ host, port = 25575, password = '', timeoutMs = 4000 }) {
    this.host = host;
    this.port = Number(port) || 25575;
    this.password = String(password || '');
    this.timeoutMs = Number(timeoutMs) || 4000;
    this.socket = null;
    this.recvBuffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = null;
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        done(new Error(`Таймаут подключения к RCON (${this.host}:${this.port})`));
      }, this.timeoutMs);

      const socket = net.createConnection({ host: this.host, port: this.port });
      this.socket = socket;

      socket.on('data', (chunk) => this._onData(chunk));
      socket.on('error', (err) => {
        const msg = err && err.code === 'ECONNREFUSED'
          ? `RCON недоступен (соединение отклонено ${this.host}:${this.port})`
          : `Ошибка RCON-соединения: ${err.message || err}`;
        this._failPending(new Error(msg));
        done(new Error(msg));
      });
      socket.on('close', () => {
        this.closed = true;
        this._failPending(new Error('RCON-соединение закрыто сервером'));
        done(new Error('RCON-соединение закрыто сервером'));
      });

      socket.once('connect', () => {
        const authId = this.nextId++;
        this.pending = {
          mode: 'auth',
          id: authId,
          resolve: () => done(null),
          reject: (err) => done(err),
        };
        socket.write(encodeRconPacket(authId, PACKET_TYPE.AUTH, this.password));
      });
    });
  }

  send(command) {
    if (!this.socket || this.closed) {
      return Promise.reject(new Error('RCON-соединение не активно'));
    }

    return new Promise((resolve, reject) => {
      const cmdId = this.nextId++;
      const endId = this.nextId++;
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.pending = null;
        reject(new Error(`Таймаут выполнения RCON-команды "${command}"`));
      }, this.timeoutMs);

      this.pending = {
        mode: 'command',
        cmdId,
        endId,
        chunks: [],
        resolve: (text) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(text);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      };

      // Send the command followed by a dummy RESPONSE_VALUE packet as multi-packet terminator
      this.socket.write(encodeRconPacket(cmdId, PACKET_TYPE.EXECCOMMAND, command));
      this.socket.write(encodeRconPacket(endId, PACKET_TYPE.RESPONSE_VALUE, ''));
    });
  }

  close() {
    this.closed = true;
    this.pending = null;
    if (this.socket) {
      try {
        this.socket.removeAllListeners();
        this.socket.destroy();
      } catch (_) {
        // ignore cleanup errors
      }
      this.socket = null;
    }
  }

  _failPending(err) {
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(err);
    }
  }

  _onData(chunk) {
    this.recvBuffer = Buffer.concat([this.recvBuffer, chunk]);

    while (this.recvBuffer.length >= 4) {
      const packetLength = this.recvBuffer.readInt32LE(0);
      if (packetLength < 10 || packetLength > MAX_PACKET_SIZE) {
        const err = new Error(`Некорректный RCON-пакет (длина ${packetLength})`);
        this._failPending(err);
        this.close();
        return;
      }

      if (this.recvBuffer.length < 4 + packetLength) {
        return;
      }

      const id = this.recvBuffer.readInt32LE(4);
      const type = this.recvBuffer.readInt32LE(8);
      const payloadEnd = 4 + packetLength - 2;
      const payload = this.recvBuffer.subarray(12, payloadEnd).toString('utf8');
      this.recvBuffer = this.recvBuffer.subarray(4 + packetLength);

      this._handlePacket({ id, type, payload });
    }
  }

  _handlePacket(packet) {
    const p = this.pending;
    if (!p) return;

    if (p.mode === 'auth') {
      // Some servers send an empty RESPONSE_VALUE packet before AUTH_RESPONSE
      if (packet.type === PACKET_TYPE.RESPONSE_VALUE && packet.id === p.id) {
        return;
      }
      if (packet.type === PACKET_TYPE.AUTH_RESPONSE) {
        this.pending = null;
        if (packet.id === -1) {
          p.reject(new Error('Неверный пароль RCON'));
        } else if (packet.id === p.id) {
          p.resolve();
        } else {
          p.reject(new Error(`Неожиданный ответ авторизации RCON (id=${packet.id})`));
        }
      }
      return;
    }

    if (p.mode === 'command') {
      if (packet.id === p.cmdId) {
        p.chunks.push(packet.payload);
      } else if (packet.id === p.endId) {
        this.pending = null;
        p.resolve(p.chunks.join(''));
      }
    }
  }
}

/**
 * Query a Minecraft server over RCON for online players, TPS, and MSPT.
 */
async function queryRconServer({
  host,
  port = 25575,
  password = '',
  tpsCommand = 'auto',
  timeoutMs = 4000,
}) {
  if (!host || !String(host).trim()) {
    throw new Error('Не указан RCON хост');
  }

  const client = new RconClient({
    host: String(host).trim(),
    port: Number(port) || 25575,
    password: String(password || ''),
    timeoutMs: Number(timeoutMs) || 4000,
  });

  try {
    await client.connect();

    const listRaw = await client.send('list');
    const listParsed = parseListOutput(listRaw);

    let tps = null;
    let mspt = null;
    let detectedTpsCommand = null;

    const normalizedTpsCmd = String(tpsCommand || 'auto').trim();
    if (normalizedTpsCmd.toLowerCase() !== 'none' && normalizedTpsCmd.toLowerCase() !== 'off') {
      const candidates =
        !normalizedTpsCmd || normalizedTpsCmd.toLowerCase() === 'auto'
          ? AUTO_TPS_COMMANDS
          : [normalizedTpsCmd];

      for (const cmd of candidates) {
        try {
          const tpsRaw = await client.send(cmd);
          const parsed = parseTpsOutput(tpsRaw);
          if (parsed.tps !== null) {
            tps = parsed.tps;
            mspt = parsed.mspt;
            detectedTpsCommand = cmd;
            break;
          }
        } catch (_) {
          // Try next candidate if auto, or ignore TPS failure while keeping online status
        }
      }
    }

    return {
      online: true,
      playersOnline: listParsed.playersOnline,
      maxPlayers: listParsed.maxPlayers,
      players: listParsed.players,
      tps,
      mspt,
      detectedTpsCommand,
    };
  } finally {
    client.close();
  }
}

module.exports = {
  PACKET_TYPE,
  AUTO_TPS_COMMANDS,
  encodeRconPacket,
  stripMcFormatting,
  parseListOutput,
  parseTpsOutput,
  RconClient,
  queryRconServer,
};
