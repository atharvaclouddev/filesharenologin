export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_LENGTH = 6;
export const MAX_CLIPBOARD_CHARS = 200_000;
export const MAX_CLIPBOARD_ITEMS = 100;
export const SQLITE_CHUNK_SIZE = 1024 * 1024; // 1 MB per chunk (< 2 MB DO limit)
export const MAX_SQLITE_FILE_SIZE = 25 * 1024 * 1024; // 25 MB fallback cap when Drive/R2 are disabled
export const MAX_R2_FILE_SIZE = 5 * 1024 * 1024 * 1024; // 5 GB when R2 is enabled
export const MAX_GDRIVE_FILE_SIZE = 5 * 1024 * 1024 * 1024; // 5 GB per file when Google Drive is enabled
export const GDRIVE_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (multiple of 256 KiB required by Google Drive API)

export const TTL_OPTIONS = {
  "1h": 3600 * 1000,
  "6h": 6 * 3600 * 1000,
  "24h": 24 * 3600 * 1000,
  "7d": 7 * 24 * 3600 * 1000,
};

const MIME_MAP = {
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  log: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  py: "text/plain; charset=utf-8",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  yml: "text/plain; charset=utf-8",
  yaml: "text/plain; charset=utf-8",
  sh: "text/plain; charset=utf-8",
  c: "text/plain; charset=utf-8",
  cpp: "text/plain; charset=utf-8",
  h: "text/plain; charset=utf-8",
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

export function normalizeCode(raw) {
  if (!raw) return "";
  return String(raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, CODE_LENGTH);
}

export function isValidCodeFormat(code) {
  if (code.length !== CODE_LENGTH) return false;
  for (let i = 0; i < code.length; i++) {
    if (!CODE_ALPHABET.includes(code[i])) return false;
  }
  return true;
}

export function generateRandomCode() {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

export function generateTokenHex(byteLen = 24) {
  const bytes = new Uint8Array(byteLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function sanitizeFilename(rawName) {
  const base = String(rawName || "")
    .replace(/\\/g, "/")
    .split("/")
    .pop()
    .replace(/[\x00-\x1f\x7f<>:"|?*]/g, "_")
    .trim()
    .replace(/^\.+/, "");
  if (!base || base === "." || base === "..") {
    return `file_${Date.now()}`;
  }
  return base.slice(0, 180);
}

export function guessMime(filename) {
  const idx = filename.lastIndexOf(".");
  if (idx === -1) return "application/octet-stream";
  const ext = filename.slice(idx + 1).toLowerCase();
  return MIME_MAP[ext] || "application/octet-stream";
}

export function formatBytes(size) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = Number(size) || 0;
  for (const unit of units) {
    if (val < 1024 || unit === "TB") {
      return unit === "B" ? `${Math.round(val)} B` : `${val.toFixed(1)} ${unit}`;
    }
    val /= 1024;
  }
  return `${size} B`;
}

export function formatTimestamp(ms = Date.now()) {
  return new Date(ms).toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "UTC",
  }) + " UTC";
}

export async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function getClientIp(request) {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff) return xff.split(",")[0].trim();
  return "127.0.0.1";
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(data), { status, headers });
}

// ----------------- Signed Unlock Cookie -----------------

async function hmacSign(payload, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      out[k] = v;
    }
  }
  return out;
}

export async function getUnlockedCodesFromCookie(request, secret) {
  try {
    const cookies = parseCookies(request.headers.get("Cookie"));
    const raw = cookies.cs_unlock;
    if (!raw) return [];
    const decoded = decodeURIComponent(raw);
    const dotIdx = decoded.lastIndexOf(".");
    if (dotIdx <= 0) return [];
    const payload = decoded.slice(0, dotIdx);
    const sig = decoded.slice(dotIdx + 1);
    const expected = await hmacSign(payload, secret);
    if (sig.length !== expected.length) return [];
    // Constant-time comparison
    let diff = 0;
    for (let i = 0; i < sig.length; i++) {
      diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    if (diff !== 0) return [];
    const parsed = JSON.parse(payload);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function buildUnlockSetCookie(codes, secret, requestUrl) {
  const unique = [...new Set(codes)].slice(-20);
  const payload = JSON.stringify(unique);
  const sig = await hmacSign(payload, secret);
  const val = encodeURIComponent(`${payload}.${sig}`);
  const isHttps = new URL(requestUrl).protocol === "https:";
  return `cs_unlock=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${isHttps ? "; Secure" : ""}`;
}
