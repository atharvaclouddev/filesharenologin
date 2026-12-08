import {
  createEmptyDriveFile,
  createSessionFolder,
  deleteDriveItem,
  initDriveResumableUpload,
  isGDriveEnabled,
  streamDriveFile,
  uploadDriveChunk,
} from "./gdrive.js";
import { RateLimiter } from "./rate_limiter.js";
import { SessionRoom } from "./session_room.js";
import {
  GDRIVE_CHUNK_SIZE,
  MAX_GDRIVE_FILE_SIZE,
  MAX_R2_FILE_SIZE,
  MAX_SQLITE_FILE_SIZE,
  SQLITE_CHUNK_SIZE,
  TTL_OPTIONS,
  buildUnlockSetCookie,
  generateRandomCode,
  generateTokenHex,
  getClientIp,
  getUnlockedCodesFromCookie,
  guessMime,
  isValidCodeFormat,
  jsonResponse,
  normalizeCode,
  sha256Hex,
} from "./utils.js";
import { createZipStream } from "./zip.js";

export { RateLimiter, SessionRoom };

let cachedCookieSecret = null;

async function getCookieSecret(env) {
  if (env.COOKIE_SECRET) return env.COOKIE_SECRET;
  if (cachedCookieSecret) return cachedCookieSecret;
  const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("global"));
  const res = await stub.fetch("https://do/secret");
  const data = await res.json();
  cachedCookieSecret = data.secret;
  return cachedCookieSecret;
}

function getRateLimiterStub(env) {
  return env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("global"));
}

function getRoomStub(env, code) {
  return env.SESSION_ROOM.get(env.SESSION_ROOM.idFromName(code));
}

async function getCreatorHashHeader(request) {
  const token = request.headers.get("X-Creator-Token") || "";
  if (!token) return {};
  return { "X-Creator-Hash": await sha256Hex(token) };
}

function makeSqliteFileStream(roomStub, fileName, chunkCount) {
  let idx = 0;
  return new ReadableStream({
    async pull(controller) {
      if (idx >= chunkCount) {
        controller.close();
        return;
      }
      const res = await roomStub.fetch(
        `https://do/files/chunk?name=${encodeURIComponent(fileName)}&idx=${idx}`
      );
      if (!res.ok) {
        controller.error(new Error(`Missing chunk ${idx} for ${fileName}`));
        return;
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      controller.enqueue(bytes);
      idx++;
    },
  });
}

async function ensureSessionDriveFolder(env, roomStub, code, existingFolderId) {
  if (existingFolderId) return existingFolderId;
  const folderId = await createSessionFolder(env, code);
  await roomStub.fetch("https://do/set-drive-folder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ driveFolderId: folderId }),
  });
  return folderId;
}

async function storeFileBytesToRoom(env, roomStub, code, driveFolderId, creatorHeaders, allocatedName, r2Key, mime, bodyStream, contentLengthHeader) {
  if (isGDriveEnabled(env)) {
    const size = Number(contentLengthHeader || 0);
    if (size > MAX_GDRIVE_FILE_SIZE) {
      return jsonResponse({ error: "File exceeds 5 GB upload limit." }, 413);
    }
    const folderId = await ensureSessionDriveFolder(env, roomStub, code, driveFolderId);
    let driveFile;
    if (size === 0) {
      driveFile = await createEmptyDriveFile(env, folderId, allocatedName, mime);
    } else {
      const uploadUri = await initDriveResumableUpload(env, folderId, allocatedName, mime, size);
      const uploaded = await uploadDriveChunk(uploadUri, bodyStream, 0, size, size);
      if (!uploaded.done || !uploaded.file?.id) {
        return jsonResponse({ error: "Google Drive upload did not finalize." }, 502);
      }
      driveFile = uploaded.file;
    }

    return roomStub.fetch("https://do/files/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...creatorHeaders },
      body: JSON.stringify({
        name: allocatedName,
        r2_key: driveFile.id,
        storage_mode: "gdrive",
        size,
        mime,
      }),
    });
  }

  if (env.BUCKET) {
    const obj = await env.BUCKET.put(r2Key, bodyStream, {
      httpMetadata: { contentType: mime },
    });
    const commitRes = await roomStub.fetch("https://do/files/commit", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...creatorHeaders },
      body: JSON.stringify({
        name: allocatedName,
        r2_key: r2Key,
        size: obj ? obj.size : Number(contentLengthHeader || 0),
        mime,
      }),
    });
    return commitRes;
  }

  // Fallback without R2: chunk into 1 MB SQLite BLOBs inside SessionRoom DO
  const declaredLen = Number(contentLengthHeader || 0);
  if (declaredLen > MAX_SQLITE_FILE_SIZE) {
    return jsonResponse(
      { error: "File exceeds 25 MB limit (enable R2 bucket in wrangler.toml for up to 5 GB files)." },
      413
    );
  }

  const reader = bodyStream.getReader();
  let pendingParts = [];
  let pendingLen = 0;
  let chunkIdx = 0;
  let totalBytes = 0;

  const takeBytes = (count) => {
    const out = new Uint8Array(count);
    let offset = 0;
    while (offset < count && pendingParts.length > 0) {
      const head = pendingParts[0];
      const need = count - offset;
      if (head.length <= need) {
        out.set(head, offset);
        offset += head.length;
        pendingParts.shift();
      } else {
        out.set(head.subarray(0, need), offset);
        pendingParts[0] = head.subarray(need);
        offset += need;
      }
    }
    pendingLen -= count;
    return out;
  };

  const flushChunk = async (bytes) => {
    const res = await roomStub.fetch(
      `https://do/files/chunk?name=${encodeURIComponent(allocatedName)}&idx=${chunkIdx}`,
      {
        method: "POST",
        headers: creatorHeaders,
        body: bytes,
      }
    );
    if (!res.ok) {
      throw new Error("Chunk storage failed");
    }
    chunkIdx++;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.length === 0) continue;

    totalBytes += value.length;
    if (totalBytes > MAX_SQLITE_FILE_SIZE) {
      return jsonResponse(
        { error: "File exceeds 25 MB limit (enable R2 bucket in wrangler.toml for up to 5 GB files)." },
        413
      );
    }

    pendingParts.push(value);
    pendingLen += value.length;

    while (pendingLen >= SQLITE_CHUNK_SIZE) {
      await flushChunk(takeBytes(SQLITE_CHUNK_SIZE));
    }
  }

  if (pendingLen > 0 || chunkIdx === 0) {
    await flushChunk(takeBytes(pendingLen));
  }

  return roomStub.fetch("https://do/files/commit-inline", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...creatorHeaders },
    body: JSON.stringify({
      name: allocatedName,
      size: totalBytes,
      mime,
      chunk_count: chunkIdx,
    }),
  });
}

async function serveHtmlWithAttributes(request, env, attrs, status = 200, extraHeaders = {}) {
  const assetUrl = new URL("/index.html", request.url);
  const assetRes = await env.ASSETS.fetch(new Request(assetUrl));
  const rewritten = new HTMLRewriter()
    .on("body", {
      element(el) {
        if (attrs.initialCode !== undefined) {
          el.setAttribute("data-initial-code", attrs.initialCode);
        }
        if (attrs.initialError !== undefined) {
          el.setAttribute("data-initial-error", attrs.initialError);
        }
      },
    })
    .transform(assetRes);

  const headers = new Headers(rewritten.headers);
  headers.set("Cache-Control", "no-store");
  for (const [k, v] of Object.entries(extraHeaders)) {
    headers.set(k, v);
  }
  return new Response(rewritten.body, { status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // Direct session invite link: GET /s/:code
    if (request.method === "GET" && path.startsWith("/s/")) {
      const rawCode = path.slice(3).split("/")[0];
      const ip = getClientIp(request);
      const limiter = getRateLimiterStub(env);

      const checkRes = await limiter.fetch("https://do/check", {
        method: "POST",
        body: JSON.stringify({ ip }),
      });
      const { limited } = await checkRes.json();
      if (limited) {
        return serveHtmlWithAttributes(
          request,
          env,
          {
            initialCode: "",
            initialError: "Too many invalid code attempts. Please wait a minute.",
          },
          429
        );
      }

      const code = normalizeCode(rawCode);
      if (!isValidCodeFormat(code)) {
        await limiter.fetch("https://do/fail", {
          method: "POST",
          body: JSON.stringify({ ip }),
        });
        return serveHtmlWithAttributes(
          request,
          env,
          {
            initialCode: "",
            initialError: `Session '${rawCode}' not found or has expired.`,
          },
          404
        );
      }

      const roomStub = getRoomStub(env, code);
      const stateRes = await roomStub.fetch("https://do/state");
      if (!stateRes.ok) {
        await limiter.fetch("https://do/fail", {
          method: "POST",
          body: JSON.stringify({ ip }),
        });
        return serveHtmlWithAttributes(
          request,
          env,
          {
            initialCode: "",
            initialError: `Session '${code}' not found or has expired.`,
          },
          404
        );
      }

      await limiter.fetch("https://do/clear", {
        method: "POST",
        body: JSON.stringify({ ip }),
      });

      const secret = await getCookieSecret(env);
      const unlocked = await getUnlockedCodesFromCookie(request, secret);
      const setCookie = await buildUnlockSetCookie([...unlocked, code], secret, request.url);

      return serveHtmlWithAttributes(
        request,
        env,
        { initialCode: code, initialError: "" },
        200,
        { "Set-Cookie": setCookie }
      );
    }

    // API Status
    if (request.method === "GET" && path === "/api/status") {
      const hasDrive = isGDriveEnabled(env);
      const hasR2 = Boolean(env.BUCKET);
      let storageBackend = "durable-object-sqlite";
      let maxFileSize = MAX_SQLITE_FILE_SIZE;
      let chunkThreshold = 25 * 1024 * 1024;
      let chunkSize = 10 * 1024 * 1024;

      if (hasDrive) {
        storageBackend = "gdrive";
        maxFileSize = MAX_GDRIVE_FILE_SIZE;
        chunkThreshold = GDRIVE_CHUNK_SIZE;
        chunkSize = GDRIVE_CHUNK_SIZE;
      } else if (hasR2) {
        storageBackend = "r2";
        maxFileSize = MAX_R2_FILE_SIZE;
      }

      return jsonResponse({
        runtime: "cloudflare-workers",
        storage_backend: storageBackend,
        max_file_size: maxFileSize,
        multipart_threshold: chunkThreshold,
        multipart_chunk_size: chunkSize,
        public_base: url.origin,
      });
    }

    // Create New Session: POST /api/sessions
    if (request.method === "POST" && path === "/api/sessions") {
      let ttlKey = "24h";
      let allowGuestEdits = true;
      let initialClipboard = "";
      let formFiles = [];

      const contentType = request.headers.get("Content-Type") || "";
      if (contentType.includes("multipart/form-data")) {
        const form = await request.formData();
        ttlKey = String(form.get("ttl") || "24h");
        allowGuestEdits = String(form.get("allow_guest_edits") || "true").toLowerCase() === "true";
        initialClipboard = String(form.get("clipboard") || "").trim();
        formFiles = form.getAll("files").filter((f) => f && typeof f === "object" && "arrayBuffer" in f && f.name);
      } else {
        const body = await request.json().catch(() => ({}));
        ttlKey = String(body.ttl || "24h");
        allowGuestEdits = body.allow_guest_edits !== undefined ? Boolean(body.allow_guest_edits) : true;
        initialClipboard = String(body.clipboard || "").trim();
      }

      if (!TTL_OPTIONS[ttlKey]) ttlKey = "24h";
      const ttlMs = TTL_OPTIONS[ttlKey];
      const creatorToken = generateTokenHex(24);
      const creatorTokenHash = await sha256Hex(creatorToken);

      let code = null;
      let roomStub = null;
      let sessionPayload = null;

      for (let attempt = 0; attempt < 25; attempt++) {
        const candidate = generateRandomCode();
        const stub = getRoomStub(env, candidate);
        const initRes = await stub.fetch("https://do/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: candidate,
            ttlMs,
            ttlLabel: ttlKey,
            allowGuestEdits,
            creatorTokenHash,
            initialClipboard,
          }),
        });
        if (initRes.status === 201) {
          code = candidate;
          roomStub = stub;
          sessionPayload = (await initRes.json()).session;
          break;
        }
      }

      if (!code) {
        return jsonResponse({ error: "Could not allocate unique session code. Try again." }, 503);
      }

      const creatorHeaders = { "X-Creator-Hash": creatorTokenHash };
      let driveFolderId = "";
      if (isGDriveEnabled(env)) {
        try {
          driveFolderId = await ensureSessionDriveFolder(env, roomStub, code, "");
        } catch (err) {
          await roomStub.fetch("https://do/destroy", {
            method: "DELETE",
            headers: creatorHeaders,
          });
          return jsonResponse({ error: err.message || "Could not create Google Drive folder." }, 502);
        }
      }

      // Support multipart upload directly in POST /api/sessions if provided
      for (const file of formFiles) {
        const reserveRes = await roomStub.fetch("https://do/files/reserve", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: JSON.stringify({ filename: file.name }),
        });
        if (!reserveRes.ok) continue;
        const { name: allocatedName, r2_key: r2Key } = await reserveRes.json();
        const mime = file.type || guessMime(allocatedName);
        const commitRes = await storeFileBytesToRoom(
          env,
          roomStub,
          code,
          driveFolderId,
          creatorHeaders,
          allocatedName,
          r2Key,
          mime,
          file.stream(),
          file.size
        );
        if (commitRes.ok) {
          const d = await commitRes.json();
          if (d.session) sessionPayload = d.session;
        }
      }

      const secret = await getCookieSecret(env);
      const unlocked = await getUnlockedCodesFromCookie(request, secret);
      const setCookie = await buildUnlockSetCookie([...unlocked, code], secret, request.url);

      return jsonResponse(
        {
          success: true,
          code,
          creator_token: creatorToken,
          share_url: `${url.origin}/s/${code}`,
          session: sessionPayload,
        },
        201,
        { "Set-Cookie": setCookie }
      );
    }

    // Join Session: POST /api/sessions/join
    if (request.method === "POST" && path === "/api/sessions/join") {
      const ip = getClientIp(request);
      const limiter = getRateLimiterStub(env);

      const checkRes = await limiter.fetch("https://do/check", {
        method: "POST",
        body: JSON.stringify({ ip }),
      });
      const { limited } = await checkRes.json();
      if (limited) {
        return jsonResponse(
          { error: "Too many wrong codes. Please wait 60 seconds before trying again." },
          429
        );
      }

      const body = await request.json().catch(() => ({}));
      const code = normalizeCode(body.code || "");
      if (!isValidCodeFormat(code)) {
        await limiter.fetch("https://do/fail", {
          method: "POST",
          body: JSON.stringify({ ip }),
        });
        return jsonResponse({ error: "Enter a valid 6-character session code." }, 400);
      }

      const roomStub = getRoomStub(env, code);
      const creatorHeaders = await getCreatorHashHeader(request);
      const stateRes = await roomStub.fetch("https://do/state", { headers: creatorHeaders });
      if (!stateRes.ok) {
        await limiter.fetch("https://do/fail", {
          method: "POST",
          body: JSON.stringify({ ip }),
        });
        return jsonResponse(
          { error: "Session not found or expired. Double-check the code." },
          404
        );
      }

      await limiter.fetch("https://do/clear", {
        method: "POST",
        body: JSON.stringify({ ip }),
      });

      const { session: sessionPayload } = await stateRes.json();
      const secret = await getCookieSecret(env);
      const unlocked = await getUnlockedCodesFromCookie(request, secret);
      const setCookie = await buildUnlockSetCookie([...unlocked, code], secret, request.url);

      return jsonResponse(
        { success: true, code, session: sessionPayload },
        200,
        { "Set-Cookie": setCookie }
      );
    }

    // Session-scoped API routes: /api/sessions/:code...
    const match = path.match(/^\/api\/sessions\/([A-Za-z0-9-]+)(\/.*)?$/);
    if (match) {
      const code = normalizeCode(match[1]);
      const subPath = match[2] || "";

      if (!isValidCodeFormat(code)) {
        return jsonResponse({ error: "Invalid session code" }, 400);
      }

      const secret = await getCookieSecret(env);
      const unlocked = await getUnlockedCodesFromCookie(request, secret);
      if (!unlocked.includes(code)) {
        return jsonResponse({ error: "Join this session with the access code first" }, 403);
      }

      const roomStub = getRoomStub(env, code);
      const creatorHeaders = await getCreatorHashHeader(request);

      // GET /api/sessions/:code
      if (request.method === "GET" && subPath === "") {
        const res = await roomStub.fetch("https://do/state", { headers: creatorHeaders });
        return new Response(res.body, {
          status: res.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }

      // Single-stream upload: PUT /api/sessions/:code/files/upload?name=...
      if (request.method === "PUT" && subPath === "/files/upload") {
        const rawName = url.searchParams.get("name") || `file_${Date.now()}`;
        const mime = url.searchParams.get("mime") || guessMime(rawName);
        const reserveRes = await roomStub.fetch("https://do/files/reserve", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: JSON.stringify({ filename: rawName }),
        });
        if (!reserveRes.ok) {
          return new Response(reserveRes.body, {
            status: reserveRes.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        const { name: allocatedName, r2_key: r2Key, drive_folder_id: driveFolderId } = await reserveRes.json();

        if (!request.body) {
          return jsonResponse({ error: "Empty request body" }, 400);
        }

        const commitRes = await storeFileBytesToRoom(
          env,
          roomStub,
          code,
          driveFolderId,
          creatorHeaders,
          allocatedName,
          r2Key,
          mime,
          request.body,
          request.headers.get("Content-Length")
        );
        return new Response(commitRes.body, {
          status: commitRes.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }

      // Unified Chunked Upload Init (Google Drive resumable OR R2 multipart):
      if (request.method === "POST" && (subPath === "/files/chunked/init" || subPath === "/files/multipart/init")) {
        const hasDrive = isGDriveEnabled(env);
        if (!hasDrive && !env.BUCKET) {
          return jsonResponse({ error: "Google Drive or R2 is required for large chunked uploads." }, 400);
        }
        const body = await request.json().catch(() => ({}));
        const rawName = body.name || `file_${Date.now()}`;
        const mime = body.mime || guessMime(rawName);
        const totalSize = Number(body.size || 0);
        if (hasDrive && totalSize > MAX_GDRIVE_FILE_SIZE) {
          return jsonResponse({ error: "File exceeds 5 GB limit." }, 413);
        }

        const reserveRes = await roomStub.fetch("https://do/files/reserve", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: JSON.stringify({ filename: rawName }),
        });
        if (!reserveRes.ok) {
          return new Response(reserveRes.body, {
            status: reserveRes.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        const { name: allocatedName, r2_key: r2Key, drive_folder_id: existingFolderId } = await reserveRes.json();

        if (hasDrive) {
          const folderId = await ensureSessionDriveFolder(env, roomStub, code, existingFolderId);
          const uploadUri = await initDriveResumableUpload(env, folderId, allocatedName, mime, totalSize);
          const uploadId = generateTokenHex(16);
          await roomStub.fetch("https://do/files/pending", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...creatorHeaders },
            body: JSON.stringify({
              upload_id: uploadId,
              file_name: allocatedName,
              mime,
              size: totalSize,
              storage_mode: "gdrive",
              target_uri: uploadUri,
            }),
          });
          return jsonResponse({
            name: allocatedName,
            mime,
            uploadId,
            storage_mode: "gdrive",
            chunkSize: GDRIVE_CHUNK_SIZE,
          });
        }

        const upload = await env.BUCKET.createMultipartUpload(r2Key, {
          httpMetadata: { contentType: mime },
        });
        await roomStub.fetch("https://do/files/pending", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: JSON.stringify({
            upload_id: upload.uploadId,
            file_name: allocatedName,
            mime,
            size: totalSize,
            storage_mode: "r2",
            target_uri: r2Key,
          }),
        });
        return jsonResponse({
          name: allocatedName,
          r2_key: r2Key,
          mime,
          uploadId: upload.uploadId,
          storage_mode: "r2",
          chunkSize: 10 * 1024 * 1024,
        });
      }

      // Unified Chunked Upload Part:
      if (request.method === "PUT" && (subPath === "/files/chunked/part" || subPath === "/files/multipart/part")) {
        const uploadId = url.searchParams.get("uploadId") || "";
        if (!uploadId) {
          return jsonResponse({ error: "Missing uploadId" }, 400);
        }
        const pendRes = await roomStub.fetch(
          `https://do/files/pending?upload_id=${encodeURIComponent(uploadId)}`
        );
        if (!pendRes.ok) {
          return jsonResponse({ error: "Upload session not found or expired" }, 404);
        }
        const { pending } = await pendRes.json();

        if (pending.storage_mode === "gdrive") {
          const start = Number(url.searchParams.get("start") || "0");
          const end = Number(url.searchParams.get("end") || "0");
          if (end <= start || end > pending.size) {
            return jsonResponse({ error: "Invalid byte range" }, 400);
          }
          const result = await uploadDriveChunk(pending.target_uri, request.body, start, end, pending.size);
          if (result.done) {
            await roomStub.fetch(`https://do/files/pending?upload_id=${encodeURIComponent(uploadId)}`, {
              method: "DELETE",
              headers: creatorHeaders,
            });
            const commitRes = await roomStub.fetch("https://do/files/commit", {
              method: "POST",
              headers: { "Content-Type": "application/json", ...creatorHeaders },
              body: JSON.stringify({
                name: pending.file_name,
                r2_key: result.file.id,
                storage_mode: "gdrive",
                size: pending.size,
                mime: pending.mime,
              }),
            });
            const commitData = await commitRes.json();
            return jsonResponse({ done: true, ...commitData }, commitRes.status);
          }
          return jsonResponse({ done: false });
        }

        if (!env.BUCKET) {
          return jsonResponse({ error: "R2 bucket not configured" }, 400);
        }
        const partNumber = Number(url.searchParams.get("partNumber") || "0");
        if (partNumber < 1) {
          return jsonResponse({ error: "Invalid partNumber" }, 400);
        }
        const upload = env.BUCKET.resumeMultipartUpload(pending.target_uri, uploadId);
        const uploadedPart = await upload.uploadPart(partNumber, request.body);
        return jsonResponse({
          partNumber: uploadedPart.partNumber,
          etag: uploadedPart.etag,
        });
      }

      // Unified Chunked Upload Complete (only needed for R2; Google Drive auto-completes on final chunk):
      if (request.method === "POST" && (subPath === "/files/chunked/complete" || subPath === "/files/multipart/complete")) {
        const body = await request.json().catch(() => ({}));
        const { uploadId, parts, size } = body;
        const pendRes = await roomStub.fetch(
          `https://do/files/pending?upload_id=${encodeURIComponent(uploadId || "")}`
        );
        if (!pendRes.ok) {
          return jsonResponse({ error: "Upload session not found" }, 404);
        }
        const { pending } = await pendRes.json();
        if (pending.storage_mode === "r2") {
          if (!env.BUCKET) return jsonResponse({ error: "R2 bucket not configured" }, 400);
          const upload = env.BUCKET.resumeMultipartUpload(pending.target_uri, uploadId);
          await upload.complete(parts || []);
          await roomStub.fetch(`https://do/files/pending?upload_id=${encodeURIComponent(uploadId)}`, {
            method: "DELETE",
            headers: creatorHeaders,
          });
          const commitRes = await roomStub.fetch("https://do/files/commit", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...creatorHeaders },
            body: JSON.stringify({
              name: pending.file_name,
              r2_key: pending.target_uri,
              storage_mode: "r2",
              size: size || pending.size,
              mime: pending.mime,
            }),
          });
          return new Response(commitRes.body, {
            status: commitRes.status,
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
          });
        }
        return jsonResponse({ error: "Unsupported storage mode completion" }, 400);
      }

      // Download All ZIP: GET /api/sessions/:code/download-all
      if (request.method === "GET" && subPath === "/download-all") {
        const stateRes = await roomStub.fetch("https://do/state", { headers: creatorHeaders });
        if (!stateRes.ok) {
          return jsonResponse({ error: "Session not found or expired" }, 404);
        }
        const { session: sessionPayload } = await stateRes.json();
        const entries = (sessionPayload.files || []).map((file) => ({
          name: file.name,
          openStream: async () => {
            if (file.storage_mode === "gdrive") {
              const gRes = await streamDriveFile(env, file.r2_key);
              return gRes ? gRes.body : null;
            }
            if (file.storage_mode === "r2" && env.BUCKET) {
              const obj = await env.BUCKET.get(file.r2_key);
              return obj ? obj.body : null;
            }
            return makeSqliteFileStream(roomStub, file.name, file.chunk_count || 0);
          },
        }));

        const zipStream = createZipStream(entries);
        return new Response(zipStream, {
          status: 200,
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="CodeShare_${code}.zip"`,
            "Cache-Control": "no-store",
          },
        });
      }

      // File Download / Preview / Delete: /api/sessions/:code/files/:filename
      if (subPath.startsWith("/files/") && subPath !== "/files/upload") {
        const filename = decodeURIComponent(subPath.slice("/files/".length));

        if (request.method === "GET") {
          const metaRes = await roomStub.fetch(
            `https://do/files/meta?name=${encodeURIComponent(filename)}`
          );
          if (!metaRes.ok) {
            return jsonResponse({ error: "File not found" }, 404);
          }
          const { file } = await metaRes.json();
          const inline = url.searchParams.get("inline") === "1";
          const disposition = inline ? "inline" : "attachment";
          const safeHeaderName = file.name.replace(/"/g, '\\"');
          const headers = {
            "Content-Type": file.mime || "application/octet-stream",
            "Content-Disposition": `${disposition}; filename="${safeHeaderName}"`,
            "Cache-Control": "no-store",
          };

          if (file.storage_mode === "gdrive") {
            const gRes = await streamDriveFile(env, file.r2_key);
            if (!gRes) return jsonResponse({ error: "File missing from Google Drive" }, 404);
            headers["Content-Length"] = String(file.size);
            return new Response(gRes.body, { status: 200, headers });
          }

          if (file.storage_mode === "r2" && env.BUCKET) {
            const obj = await env.BUCKET.get(file.r2_key);
            if (!obj) return jsonResponse({ error: "File missing from storage" }, 404);
            headers["Content-Length"] = String(obj.size);
            return new Response(obj.body, { status: 200, headers });
          }

          headers["Content-Length"] = String(file.size);
          return new Response(
            makeSqliteFileStream(roomStub, file.name, file.chunk_count || 0),
            { status: 200, headers }
          );
        }

        if (request.method === "DELETE") {
          const delRes = await roomStub.fetch(
            `https://do/files?name=${encodeURIComponent(filename)}`,
            { method: "DELETE", headers: creatorHeaders }
          );
          const payload = await delRes.json();
          if (delRes.ok) {
            if (payload.deleted_storage_mode === "gdrive" && payload.deleted_key) {
              await deleteDriveItem(env, payload.deleted_key);
            } else if (payload.deleted_r2_key && env.BUCKET) {
              await env.BUCKET.delete(payload.deleted_r2_key);
            }
          }
          return jsonResponse(payload, delRes.status);
        }
      }

      // Clipboard Add: POST /api/sessions/:code/clipboard
      if (request.method === "POST" && subPath === "/clipboard") {
        const bodyText = await request.text();
        const res = await roomStub.fetch("https://do/clipboard", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: bodyText,
        });
        return new Response(res.body, {
          status: res.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }

      // Clipboard Delete: DELETE /api/sessions/:code/clipboard/:id
      if (request.method === "DELETE" && subPath.startsWith("/clipboard/")) {
        const clipId = decodeURIComponent(subPath.slice("/clipboard/".length));
        const res = await roomStub.fetch(
          `https://do/clipboard?id=${encodeURIComponent(clipId)}`,
          { method: "DELETE", headers: creatorHeaders }
        );
        return new Response(res.body, {
          status: res.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }

      // Update Settings: PATCH /api/sessions/:code/settings
      if (request.method === "PATCH" && subPath === "/settings") {
        const bodyText = await request.text();
        const res = await roomStub.fetch("https://do/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: bodyText,
        });
        return new Response(res.body, {
          status: res.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }

      // Destroy Session: DELETE /api/sessions/:code
      if (request.method === "DELETE" && subPath === "") {
        const res = await roomStub.fetch("https://do/destroy", {
          method: "DELETE",
          headers: creatorHeaders,
        });
        const data = await res.json();
        if (!res.ok) return jsonResponse(data, res.status);

        const remaining = unlocked.filter((c) => c !== code);
        const setCookie = await buildUnlockSetCookie(remaining, secret, request.url);
        return jsonResponse(data, 200, { "Set-Cookie": setCookie });
      }

      return jsonResponse({ error: "API route not found" }, 404);
    }

    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "API route not found" }, 404);
    }

    // Fallback to static assets (`public/`)
    return env.ASSETS.fetch(request);
  },
};
