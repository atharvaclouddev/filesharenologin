# CodeShare (Cloudflare Workers Edition)

Loginless, 6-character code-protected file and clipboard sharing running 100% serverlessly on **Cloudflare Workers + Durable Objects (SQLite) + R2**.

## Architecture
- **Workers Static Assets (`public/`)**: Serves HTML, CSS, JS, and QR code generator from Cloudflare's edge CDN.
- **Durable Objects SQLite (`SessionRoom`, `RateLimiter`)**: Strongly consistent room metadata, clipboard snippets, automatic TTL expiration alarms (`setAlarm`), and per-IP brute-force rate limiting (`CF-Connecting-IP`). Works on the **Workers Free Plan**.
- **R2 Bucket (`codeshare-files`, optional)**: Streams file uploads & downloads with **automatic 10 MB multipart chunking** for files > 25 MB (bypassing Cloudflare's 100 MB request cap). If R2 is commented out in `wrangler.toml`, it automatically falls back to chunked Durable Object SQLite storage (up to 25 MB per file).
- **Streaming `.zip` Export**: Pure JavaScript `STORE` ZIP `ReadableStream` (`src/zip.js`) with zero external runtime dependencies.

## Quick Setup & Deploy

1. **Install dependencies:**
   ```bash
   cd /home/weeknd/codeshare-worker
   npm install
   ```

2. **Log in to Cloudflare:**
   ```bash
   npx wrangler login
   ```

3. **Create the R2 bucket** *(recommended for large files; free 10 GB/month)*:
   ```bash
   npx wrangler r2 bucket create codeshare-files
   ```
   *(If you haven't activated R2 on your Cloudflare account and don't want to add a payment method yet, simply comment out the `[[r2_buckets]]` block in `wrangler.toml` — CodeShare will automatically use Durable Object SQLite storage for files up to 25 MB.)*

4. **(Optional) Set a custom cookie signing secret:**
   ```bash
   npx wrangler secret put COOKIE_SECRET
   ```
   *(If skipped, CodeShare automatically generates and persists a cryptographic secret on first boot.)*

5. **Run locally (`wrangler dev`) or Deploy (`wrangler deploy`):**
   ```bash
   npm run dev
   npm run deploy
   ```
