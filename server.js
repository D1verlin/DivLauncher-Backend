const express = require('express');
const cors = require('cors');
const path = require('path');
const { uploadsDir } = require('./config');

const pagesRouter = require('./routes/pages');
const yggdrasilRouter = require('./routes/yggdrasil');
const authRouter = require('./routes/auth');
const profileRouter = require('./routes/profile');
const skinsRouter = require('./routes/skins');
const adminRouter = require('./routes/admin');
const badgesRouter = require('./routes/badges');
const chatRouter = require('./routes/chat');
const serverStatusRouter = require('./routes/serverStatus');

const app = express();

app.use(cors());
app.use(express.json({ limit: '250mb' }));

// Request logger middleware
app.use((req, res, next) => {
  console.log(`[REQUEST] ${req.method} ${req.url} - Content-Type: ${req.headers['content-type']}`);
  next();
});

// Route rewrite middleware to support Yggdrasil apiRoot paths from CustomSkinLoader & authlib-injector
app.use((req, res, next) => {
  if (req.url.startsWith('/api/yggdrasil/sessionserver')) {
    req.url = req.url.replace('/api/yggdrasil/sessionserver', '/sessionserver');
  } else if (req.url.startsWith('/api/yggdrasil/authserver')) {
    req.url = req.url.replace('/api/yggdrasil/authserver', '/authserver');
  } else if (req.url.startsWith('/api/yggdrasil/api/')) {
    req.url = req.url.replace('/api/yggdrasil/api/', '/api/');
  }
  next();
});

// Static uploaded files serving
app.use('/uploads', express.static(uploadsDir));

// Mount Modular Routes
app.use(pagesRouter);
app.use(yggdrasilRouter);
app.use(authRouter);
app.use(profileRouter);
app.use(skinsRouter);
app.use(adminRouter);
app.use(badgesRouter);
app.use(chatRouter);
app.use('/api', serverStatusRouter);

// Global error handler middleware
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (!res.destroyed && !res.headersSent) {
    const status = Number.isInteger(err?.status) ? err.status : (Number.isInteger(err?.statusCode) ? err.statusCode : 500);
    const errorCode = status === 413 ? 'PayloadTooLargeError' : (err?.name || 'InternalServerError');
    const msg = err?.message || 'An unexpected error occurred.';
    res.status(status).json({ error: errorCode, message: msg, errorMessage: msg });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Auth server running on port ${PORT}`);
  try {
    const { initializeLuckPermsDB } = require('./luckperms');
    await initializeLuckPermsDB();
  } catch (err) {
    console.error('Failed to initialize LuckPerms database on startup:', err);
  }
});
