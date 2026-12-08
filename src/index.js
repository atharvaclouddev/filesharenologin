import { RateLimiter } from "./rate_limiter.js";
import { SessionRoom } from "./session_room.js";
import {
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

async function storeFileBytesToRoom(env, roomStub, creatorHeaders, allocatedName, r2Key, mime, bodyStream, contentLengthHeader) {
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
      const hasR2 = Boolean(env.BUCKET);
      return jsonResponse({
        runtime: "cloudflare-workers",
        storage_backend: hasR2 ? "r2" : "durable-object-sqlite",
        max_file_size: hasR2 ? MAX_R2_FILE_SIZE : MAX_SQLITE_FILE_SIZE,
        multipart_threshold: 25 * 1024 * 1024,
        multipart_chunk_size: 10 * 1024 * 1024,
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

      // Support multipart upload directly in POST /api/sessions if provided
      const creatorHeaders = { "X-Creator-Hash": creatorTokenHash };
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
        const { name: allocatedName, r2_key: r2Key } = await reserveRes.json();

        if (!request.body) {
          return jsonResponse({ error: "Empty request body" }, 400);
        }

        const commitRes = await storeFileBytesToRoom(
          env,
          roomStub,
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

      // R2 Multipart Init: POST /api/sessions/:code/files/multipart/init
      if (request.method === "POST" && subPath === "/files/multipart/init") {
        if (!env.BUCKET) {
          return jsonResponse({ error: "R2 bucket is required for multipart uploads." }, 400);
        }
        const body = await request.json().catch(() => ({}));
        const rawName = body.name || `file_${Date.now()}`;
        const mime = body.mime || guessMime(rawName);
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
        const { name: allocatedName, r2_key: r2Key } = await reserveRes.json();
        const upload = await env.BUCKET.createMultipartUpload(r2Key, {
          httpMetadata: { contentType: mime },
        });
        return jsonResponse({
          name: allocatedName,
          r2_key: r2Key,
          mime,
          uploadId: upload.uploadId,
        });
      }

      // R2 Multipart Part: PUT /api/sessions/:code/files/multipart/part
      if (request.method === "PUT" && subPath === "/files/multipart/part") {
        if (!env.BUCKET) {
          return jsonResponse({ error: "R2 bucket not configured" }, 400);
        }
        const r2Key = url.searchParams.get("r2Key") || "";
        const uploadId = url.searchParams.get("uploadId") || "";
        const partNumber = Number(url.searchParams.get("partNumber") || "0");
        if (!r2Key.startsWith(`sessions/${code}/files/`) || !uploadId || partNumber < 1) {
          return jsonResponse({ error: "Invalid multipart parameters" }, 400);
        }
        const upload = env.BUCKET.resumeMultipartUpload(r2Key, uploadId);
        const uploadedPart = await upload.uploadPart(partNumber, request.body);
        return jsonResponse({
          partNumber: uploadedPart.partNumber,
          etag: uploadedPart.etag,
        });
      }

      // R2 Multipart Complete: POST /api/sessions/:code/files/multipart/complete
      if (request.method === "POST" && subPath === "/files/multipart/complete") {
        if (!env.BUCKET) {
          return jsonResponse({ error: "R2 bucket not configured" }, 400);
        }
        const body = await request.json().catch(() => ({}));
        const { name, r2_key: r2Key, mime, size, uploadId, parts } = body;
        if (!r2Key || !r2Key.startsWith(`sessions/${code}/files/`)) {
          return jsonResponse({ error: "Invalid R2 key" }, 400);
        }
        const upload = env.BUCKET.resumeMultipartUpload(r2Key, uploadId);
        await upload.complete(parts || []);
        const commitRes = await roomStub.fetch("https://do/files/commit", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...creatorHeaders },
          body: JSON.stringify({ name, r2_key: r2Key, size, mime }),
        });
        return new Response(commitRes.body, {
          status: commitRes.status,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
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
          if (delRes.ok && payload.deleted_r2_key && env.BUCKET) {
            await env.BUCKET.delete(payload.deleted_r2_key);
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
