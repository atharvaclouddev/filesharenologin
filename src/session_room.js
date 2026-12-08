import { DurableObject } from "cloudflare:workers";
import { deleteDriveItem, isGDriveEnabled } from "./gdrive.js";
import {
  MAX_CLIPBOARD_CHARS,
  MAX_CLIPBOARD_ITEMS,
  formatBytes,
  formatTimestamp,
  generateTokenHex,
  guessMime,
  jsonResponse,
  sanitizeFilename,
} from "./utils.js";

export class SessionRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  ensureSchema() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        code TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        created_at_display TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        ttl_label TEXT NOT NULL,
        allow_guest_edits INTEGER NOT NULL,
        creator_token_hash TEXT NOT NULL,
        drive_folder_id TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS clipboard_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE NOT NULL,
        text TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at TEXT NOT NULL,
        chars INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files_meta (
        name TEXT PRIMARY KEY,
        storage_mode TEXT NOT NULL,
        r2_key TEXT NOT NULL,
        size INTEGER NOT NULL,
        mime TEXT NOT NULL,
        modified TEXT NOT NULL,
        uploaded_at INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS file_chunks (
        file_name TEXT NOT NULL,
        chunk_idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (file_name, chunk_idx)
      );
      CREATE TABLE IF NOT EXISTS pending_uploads (
        upload_id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        storage_mode TEXT NOT NULL,
        target_uri TEXT NOT NULL
      );
    `);
    try {
      this.ctx.storage.sql.exec("ALTER TABLE room_meta ADD COLUMN drive_folder_id TEXT NOT NULL DEFAULT ''");
    } catch {
      // Column already exists
    }
  }

  getMeta() {
    return (
      this.ctx.storage.sql.exec("SELECT * FROM room_meta WHERE id = 1").toArray()[0] ||
      null
    );
  }

  async ensureActiveRoom() {
    const meta = this.getMeta();
    if (!meta) return null;
    if (meta.expires_at && Date.now() > meta.expires_at) {
      await this.wipeAll(meta.code);
      return null;
    }
    return meta;
  }

  async wipeAll(codeHint = null) {
    const meta = this.getMeta();
    const code = codeHint || meta?.code;

    if (meta?.drive_folder_id && isGDriveEnabled(this.env)) {
      try {
        await deleteDriveItem(this.env, meta.drive_folder_id);
      } catch (err) {
        console.error("Google Drive cleanup error:", err);
      }
    }

    if (this.env.BUCKET && code) {
      try {
        const prefix = `sessions/${code}/`;
        let cursor = undefined;
        do {
          const listed = await this.env.BUCKET.list({ prefix, cursor });
          if (listed.objects.length > 0) {
            await this.env.BUCKET.delete(listed.objects.map((o) => o.key));
          }
          cursor = listed.truncated ? listed.cursor : undefined;
        } while (cursor);
      } catch (err) {
        console.error("R2 cleanup error:", err);
      }
    }

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.ensureSchema();
  }

  async alarm() {
    await this.wipeAll();
  }

  allocateUniqueName(rawName) {
    const clean = sanitizeFilename(rawName);
    const existing = new Set(
      this.ctx.storage.sql
        .exec("SELECT name FROM files_meta")
        .toArray()
        .map((r) => r.name)
    );
    if (!existing.has(clean)) return clean;

    const dot = clean.lastIndexOf(".");
    const stem = dot > 0 ? clean.slice(0, dot) : clean;
    const suffix = dot > 0 ? clean.slice(dot) : "";
    let counter = 1;
    while (existing.has(`${stem}_${counter}${suffix}`)) {
      counter++;
    }
    return `${stem}_${counter}${suffix}`;
  }

  buildPayload(meta, isCreator) {
    const files = this.ctx.storage.sql
      .exec(
        "SELECT name, storage_mode, r2_key, size, mime, modified, uploaded_at, chunk_count FROM files_meta ORDER BY uploaded_at DESC"
      )
      .toArray()
      .map((f) => ({
        name: f.name,
        storage_mode: f.storage_mode,
        r2_key: f.r2_key,
        size: f.size,
        size_formatted: formatBytes(f.size),
        modified: f.modified,
        mime: f.mime,
        chunk_count: f.chunk_count,
      }));

    const clipboard = this.ctx.storage.sql
      .exec("SELECT id, text, author, created_at, chars FROM clipboard_items ORDER BY seq DESC")
      .toArray();

    const totalSize = files.reduce((acc, f) => acc + (f.size || 0), 0);
    const remainingSeconds = Math.max(0, Math.floor((meta.expires_at - Date.now()) / 1000));
    const allowGuestEdits = Boolean(meta.allow_guest_edits);

    return {
      code: meta.code,
      created_at: meta.created_at_display,
      expires_at: Math.floor(meta.expires_at / 1000),
      ttl_label: meta.ttl_label,
      remaining_seconds: remainingSeconds,
      allow_guest_edits: allowGuestEdits,
      is_creator: isCreator,
      can_edit: isCreator || allowGuestEdits,
      files,
      file_count: files.length,
      total_size_formatted: formatBytes(totalSize),
      clipboard,
      clipboard_count: clipboard.length,
    };
  }

  checkCreator(meta, creatorHash) {
    if (!creatorHash || !meta?.creator_token_hash) return false;
    return creatorHash === meta.creator_token_hash;
  }

  async fetch(request) {
    this.ensureSchema();
    const url = new URL(request.url);
    const path = url.pathname;
    const creatorHash = request.headers.get("X-Creator-Hash") || "";

    // Create / Initialize Room
    if (request.method === "POST" && path === "/init") {
      const existing = await this.ensureActiveRoom();
      if (existing) {
        return jsonResponse({ error: "Code collision" }, 409);
      }

      const body = await request.json();
      const now = Date.now();
      const expiresAt = now + body.ttlMs;

      this.ctx.storage.sql.exec(
        `INSERT INTO room_meta (
          id, code, created_at, created_at_display, expires_at, ttl_label, allow_guest_edits, creator_token_hash, drive_folder_id
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        body.code,
        now,
        formatTimestamp(now),
        expiresAt,
        body.ttlLabel,
        body.allowGuestEdits ? 1 : 0,
        body.creatorTokenHash,
        body.driveFolderId || ""
      );

      if (body.initialClipboard) {
        const text = String(body.initialClipboard).trim().slice(0, MAX_CLIPBOARD_CHARS);
        if (text) {
          this.ctx.storage.sql.exec(
            "INSERT INTO clipboard_items (id, text, author, created_at, chars) VALUES (?, ?, ?, ?, ?)",
            generateTokenHex(6),
            text,
            "Host",
            formatTimestamp(now),
            text.length
          );
        }
      }

      await this.ctx.storage.setAlarm(expiresAt);
      const meta = this.getMeta();
      return jsonResponse({ session: this.buildPayload(meta, true) }, 201);
    }

    // All remaining endpoints require an active room
    const meta = await this.ensureActiveRoom();
    if (!meta) {
      return jsonResponse({ error: "Session not found or expired" }, 404);
    }
    const isCreator = this.checkCreator(meta, creatorHash);
    const canEdit = isCreator || Boolean(meta.allow_guest_edits);

    // Get room state
    if (request.method === "GET" && path === "/state") {
      return jsonResponse({ session: this.buildPayload(meta, isCreator) });
    }

    // Reserve filename & verify write permission
    if (request.method === "POST" && path === "/files/reserve") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const { filename } = await request.json();
      const allocatedName = this.allocateUniqueName(filename);
      const r2Key = `sessions/${meta.code}/files/${allocatedName}`;
      return jsonResponse({
        name: allocatedName,
        r2_key: r2Key,
        drive_folder_id: meta.drive_folder_id || "",
      });
    }

    if (request.method === "POST" && path === "/set-drive-folder") {
      const { driveFolderId } = await request.json();
      this.ctx.storage.sql.exec(
        "UPDATE room_meta SET drive_folder_id = ? WHERE id = 1",
        driveFolderId || ""
      );
      return jsonResponse({ ok: true });
    }

    // Store & inspect pending chunked upload (avoids trusting upload URLs from client)
    if (request.method === "POST" && path === "/files/pending") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const { upload_id, file_name, mime, size, storage_mode, target_uri } = await request.json();
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO pending_uploads (upload_id, file_name, mime, size, storage_mode, target_uri)
         VALUES (?, ?, ?, ?, ?, ?)`,
        upload_id,
        file_name,
        mime,
        size,
        storage_mode,
        target_uri
      );
      return jsonResponse({ ok: true });
    }

    if (request.method === "GET" && path === "/files/pending") {
      const uploadId = url.searchParams.get("upload_id") || "";
      const row = this.ctx.storage.sql
        .exec("SELECT * FROM pending_uploads WHERE upload_id = ?", uploadId)
        .toArray()[0];
      if (!row) return jsonResponse({ error: "Upload session not found" }, 404);
      return jsonResponse({ pending: row });
    }

    if (request.method === "DELETE" && path === "/files/pending") {
      const uploadId = url.searchParams.get("upload_id") || "";
      this.ctx.storage.sql.exec("DELETE FROM pending_uploads WHERE upload_id = ?", uploadId);
      return jsonResponse({ ok: true });
    }

    // Commit R2 or Google Drive file metadata
    if (request.method === "POST" && path === "/files/commit") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const { name, r2_key, size, mime, storage_mode } = await request.json();
      const mode = storage_mode === "gdrive" ? "gdrive" : "r2";
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO files_meta (name, storage_mode, r2_key, size, mime, modified, uploaded_at, chunk_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
        name,
        mode,
        r2_key,
        size,
        mime || guessMime(name),
        formatTimestamp(now),
        now
      );
      return jsonResponse({ success: true, session: this.buildPayload(meta, isCreator) });
    }

    // Store inline SQLite file chunk (fallback when R2 is not bound)
    if (request.method === "POST" && path === "/files/chunk") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const name = url.searchParams.get("name");
      const idx = Number(url.searchParams.get("idx"));
      const buf = new Uint8Array(await request.arrayBuffer());
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO file_chunks (file_name, chunk_idx, data) VALUES (?, ?, ?)",
        name,
        idx,
        buf
      );
      return jsonResponse({ ok: true });
    }

    // Commit inline SQLite file metadata
    if (request.method === "POST" && path === "/files/commit-inline") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const { name, size, mime, chunk_count } = await request.json();
      const now = Date.now();
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO files_meta (name, storage_mode, r2_key, size, mime, modified, uploaded_at, chunk_count)
         VALUES (?, 'sqlite', '', ?, ?, ?, ?, ?)`,
        name,
        size,
        mime || guessMime(name),
        formatTimestamp(now),
        now,
        chunk_count
      );
      return jsonResponse({ success: true, session: this.buildPayload(meta, isCreator) });
    }

    // Get single file metadata
    if (request.method === "GET" && path === "/files/meta") {
      const name = url.searchParams.get("name") || "";
      const row = this.ctx.storage.sql
        .exec("SELECT * FROM files_meta WHERE name = ?", name)
        .toArray()[0];
      if (!row) return jsonResponse({ error: "File not found" }, 404);
      return jsonResponse({ file: row });
    }

    // Get inline SQLite chunk bytes
    if (request.method === "GET" && path === "/files/chunk") {
      const name = url.searchParams.get("name") || "";
      const idx = Number(url.searchParams.get("idx") || "0");
      const row = this.ctx.storage.sql
        .exec("SELECT data FROM file_chunks WHERE file_name = ? AND chunk_idx = ?", name, idx)
        .toArray()[0];
      if (!row) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(row.data), {
        headers: { "Content-Type": "application/octet-stream" },
      });
    }

    // Delete file metadata (and inline chunks if any)
    if (request.method === "DELETE" && path === "/files") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const name = url.searchParams.get("name") || "";
      const row = this.ctx.storage.sql
        .exec("SELECT * FROM files_meta WHERE name = ?", name)
        .toArray()[0];
      if (!row) return jsonResponse({ error: "File not found" }, 404);

      this.ctx.storage.sql.exec("DELETE FROM files_meta WHERE name = ?", name);
      this.ctx.storage.sql.exec("DELETE FROM file_chunks WHERE file_name = ?", name);

      return jsonResponse({
        success: true,
        deleted_storage_mode: row.storage_mode,
        deleted_key: row.r2_key,
        deleted_r2_key: row.storage_mode === "r2" ? row.r2_key : null,
        session: this.buildPayload(meta, isCreator),
      });
    }

    // Add clipboard snippet
    if (request.method === "POST" && path === "/clipboard") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const body = await request.json();
      const text = String(body.text || "").trim().slice(0, MAX_CLIPBOARD_CHARS);
      if (!text) {
        return jsonResponse({ error: "Clipboard text cannot be empty" }, 400);
      }

      const id = generateTokenHex(6);
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO clipboard_items (id, text, author, created_at, chars) VALUES (?, ?, ?, ?, ?)",
        id,
        text,
        isCreator ? "Host" : "Guest",
        formatTimestamp(now),
        text.length
      );

      // Keep newest MAX_CLIPBOARD_ITEMS
      this.ctx.storage.sql.exec(
        `DELETE FROM clipboard_items
         WHERE seq NOT IN (SELECT seq FROM clipboard_items ORDER BY seq DESC LIMIT ?)`,
        MAX_CLIPBOARD_ITEMS
      );

      return jsonResponse({
        success: true,
        session: this.buildPayload(meta, isCreator),
      });
    }

    // Delete clipboard snippet
    if (request.method === "DELETE" && path === "/clipboard") {
      if (!canEdit) {
        return jsonResponse({ error: "This session is read-only for guests." }, 403);
      }
      const clipId = url.searchParams.get("id") || "";
      this.ctx.storage.sql.exec("DELETE FROM clipboard_items WHERE id = ?", clipId);
      return jsonResponse({
        success: true,
        session: this.buildPayload(meta, isCreator),
      });
    }

    // Update settings (creator only)
    if (request.method === "PATCH" && path === "/settings") {
      if (!isCreator) {
        return jsonResponse({ error: "Only the session creator can change settings." }, 403);
      }
      const body = await request.json();
      if (typeof body.allow_guest_edits === "boolean") {
        this.ctx.storage.sql.exec(
          "UPDATE room_meta SET allow_guest_edits = ? WHERE id = 1",
          body.allow_guest_edits ? 1 : 0
        );
      }
      const updated = this.getMeta();
      return jsonResponse({
        success: true,
        session: this.buildPayload(updated, true),
      });
    }

    // Destroy room immediately (creator only)
    if (request.method === "DELETE" && path === "/destroy") {
      if (!isCreator) {
        return jsonResponse({ error: "Only the session creator can destroy this session." }, 403);
      }
      await this.wipeAll(meta.code);
      return jsonResponse({ success: true });
    }

    return jsonResponse({ error: "Not found" }, 404);
  }
}
