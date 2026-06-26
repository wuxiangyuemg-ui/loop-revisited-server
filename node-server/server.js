require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const cors = require('cors');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 4000);
const MAX_DJS = clampInt(process.env.MAX_DJS, 5, 1, 10);
const MAX_TRACK_MB = clampInt(process.env.MAX_TRACK_MB, 60, 1, 500);
const MAX_AVATAR_MB = clampInt(process.env.MAX_AVATAR_MB, 3, 1, 20);
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ORIGIN_ALLOWLIST = String(process.env.ORIGIN_ALLOWLIST || '*')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

const ROOT_DIR = __dirname;
const STORAGE_DIR = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : ROOT_DIR;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const UPLOAD_DIR = path.join(STORAGE_DIR, 'uploads');
const TRACK_DIR = path.join(UPLOAD_DIR, 'tracks');
const AVATAR_DIR = path.join(UPLOAD_DIR, 'avatars');
const DATA_DIR = path.join(STORAGE_DIR, 'data');
const TRACKS_JSON = path.join(DATA_DIR, 'tracks.json');

ensureDir(TRACK_DIR);
ensureDir(AVATAR_DIR);
ensureDir(DATA_DIR);
ensureFile(TRACKS_JSON, '[]');

let library = loadLibrary();
const rooms = new Map();

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(cors({ origin: corsOrigin, credentials: false }));

app.use(
  '/uploads',
  express.static(UPLOAD_DIR, {
    immutable: true,
    maxAge: '30d',
    setHeaders(res) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, name: 'loop-revisited-server', rooms: rooms.size, tracks: library.length });
});

app.get('/api/tracks', (req, res) => {
  res.json({ tracks: library });
});

const trackStorage = multer.diskStorage({
  destination: TRACK_DIR,
  filename(req, file, cb) {
    const ext = safeExt(file.originalname, '.mp3');
    cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
  },
});

const avatarStorage = multer.diskStorage({
  destination: AVATAR_DIR,
  filename(req, file, cb) {
    const ext = safeExt(file.originalname, '.png');
    cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
  },
});

const uploadTrack = multer({
  storage: trackStorage,
  limits: { fileSize: MAX_TRACK_MB * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (isAudioUpload(file)) cb(null, true);
    else cb(new Error('只允许上传音频文件，例如 mp3、m4a、wav、ogg。'));
  },
});

const uploadAvatar = multer({
  storage: avatarStorage,
  limits: { fileSize: MAX_AVATAR_MB * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (isImageUpload(file)) cb(null, true);
    else cb(new Error('只允许上传图片头像，例如 jpg、png、webp、gif。'));
  },
});

app.post('/api/upload-track', (req, res) => {
  uploadTrack.single('track')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || '上传失败' });
    if (!req.file) return res.status(400).json({ error: '没有收到音频文件。' });

    const title = cleanText(req.body.title, 80) || stripExt(req.file.originalname) || 'Untitled Track';
    const artist = cleanText(req.body.artist, 80) || 'Unknown Artist';
    const durationMs = clampInt(req.body.durationMs, 180000, 5000, 2 * 60 * 60 * 1000);
    const id = crypto.randomUUID();
    const url = `${PUBLIC_BASE_URL}/uploads/tracks/${encodeURIComponent(req.file.filename)}`;

    const track = {
      id,
      title,
      artist,
      durationMs,
      url,
      createdAt: Date.now(),
      originalName: cleanText(req.file.originalname, 120),
      size: req.file.size,
    };

    library.unshift(track);
    library = library.slice(0, 500);
    saveLibrary(library);
    io.emit('libraryUpdated', { tracks: library });
    res.json({ track });
  });
});

app.post('/api/upload-avatar', (req, res) => {
  uploadAvatar.single('avatar')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message || '上传失败' });
    if (!req.file) return res.status(400).json({ error: '没有收到头像图片。' });
    const url = `${PUBLIC_BASE_URL}/uploads/avatars/${encodeURIComponent(req.file.filename)}`;
    res.json({ url });
  });
});


app.use(
  express.static(PUBLIC_DIR, {
    maxAge: '1h',
  })
);

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST'],
  },
});

io.on('connection', (socket) => {
  socket.emit('libraryUpdated', { tracks: library });

  socket.on('joinRoom', (payload = {}) => {
    const roomId = cleanRoomId(payload.roomId || 'main');
    const room = getRoom(roomId);
    const name = cleanText(payload.name, 36) || `Looper ${String(socket.id).slice(0, 4)}`;
    const avatarUrl = cleanUrl(payload.avatarUrl);

    if (socket.data.roomId && socket.data.roomId !== roomId) {
      leaveCurrentRoom(socket, '换到了另一个房间');
    }

    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.name = name;

    const user = {
      id: socket.id,
      name,
      avatarUrl,
      joinedAt: Date.now(),
      lastSeenAt: Date.now(),
    };

    room.users.set(socket.id, user);
    if (!room.queues.has(socket.id)) room.queues.set(socket.id, []);
    addSystemMessage(room, `${name} 走进了房间。`);
    socket.emit('joinedRoom', { userId: socket.id, roomId, maxDjs: MAX_DJS });
    broadcastState(room);
    maybeStartNextTrack(room);
  });

  socket.on('updateProfile', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room) return;
    const user = room.users.get(socket.id);
    if (!user) return;
    const oldName = user.name;
    user.name = cleanText(payload.name, 36) || user.name;
    user.avatarUrl = cleanUrl(payload.avatarUrl) || user.avatarUrl;
    socket.data.name = user.name;
    if (oldName !== user.name) addSystemMessage(room, `${oldName} 改名为 ${user.name}。`);
    broadcastState(room);
  });

  socket.on('takeDjSlot', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room || !room.users.has(socket.id)) return;
    const slotIndex = clampInt(payload.slotIndex, -1, 0, MAX_DJS - 1);
    if (slotIndex < 0) return socket.emit('toast', { type: 'error', text: 'DJ 位不存在。' });

    const holder = room.djs[slotIndex];
    if (holder && holder !== socket.id) {
      return socket.emit('toast', { type: 'error', text: '这个 DJ 位已经有人了。' });
    }

    const previousSlot = room.djs.indexOf(socket.id);
    if (previousSlot >= 0) room.djs[previousSlot] = null;
    room.djs[slotIndex] = socket.id;
    const user = room.users.get(socket.id);
    addSystemMessage(room, `${user.name} 登上了 ${slotIndex + 1} 号 DJ 台。`);
    broadcastState(room);
    maybeStartNextTrack(room);
  });

  socket.on('leaveDjSlot', () => {
    const room = currentRoom(socket);
    if (!room) return;
    const user = room.users.get(socket.id);
    const slotIndex = room.djs.indexOf(socket.id);
    if (slotIndex < 0) return;
    room.djs[slotIndex] = null;
    if (user) addSystemMessage(room, `${user.name} 下台休息了。`);

    if (room.current && room.current.userId === socket.id) {
      finishCurrentTrack(room, 'DJ 下台，当前歌曲停止。');
    } else {
      broadcastState(room);
      maybeStartNextTrack(room);
    }
  });

  socket.on('enqueueTrack', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room || !room.users.has(socket.id)) return;
    const trackId = String(payload.trackId || '');
    const track = library.find((item) => item.id === trackId);
    if (!track) return socket.emit('toast', { type: 'error', text: '曲库里找不到这首歌。' });

    const queue = room.queues.get(socket.id) || [];
    if (queue.length >= 20) return socket.emit('toast', { type: 'error', text: '你的候播列表最多 20 首。' });

    const queueItem = {
      ...track,
      queueId: crypto.randomUUID(),
      enqueuedAt: Date.now(),
    };
    queue.push(queueItem);
    room.queues.set(socket.id, queue);
    const user = room.users.get(socket.id);
    addSystemMessage(room, `${user.name} 把《${track.title}》加入了候播。`);
    broadcastState(room);
    maybeStartNextTrack(room);
  });

  socket.on('removeQueuedTrack', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room) return;
    const queueId = String(payload.queueId || '');
    const queue = room.queues.get(socket.id) || [];
    const nextQueue = queue.filter((track) => track.queueId !== queueId);
    room.queues.set(socket.id, nextQueue);
    broadcastState(room);
  });

  socket.on('skipCurrent', () => {
    const room = currentRoom(socket);
    if (!room || !room.current) return;
    if (room.current.userId !== socket.id) {
      return socket.emit('toast', { type: 'error', text: '只有当前 DJ 可以切掉自己的歌。' });
    }
    const user = room.users.get(socket.id);
    finishCurrentTrack(room, `${user ? user.name : '当前 DJ'} 切掉了这首歌。`);
  });

  socket.on('reaction', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room) return;
    const type = ['love', 'meh', 'clap'].includes(payload.type) ? payload.type : 'clap';
    room.reactions[type] = (room.reactions[type] || 0) + 1;
    const user = room.users.get(socket.id);
    const label = type === 'love' ? '喜欢' : type === 'meh' ? '一般' : '鼓掌';
    if (user) addSystemMessage(room, `${user.name} ${label}了一下。`, true);
    broadcastState(room);
  });

  socket.on('chatMessage', (payload = {}) => {
    const room = currentRoom(socket);
    if (!room) return;
    const user = room.users.get(socket.id);
    const text = cleanText(payload.text, 240);
    if (!user || !text) return;
    room.messages.push({
      id: crypto.randomUUID(),
      type: 'chat',
      userId: socket.id,
      name: user.name,
      text,
      at: Date.now(),
    });
    trimMessages(room);
    broadcastState(room);
  });

  socket.on('requestState', () => {
    const room = currentRoom(socket);
    if (room) socket.emit('roomState', publicState(room));
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket, '离开了房间');
  });
});

server.listen(PORT, () => {
  console.log(`Loop Revisited server listening on ${PUBLIC_BASE_URL} (port ${PORT})`);
});

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      id: roomId,
      createdAt: Date.now(),
      users: new Map(),
      djs: Array(MAX_DJS).fill(null),
      queues: new Map(),
      messages: [],
      reactions: { love: 0, meh: 0, clap: 0 },
      current: null,
      lastSlotIndex: -1,
      timer: null,
    });
  }
  return rooms.get(roomId);
}

function currentRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return null;
  return rooms.get(roomId) || null;
}

function leaveCurrentRoom(socket, reason) {
  const room = currentRoom(socket);
  if (!room) return;
  const user = room.users.get(socket.id);
  const slotIndex = room.djs.indexOf(socket.id);
  if (slotIndex >= 0) room.djs[slotIndex] = null;
  room.queues.delete(socket.id);
  room.users.delete(socket.id);
  socket.leave(room.id);

  if (user) addSystemMessage(room, `${user.name} ${reason}。`);

  if (room.current && room.current.userId === socket.id) {
    finishCurrentTrack(room, '当前 DJ 离开，歌曲停止。');
  } else {
    broadcastState(room);
    maybeStartNextTrack(room);
  }

  socket.data.roomId = null;

  if (room.users.size === 0) {
    clearRoomTimer(room);
    setTimeout(() => {
      const latest = rooms.get(room.id);
      if (latest && latest.users.size === 0) rooms.delete(room.id);
    }, 30_000);
  }
}

function maybeStartNextTrack(room) {
  if (!room || room.current) return;

  for (let offset = 1; offset <= room.djs.length; offset += 1) {
    const slotIndex = (room.lastSlotIndex + offset + room.djs.length) % room.djs.length;
    const userId = room.djs[slotIndex];
    if (!userId || !room.users.has(userId)) continue;
    const queue = room.queues.get(userId) || [];
    const queueItem = queue.shift();
    room.queues.set(userId, queue);
    if (!queueItem) continue;

    const user = room.users.get(userId);
    const durationMs = clampInt(queueItem.durationMs, 180000, 5000, 2 * 60 * 60 * 1000);
    room.current = {
      queueId: queueItem.queueId,
      userId,
      userName: user.name,
      slotIndex,
      track: sanitizeTrackForState(queueItem),
      startedAt: Date.now(),
      durationMs,
    };
    room.lastSlotIndex = slotIndex;
    addSystemMessage(room, `${user.name} 正在播放《${queueItem.title}》。`);
    broadcastState(room);
    scheduleTrackEnd(room);
    return;
  }

  broadcastState(room);
}

function scheduleTrackEnd(room) {
  clearRoomTimer(room);
  if (!room.current) return;
  const current = room.current;
  const remainingMs = Math.max(1000, current.startedAt + current.durationMs - Date.now() + 700);
  room.timer = setTimeout(() => {
    if (!room.current || room.current.queueId !== current.queueId) return;
    finishCurrentTrack(room, `《${current.track.title}》播放结束。`);
  }, remainingMs);
}

function finishCurrentTrack(room, message) {
  clearRoomTimer(room);
  room.current = null;
  if (message) addSystemMessage(room, message);
  broadcastState(room);
  setTimeout(() => maybeStartNextTrack(room), 800);
}

function clearRoomTimer(room) {
  if (room.timer) clearTimeout(room.timer);
  room.timer = null;
}

function broadcastState(room) {
  io.to(room.id).emit('roomState', publicState(room));
}

function publicState(room) {
  return {
    roomId: room.id,
    serverTime: Date.now(),
    maxDjs: MAX_DJS,
    users: Array.from(room.users.values()),
    djs: room.djs.slice(),
    queues: Object.fromEntries(Array.from(room.queues.entries()).map(([userId, queue]) => [userId, queue.map(sanitizeTrackForState)])),
    current: room.current,
    reactions: { ...room.reactions },
    messages: room.messages.slice(-80),
  };
}

function sanitizeTrackForState(track) {
  return {
    id: String(track.id || ''),
    queueId: track.queueId ? String(track.queueId) : undefined,
    title: cleanText(track.title, 80) || 'Untitled Track',
    artist: cleanText(track.artist, 80) || 'Unknown Artist',
    durationMs: clampInt(track.durationMs, 180000, 5000, 2 * 60 * 60 * 1000),
    url: cleanUrl(track.url),
    createdAt: Number(track.createdAt || Date.now()),
  };
}

function addSystemMessage(room, text, quiet = false) {
  room.messages.push({
    id: crypto.randomUUID(),
    type: quiet ? 'reaction' : 'system',
    text: cleanText(text, 240),
    at: Date.now(),
  });
  trimMessages(room);
}

function trimMessages(room) {
  if (room.messages.length > 100) room.messages = room.messages.slice(-100);
}

function loadLibrary() {
  try {
    const raw = fs.readFileSync(TRACKS_JSON, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizeTrackForState).filter((track) => track.url);
  } catch (error) {
    console.warn('Failed to read tracks.json; starting with empty library.', error.message);
    return [];
  }
}

function saveLibrary(tracks) {
  fs.writeFileSync(TRACKS_JSON, JSON.stringify(tracks, null, 2));
}

function corsOrigin(origin, callback) {
  if (!origin) return callback(null, true);
  const normalized = origin.replace(/\/$/, '');
  if (ORIGIN_ALLOWLIST.includes('*') || ORIGIN_ALLOWLIST.includes(normalized)) return callback(null, true);
  return callback(new Error(`Origin not allowed by CORS: ${origin}`));
}

function cleanRoomId(value) {
  const text = String(value || 'main').trim().slice(0, 48);
  return text.replace(/[^a-zA-Z0-9_-]/g, '-') || 'main';
}

function cleanText(value, maxLength = 120) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function cleanUrl(value) {
  const text = cleanText(value, 500);
  if (!text) return '';
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'data:') return text;
  } catch (error) {
    return '';
  }
  return '';
}

function clampInt(value, fallback, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function ensureFile(file, contents) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, contents);
}

function stripExt(filename) {
  return path.basename(String(filename || ''), path.extname(String(filename || ''))).slice(0, 80);
}

function safeExt(filename, fallback) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  return fallback;
}

function isAudioUpload(file) {
  const mime = String(file.mimetype || '').toLowerCase();
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  return (
    mime.startsWith('audio/') ||
    ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.webm', '.flac'].includes(ext)
  );
}

function isImageUpload(file) {
  const mime = String(file.mimetype || '').toLowerCase();
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  return (
    mime.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif'].includes(ext)
  );
}
