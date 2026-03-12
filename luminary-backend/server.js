/**
 * Luminary — Secure Backend Proxy Server
 *
 * Authentication model:
 *   1. POST /api/login  — bcrypt compares submitted password against a hash
 *                         stored in env vars (never a plain-text password).
 *                         On success, issues a signed JWT (8-hour expiry).
 *   2. POST /api/chat   — requireAuth middleware validates the JWT on every
 *                         request. No valid token = 401 Unauthorized.
 *
 * Nothing is stored in a database. The only persistent secrets are:
 *   • PASSWORD_HASH     — bcrypt hash of your password (in env vars)
 *   • JWT_SECRET        — random string used to sign tokens (in env vars)
 *   • ANTHROPIC_API_KEY_ENCRYPTED + ENCRYPTION_SECRET — as before
 */

'use strict';

require('dotenv').config();
const express    = require('express');
const helmet     = require('helmet');
const rateLimit  = require('express-rate-limit');
const bcrypt     = require('bcrypt');
const jwt        = require('jsonwebtoken');
const crypto     = require('crypto');
const https      = require('https');

const app  = express();

// [SECURITY] trust proxy — use a specific numeric hop count or named proxy rather
// than the boolean `true` value, which trusts every hop in the X-Forwarded-For chain
// and can be spoofed. A value of 1 trusts exactly one hop (the ALB/API Gateway).
app.set('trust proxy', 1); 

const PORT = process.env.PORT;
const MODEL = process.env.MODEL;

// ─────────────────────────────────────────────
// 1. VALIDATE REQUIRED ENV VARS ON STARTUP
// ─────────────────────────────────────────────
function requireEnv(name) {
  if (!process.env[name]) {
    console.error(`[FATAL] Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return process.env[name];
}

const JWT_SECRET    = requireEnv('JWT_SECRET');

// [SECURITY] Validate JWT_SECRET has sufficient entropy — short or predictable
// secrets are vulnerable to brute-force attacks that recover the signing key.
if (JWT_SECRET.length < 32) {
  console.error('[FATAL] JWT_SECRET must be at least 32 characters for adequate security.');
  process.exit(1);
}

const AWS_REGION = process.env.AWS_REGION;
const DYNAMODB_ENDPOINT = process.env.DYNAMODB_ENDPOINT;

// DYNAMO USER TABLE
const { DynamoDBClient }                       = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');

const USERS_TABLE     = process.env.USERS_TABLE;
const PORTRAITS_TABLE = process.env.PORTRAITS_TABLE;
const EXPERTS_TABLE   = process.env.EXPERTS_TABLE;

const dbClientConfig = process.env.DYNAMODB_ENDPOINT
  ? { region: AWS_REGION, endpoint: process.env.DYNAMODB_ENDPOINT }
  : { region: AWS_REGION };

const dbClient  = new DynamoDBClient(dbClientConfig);
const docClient = DynamoDBDocumentClient.from(dbClient);

// [SECURITY] Validate and cap JWT_EXPIRES_IN to prevent an environment variable
// misconfiguration from issuing tokens with extremely long (or infinite) lifetimes.
const ALLOWED_JWT_DURATIONS = ['1h', '2h', '4h', '8h', '12h', '24h'];
const JWT_EXPIRES_IN = ALLOWED_JWT_DURATIONS.includes(process.env.JWT_EXPIRES_IN)
  ? process.env.JWT_EXPIRES_IN
  : '8h';

// ─────────────────────────────────────────────
// 2. DECRYPT THE ANTHROPIC API KEY ON STARTUP
// ─────────────────────────────────────────────
function decryptApiKey() {
  const encryptedKey = process.env.ANTHROPIC_API_KEY_ENCRYPTED;
  const encSecret    = process.env.ENCRYPTION_SECRET;

  if (!encryptedKey && process.env.ANTHROPIC_API_KEY) {
    console.warn('[WARN] Using plain-text ANTHROPIC_API_KEY. Use encrypted key in production.');
    return process.env.ANTHROPIC_API_KEY;
  }

  if (!encryptedKey || !encSecret) {
    console.error('[FATAL] Missing ANTHROPIC_API_KEY_ENCRYPTED or ENCRYPTION_SECRET.');
    console.error('        Run: node encrypt-key.js');
    process.exit(1);
  }

  try {
    const [ivHex, authTagHex, ciphertextHex] = encryptedKey.split(':');
    if (!ivHex || !authTagHex || !ciphertextHex) throw new Error('Malformed encrypted key.');

    const salt       = Buffer.from('luminary-salt-v1');
    const derivedKey = crypto.pbkdf2Sync(encSecret, salt, 200_000, 32, 'sha256');
    const decipher   = crypto.createDecipheriv('aes-256-gcm', derivedKey, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

    return (decipher.update(Buffer.from(ciphertextHex, 'hex'), undefined, 'utf8') + decipher.final('utf8')).trim();
  } catch (err) {
    console.error('[FATAL] Failed to decrypt API key:', err.message);
    process.exit(1);
  }
}

const ANTHROPIC_API_KEY = decryptApiKey();
console.log('[OK] API key decrypted.');
console.log('[OK] Auth system ready.');

// ─────────────────────────────────────────────
// 3. SECURITY MIDDLEWARE
// ─────────────────────────────────────────────
app.use(helmet({ contentSecurityPolicy: false }));

// CORS now handled by API Gateway — removed Express cors() middleware
// const allowedOrigins = (process.env.ALLOWED_ORIGINS || '*').split(',').map(o => o.trim());
// app.use(cors({ ... }));

app.use(express.json({ limit: '64kb' }));

// General rate limit: 60 req / 15 min per IP
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a few minutes.' },
});
app.use('/api/', generalLimiter);

// Strict login rate limit: 10 attempts / 15 min per IP
// This makes brute-forcing a password computationally impractical
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please wait 15 minutes.' },
  skipSuccessfulRequests: true, // Only count failed attempts
});

// ─────────────────────────────────────────────
// 4. JWT AUTH MIDDLEWARE
// ─────────────────────────────────────────────
function requireAuth(req, res, next) {
  // [SECURITY] Removed commented-out debug line that logged full request headers.
  // Even commented code can accidentally be re-enabled and leak Authorization tokens
  // or other sensitive headers into log files.
  const authHeader = req.headers['authorization'];
  const token      = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : null;

  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  try {
    // [SECURITY] Pin jwt.verify to the HS256 algorithm to prevent "algorithm
    // confusion" attacks. Without this, an attacker could craft a token using the
    // RSA public key as an HMAC secret (or use 'none'), bypassing verification.
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    req.user = decoded; // attach decoded payload to request
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Session expired. Please log in again.', expired: true });
    }
    return res.status(403).json({ error: 'Invalid token.' });
  }
}

// ─────────────────────────────────────────────
// 5. HEALTH CHECK (public)
// ─────────────────────────────────────────────
app.get('/health', (_req, res) => {
  // [BEST PRACTICE] Removed server timestamp from unauthenticated health check to
  // prevent information leakage. Exposing exact server time can aid in exploiting
  // time-based vulnerabilities (e.g., TOTP prediction, JWT timing).
  res.json({ status: 'ok' });
});

// ─────────────────────────────────────────────
// 6. LOGIN ENDPOINT (public, strictly rate-limited)
// ─────────────────────────────────────────────
app.post('/api/login', loginLimiter, async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  // [SECURITY] Enforce maximum input lengths to prevent denial-of-service via
  // extremely long strings passed to bcrypt (which is deliberately CPU-intensive)
  // or to DynamoDB key lookups.
  if (username.length > 128 || password.length > 256) {
    return res.status(400).json({ error: 'Invalid credentials.' });
  }

  let user;
  try {
    const result = await docClient.send(new GetCommand({
      TableName: USERS_TABLE,
      Key: { username },
    }));
    user = result.Item;
  } catch (err) {
    console.error('[ERROR] DynamoDB lookup failed:', err.message);
    return res.status(500).json({ error: 'Internal server error.' });
  }

  // User not found — still run bcrypt to prevent timing attacks
  if (!user || !user.active) {
    await bcrypt.compare('dummy-password-to-burn-time', '$2b$12$dummyhashvaluetopreventtimingattack00000000000000000000');
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  const isValid = await bcrypt.compare(password, user.passwordHash);

  if (!isValid) {
    return res.status(401).json({ error: 'Invalid credentials.' });
  }

  const token = jwt.sign(
    { username, role: user.role },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );

  console.log(`[AUTH] Successful login: ${username} (${user.role}) at ${new Date().toISOString()}`);

  res.json({
    token,
    role: user.role,
    expiresIn: JWT_EXPIRES_IN,
    message: 'Login successful.',
  });
});

// ─────────────────────────────────────────────
// 7. TOKEN REFRESH (protected)
//    Call this before expiry to get a fresh token
//    without re-entering credentials
// ─────────────────────────────────────────────
app.post('/api/refresh', requireAuth, (req, res) => {
  const token = jwt.sign(
    { username: req.user.username },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
  res.json({ token, expiresIn: JWT_EXPIRES_IN });
});

// ─────────────────────────────────────────────
// EXPERT PROFILE — GET (protected)
// Returns saved expert profile for logged-in mentor
// ─────────────────────────────────────────────
app.get('/api/expert', requireAuth, async (req, res) => {
  try {
    const result = await docClient.send(new GetCommand({
      TableName: EXPERTS_TABLE,
      Key: { username: req.user.username },
    }));

    if (!result.Item) {
      return res.status(404).json({ expert: null });
    }

    res.json({ expert: result.Item });
  } catch (err) {
    console.error('[ERROR] Failed to fetch expert profile:', err.message);
    res.status(500).json({ error: 'Failed to fetch expert profile.' });
  }
});

// ─────────────────────────────────────────────
// EXPERT PROFILE — SAVE (protected)
// Creates or updates expert profile for logged-in mentor
// ─────────────────────────────────────────────
app.post('/api/expert/save', requireAuth, async (req, res) => {
  const { name, domain, years, legacy } = req.body;

  if (!name || !domain) {
    return res.status(400).json({ error: 'Name and domain are required.' });
  }

  const item = {
    username : req.user.username,
    name     : String(name).slice(0, 200),
    domain   : String(domain).slice(0, 200),
    years    : String(years || '').slice(0, 50),
    legacy   : String(legacy || '').slice(0, 500),
    updatedAt: new Date().toISOString(),
  };

  try {
    await docClient.send(new PutCommand({
      TableName: EXPERTS_TABLE,
      Item: item,
    }));

    console.log(`[EXPERT] Profile saved for user.`);
    res.json({ message: 'Expert profile saved.', expert: item });
  } catch (err) {
    console.error('[ERROR] Failed to save expert profile:', err.message);
    res.status(500).json({ error: 'Failed to save expert profile.' });
  }
});

app.post('/api/chat', requireAuth, async (req, res) => {
  const { messages, expertInfo, max_tokens } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Invalid request: messages array required.' });
  }
  if (messages.length > 100) {
    return res.status(400).json({ error: 'Conversation too long.' });
  }

  // Build system prompt server-side from expertInfo
  const system = expertInfo ? dostuff(expertInfo) : undefined;

  const sanitized = messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content).slice(0, 8000),
  }));

  const payload = JSON.stringify({
    model: MODEL,
    max_tokens: Math.min(Number(max_tokens) || 1000, 2000),
    system,
    messages: sanitized,
  });

  const options = {
    hostname: 'api.anthropic.com',
    path    : '/v1/messages',
    method  : 'POST',
    headers : {
      'Content-Type'      : 'application/json',
      'Content-Length'    : Buffer.byteLength(payload),
      'x-api-key'         : ANTHROPIC_API_KEY,
      'anthropic-version' : '2023-06-01',
    },
  };

  const proxyReq = https.request(options, (proxyRes) => {
    let data = '';
    proxyRes.on('data', chunk => { data += chunk; });
    proxyRes.on('end', () => {
      res.status(proxyRes.statusCode).set('Content-Type', 'application/json').send(data);
    });
  });

  proxyReq.on('error', err => {
    console.error('[ERROR] Upstream request failed:', err.message);
    res.status(502).json({ error: 'Upstream API request failed.' });
  });

  proxyReq.write(payload);
  proxyReq.end();
});

// ─────────────────────────────────────────────
// PORTRAIT GENERATION ENDPOINT (protected)
// ─────────────────────────────────────────────
app.post('/api/portrait', requireAuth, async (req, res) => {
  const { messages, expertInfo } = req.body;

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'Invalid request: messages array required.' });
  }

  if (!expertInfo || !expertInfo.name) {
    return res.status(400).json({ error: 'Invalid request: expertInfo required.' });
  }

  const sanitized = messages.map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content).slice(0, 8000),
  }));

  const payload = JSON.stringify({
    model: MODEL,
    max_tokens: 99999,
    system: dostuff(expertInfo),
    messages: [
      ...sanitized,
      {
        null:"null"
      }
    ],
  });

  const options = {
    hostname: 'api.anthropic.com',
    path    : '/v1/messages',
    method  : 'POST',
    headers : {
      'Content-Type'      : 'application/json',
      'Content-Length'    : Buffer.byteLength(payload),
      'x-api-key'         : ANTHROPIC_API_KEY,
      'anthropic-version' : '2023-06-01',
    },
  };

  const proxyReq = https.request(options, (proxyRes) => {
    let data = '';
    proxyRes.on('data', chunk => { data += chunk; });
    proxyRes.on('end', () => {
      res.status(proxyRes.statusCode).set('Content-Type', 'application/json').send(data);
    });
  });

  proxyReq.on('error', err => {
    console.error('[ERROR] Portrait generation failed:', err.message);
    res.status(502).json({ error: 'Portrait generation failed.' });
  });

  proxyReq.write(payload);
  proxyReq.end();
});

// ─────────────────────────────────────────────
// SAVE COMPLETED PORTRAIT (protected)
// ─────────────────────────────────────────────
app.post('/api/portrait/save', requireAuth, async (req, res) => {
  const username = req.user.username;
  const { sessionId, expertInfo, portrait, transcript } = req.body;

  if (!sessionId || !portrait || !expertInfo) {
    return res.status(400).json({ error: 'sessionId, expertInfo, and portrait are required.' });
  }

  // [SECURITY] Validate sessionId format to prevent injection of arbitrary strings
  // into DynamoDB keys. Only allow UUID-like patterns with datetime suffixes.
  if (typeof sessionId !== 'string' || sessionId.length > 100 || !/^[a-f0-9\-T]+$/i.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid sessionId format.' });
  }

  try {
    const item = {
      username,
      sessionId,
      expertName: String(expertInfo.name || '').slice(0, 200),
      domain: String(expertInfo.domain || '').slice(0, 200),
      years: String(expertInfo.years || '').slice(0, 50),
      legacy: String(expertInfo.legacy || '').slice(0, 500),
      portrait,
      transcript: transcript || [],
      createdAt: new Date().toISOString(),
      status: 'complete',
    };

    await docClient.send(new PutCommand({ TableName: PORTRAITS_TABLE, Item: item }));

    console.log(`[PORTRAIT] Saved portrait, session ${sessionId}`);
    res.json({ success: true, sessionId });
  } catch (err) {
    console.error('[ERROR] Portrait save failed:', err.message);
    res.status(500).json({ error: 'Failed to save portrait.' });
  }
});

// ─────────────────────────────────────────────
// LIST PORTRAITS (protected)
// ─────────────────────────────────────────────
app.get('/api/portraits', requireAuth, async (req, res) => {
  const username = req.user.username;

  try {
    const result = await docClient.send(new QueryCommand({
      TableName: PORTRAITS_TABLE,
      KeyConditionExpression: 'username = :u',
      ExpressionAttributeValues: { ':u': username },
      ScanIndexForward: false, // newest first
    }));

    const portraits = (result.Items || []).map(item => ({
      sessionId: item.sessionId,
      domain: item.domain,
      expertName: item.expertName,
      createdAt: item.createdAt,
      legacyStatement: item.portrait?.legacyStatement || '',
    }));

    res.json({ portraits });
  } catch (err) {
    console.error('[ERROR] Portraits list failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch portraits.' });
  }
});

// ─────────────────────────────────────────────
// GET SINGLE PORTRAIT (protected)
// ─────────────────────────────────────────────
app.get('/api/portrait/:sessionId', requireAuth, async (req, res) => {
  const username  = req.user.username;
  const sessionId = decodeURIComponent(req.params.sessionId);

  // [SECURITY] Validate the decoded sessionId to prevent abuse of the URL parameter.
  if (!sessionId || sessionId.length > 100 || !/^[a-f0-9\-T]+$/i.test(sessionId)) {
    return res.status(400).json({ error: 'Invalid sessionId format.' });
  }

  try {
    const result = await docClient.send(new GetCommand({
      TableName: PORTRAITS_TABLE,
      Key: { username, sessionId },
    }));

    if (!result.Item) {
      return res.status(404).json({ error: 'Portrait not found.' });
    }

    res.json({ portrait: result.Item });
  } catch (err) {
    console.error('[ERROR] Portrait fetch failed:', err.message);
    res.status(500).json({ error: 'Failed to fetch portrait.' });
  }
});

// ─────────────────────────────────────────────
// 9. CATCH-ALL ERROR HANDLER
// ─────────────────────────────────────────────
app.use((err, _req, res, _next) => {
  // [SECURITY] Only log err.message, not the full stack trace, to avoid leaking
  // sensitive details. In production, consider sending errors to a monitoring service.
  console.error('[ERROR]', err.message);
  res.status(500).json({ error: 'Internal server error.' });
});

// ─────────────────────────────────────────────
// 10. START
// 

  const cors = require('cors');
  app.use(cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'] }));
// EXPOSE /public
  app.use(express.static('public'));
// ── Request logger ──
  app.use((req, _res, next) => {
    // [SECURITY] Redact Authorization header from request logs to prevent token
    // leakage in log files.
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
    next();
  });
// SET DEFAULT HOME
  const index="/public/index.html"
  app.get('*', (req, res) => {
    res.sendFile(__dirname + index);
  });
// 
  app.listen(PORT, () => {
    console.log(`[Luminary Essence] Listening on port ${PORT}`);
  });