# Luminary — Backend Proxy Server v1.1

Secure Node.js proxy with full authentication for the Luminary Second Brain Interview Engine.

---

## Authentication Model

```
1. node create-password-hash.js   →  generates PASSWORD_HASH (bcrypt)
                                     and JWT_SECRET (random 48-byte string)

2. User visits site                →  sees login screen

3. POST /api/login                 →  bcrypt compares submitted password
                                     against PASSWORD_HASH in env vars
                                     ✅ issues signed JWT (8-hour expiry)

4. POST /api/chat                  →  requireAuth middleware validates JWT
                                     ✅ forwards to Anthropic API
                                     ❌ 401 if token missing or expired
```

**No database needed.** The only persistent secrets are environment variables.
The plain-text password is never stored anywhere — only the one-way bcrypt hash.

---

## Quick Start

### 1. Install dependencies
```bash
npm install
```

### 2. Generate your password hash + JWT secret
```bash
node create-password-hash.js
```
You'll be prompted for a username and password. Copy the output into your `.env` file.

### 3. Encrypt your Anthropic API key
```bash
node encrypt-key.js
```

### 4. Configure environment
```bash
cp .env.example .env
# Edit .env and fill in all values
```

Set `ENCRYPTION_SECRET` as an OS environment variable (NOT in .env):
```bash
export ENCRYPTION_SECRET="your-passphrase"
```

### 5. Run
```bash
npm start          # production
npm run dev        # development (auto-restart)
```

---

## Environment Variables

| Variable | Where to store | Description |
|---|---|---|
| `AUTH_USERNAME` | `.env` | Your login username |
| `PASSWORD_HASH` | `.env` | bcrypt hash from `create-password-hash.js` |
| `JWT_SECRET` | `.env` | Random signing secret from `create-password-hash.js` |
| `JWT_EXPIRES_IN` | `.env` | Token lifetime (default: `8h`) |
| `ANTHROPIC_API_KEY_ENCRYPTED` | `.env` | Encrypted key from `encrypt-key.js` |
| `ENCRYPTION_SECRET` | **OS env var only** | Passphrase to decrypt the API key |
| `ALLOWED_ORIGINS` | `.env` | Comma-separated allowed frontend domains |
| `PORT` | `.env` | Server port (default: 3000) |

---

## Changing Your Password

Just run the hash generator again and update `PASSWORD_HASH` in your environment:
```bash
node create-password-hash.js
# Update PASSWORD_HASH in .env or Lambda env vars
# Restart the server
```

---

## Security Checklist

- [ ] `.env` is in `.gitignore` — never committed to git
- [ ] `ENCRYPTION_SECRET` is set as OS env var, not in `.env`
- [ ] `ALLOWED_ORIGINS` set to your real domain (not `*`) in production
- [ ] Server behind Nginx/Caddy with valid SSL certificate
- [ ] Firewall blocks direct access to port 3000
- [ ] Billing alert set in AWS console

---

## File Structure

```
luminary-backend/
├── server.js                 # Express proxy + auth server
├── encrypt-key.js            # Encrypt your Anthropic API key
├── create-password-hash.js   # Generate bcrypt password hash + JWT secret
├── package.json
├── .env.example              # Template — copy to .env
├── .gitignore
└── public/
    └── index.html            # Frontend with login screen
```
