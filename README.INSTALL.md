Local Setup — Step by Step
## Step 1 — Install dependencies
```bash
cd ~/Luminary-Essence-public/luminary-backend
rm -rf node_modules/

#
npm config set package-lock-only true

# production
npm ci

# development
npm install
```
### Step 2 — Encrypt your Anthropic API key
```bash
node encrypt-key.js
```
- Paste your API key when prompted (`sk-ant-...`)
- Choose an encryption passphrase (any strong phrase — you'll need it in Step 5)
- Copy the output line that starts with `ANTHROPIC_API_KEY_ENCRYPTED=...`


### Step 3 — Create your login credentials
```bash
node create-password-hash.js
```
- Choose a username and password for the login screen
- Copy all three output lines:
  - `AUTH_USERNAME=...`
  - `PASSWORD_HASH=...`
  - `JWT_SECRET=...`


### Step 4 — Create your .env file
```bash
cp .env.example .env
```

Open `.env` in VSCode and fill it in — paste in everything from Steps 2 and 3:
```bash
PORT=3000
ANTHROPIC_API_KEY_ENCRYPTED=<ANTHROPIC_API_KEY_ENCRYPTED>
AUTH_USERNAME=<AUTH_USERNAME>
PASSWORD_HASH=<PASSWORD_HASH>
JWT_SECRET=<JWT_SECRET>
JWT_EXPIRES_IN=8h
ALLOWED_ORIGINS=*
```
Leave `ENCRYPTION_SECRET` out of `.env` — it's passed separately at startup (Step 5).


### Step 5 — Start the server
```bash
LOCAL_DEV=1 ENCRYPTION_SECRET="$ENCRYPTION_SECRET" nodemon server.js
```

You should see:
```bash
[OK] API key decrypted.
[OK] Auth system ready.
[Luminary Proxy] Listening on port 3000
```

### Step 6 — Open the app
In your browser, open:
http://localhost:3000


Quick reference — what each file does  
| File | Purpose | Run it |
|-|-|-|
|encrypt-key.js | Encrypts your Anthropic API key | Once | 
|create-password-hash.js | Generates login credentials | Once (or to change password) | 
|env | Holds all config values | Edit manually | 
|server.js | The proxy server | Every time you develop | 
|public/index.htmlThe frontendOpen in browser | 

### If anything goes wrong
- "Missing ANTHROPIC_API_KEY_ENCRYPTED" → Check .env has the full encrypted string with no line breaks
- "Failed to decrypt API key" → Your ENCRYPTION_SECRET passphrase doesn't match what you used in Step 2
- Login fails with correct password → Restart the server after editing .env — it only reads env vars at startup
- Fetch errors in browser → Confirm the server is running and showing "Listening on port 3000"