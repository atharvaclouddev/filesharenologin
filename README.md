# CodeShare (`filesharenologin`) — Cloudflare Workers Edition

Loginless, 6-character code-protected file & clipboard sharing on **Cloudflare Workers + Durable Objects (SQLite)** with optional **15 GB Google Drive** storage.

## Storage Backends (Automatic Priority)
1. **Google Drive (15 GB Free, Recommended when secrets are set):**
   - Creates `CodeShare_Sessions/CodeShare_<CODE>/` when each session starts.
   - Uploads files `> 8 MB` via **8 MB Resumable Upload chunks** (bypasses Cloudflare's 100 MB request cap).
   - Permanently deletes the room's Google Drive folder (`DELETE` bypassing Trash) automatically when the session expires (`alarm()`) or when you click **End & Delete Room** so your 15 GB stays free.
2. **Cloudflare R2 (`[[r2_buckets]]` if enabled in `wrangler.toml`):** Up to 5 GB per file via 10 MB multipart uploads.
3. **Zero-Config Fallback (Durable Object SQLite):** Up to 25 MB per file stored in 1 MB SQLite chunks inside `SessionRoom` (no Google Drive or R2 setup needed).

---

## Connect Your 15 GB Google Drive (5-Minute Setup)

1. Open [Google Cloud Console](https://console.cloud.google.com/), create a project (e.g., `codeshare`), and enable **Google Drive API**.
2. Go to **Google Auth Platform → Audience** (or **OAuth consent screen**):
   - Choose **External** → fill App Name & your email.
   - Click **Publish App** (leave unverified — this stops Google from expiring your refresh token every 7 days).
   - Add your email under Test users if keeping Testing mode.
3. Go to **Clients → Create Client → Web application**:
   - Under **Authorized redirect URIs**, add: `https://developers.google.com/oauthplayground`
   - Copy your **Client ID** (`GDRIVE_CLIENT_ID`) and **Client Secret** (`GDRIVE_CLIENT_SECRET`).
4. Open [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/):
   - Click the gear icon (top right) → check **Use your own OAuth credentials** → paste your Client ID & Client Secret.
   - In Step 1, enter scope: `https://www.googleapis.com/auth/drive.file` *(restricts CodeShare strictly to folders/files it creates — never touches your personal files!)* → click **Authorize APIs**.
   - In Step 2, click **Exchange authorization code for tokens** → copy the **Refresh token** (`GDRIVE_REFRESH_TOKEN`).
5. Save the 3 secrets in Cloudflare (either via CLI or **Cloudflare Dashboard → Worker Settings → Variables and Secrets**):
   ```bash
   cd /home/weeknd/codeshare-worker
   npx wrangler secret put GDRIVE_CLIENT_ID
   npx wrangler secret put GDRIVE_CLIENT_SECRET
   npx wrangler secret put GDRIVE_REFRESH_TOKEN
   ```
6. Deploy:
   ```bash
   npm run deploy
   ```
