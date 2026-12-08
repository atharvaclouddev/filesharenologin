const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const ROOT_FOLDER_NAME = "CodeShare_Sessions";

let memToken = null; // { accessToken, expiresAt }
let memRootFolderId = null;

export function isGDriveEnabled(env) {
  return Boolean(
    env &&
      env.GDRIVE_CLIENT_ID &&
      env.GDRIVE_CLIENT_SECRET &&
      env.GDRIVE_REFRESH_TOKEN
  );
}

function getSysStub(env) {
  return env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("global"));
}

async function getCachedKV(env, key) {
  try {
    const res = await getSysStub(env).fetch(`https://do/kv?k=${encodeURIComponent(key)}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data.value ?? null;
  } catch {
    return null;
  }
}

async function setCachedKV(env, key, value) {
  try {
    await getSysStub(env).fetch("https://do/kv", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ k: key, v: value }),
    });
  } catch {
    // non-fatal cache write error
  }
}

export async function getDriveAccessToken(env, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && memToken && memToken.expiresAt - now > 120_000) {
    return memToken.accessToken;
  }

  if (!forceRefresh) {
    const cachedRaw = await getCachedKV(env, "gdrive_token");
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw);
        if (parsed.accessToken && parsed.expiresAt - now > 120_000) {
          memToken = parsed;
          return parsed.accessToken;
        }
      } catch {
        // ignore bad cache
      }
    }
  }

  const body = new URLSearchParams({
    client_id: env.GDRIVE_CLIENT_ID,
    client_secret: env.GDRIVE_CLIENT_SECRET,
    refresh_token: env.GDRIVE_REFRESH_TOKEN,
    grant_type: "refresh_token",
  });

  const res = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google OAuth token refresh failed (${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = await res.json();
  const tokenObj = {
    accessToken: data.access_token,
    expiresAt: now + Number(data.expires_in || 3600) * 1000,
  };
  memToken = tokenObj;
  await setCachedKV(env, "gdrive_token", JSON.stringify(tokenObj));
  return tokenObj.accessToken;
}

async function driveFetch(env, url, options = {}, retryAuth = true) {
  const token = await getDriveAccessToken(env, false);
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);

  let res = await fetch(url, { ...options, headers });
  if (res.status === 401 && retryAuth) {
    const freshToken = await getDriveAccessToken(env, true);
    headers.set("Authorization", `Bearer ${freshToken}`);
    res = await fetch(url, { ...options, headers });
  }
  return res;
}

export async function ensureRootFolder(env) {
  if (memRootFolderId) return memRootFolderId;

  const cachedId = await getCachedKV(env, "gdrive_root_folder_id");
  if (cachedId) {
    const verifyRes = await driveFetch(
      env,
      `${DRIVE_API}/files/${encodeURIComponent(cachedId)}?fields=id,trashed`
    );
    if (verifyRes.ok) {
      const info = await verifyRes.json();
      if (!info.trashed) {
        memRootFolderId = cachedId;
        return cachedId;
      }
    }
  }

  const query = `name='${ROOT_FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const listRes = await driveFetch(
    env,
    `${DRIVE_API}/files?q=${encodeURIComponent(query)}&fields=files(id,name)&pageSize=1`
  );
  if (listRes.ok) {
    const listData = await listRes.json();
    if (listData.files && listData.files.length > 0) {
      memRootFolderId = listData.files[0].id;
      await setCachedKV(env, "gdrive_root_folder_id", memRootFolderId);
      return memRootFolderId;
    }
  }

  const createRes = await driveFetch(env, `${DRIVE_API}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: ROOT_FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (!createRes.ok) {
    throw new Error(`Could not create root Drive folder (${createRes.status})`);
  }
  const created = await createRes.json();
  memRootFolderId = created.id;
  await setCachedKV(env, "gdrive_root_folder_id", memRootFolderId);
  return memRootFolderId;
}

export async function createSessionFolder(env, code) {
  const parentId = await ensureRootFolder(env);
  let res = await driveFetch(env, `${DRIVE_API}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: `CodeShare_${code}`,
      mimeType: "application/vnd.google-apps.folder",
      parents: [parentId],
    }),
  });

  // If cached root folder was deleted externally, heal and retry once
  if (res.status === 404) {
    memRootFolderId = null;
    await setCachedKV(env, "gdrive_root_folder_id", "");
    const freshParent = await ensureRootFolder(env);
    res = await driveFetch(env, `${DRIVE_API}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `CodeShare_${code}`,
        mimeType: "application/vnd.google-apps.folder",
        parents: [freshParent],
      }),
    });
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Drive folder creation failed (${res.status}): ${errText.slice(0, 180)}`);
  }
  const folder = await res.json();
  return folder.id;
}

export async function deleteDriveItem(env, fileOrFolderId) {
  if (!fileOrFolderId || !isGDriveEnabled(env)) return true;
  const res = await driveFetch(
    env,
    `${DRIVE_API}/files/${encodeURIComponent(fileOrFolderId)}`,
    { method: "DELETE" }
  );
  // 204/200 deleted, 404 already gone
  return res.ok || res.status === 404;
}

export async function createEmptyDriveFile(env, folderId, name, mime) {
  const res = await driveFetch(env, `${DRIVE_API}/files`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name,
      mimeType: mime || "application/octet-stream",
      parents: [folderId],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Google Drive empty file creation failed (${res.status}): ${errText.slice(0, 180)}`);
  }
  return res.json();
}

export async function initDriveResumableUpload(env, folderId, name, mime, totalSize) {
  const headers = {
    "Content-Type": "application/json; charset=UTF-8",
    "X-Upload-Content-Type": mime || "application/octet-stream",
  };
  if (Number.isFinite(totalSize) && totalSize >= 0) {
    headers["X-Upload-Content-Length"] = String(totalSize);
  }

  const res = await driveFetch(
    env,
    `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,size,mimeType`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name,
        mimeType: mime || "application/octet-stream",
        parents: [folderId],
      }),
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Drive upload init failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const uploadUri = res.headers.get("Location");
  if (!uploadUri) {
    throw new Error("Google Drive did not return a resumable upload Location header");
  }
  return uploadUri;
}

export async function uploadDriveChunk(uploadUri, bodyStream, start, end, totalSize) {
  const chunkLen = end - start;
  const res = await fetch(uploadUri, {
    method: "PUT",
    headers: {
      "Content-Length": String(chunkLen),
      "Content-Range": `bytes ${start}-${end - 1}/${totalSize}`,
    },
    body: bodyStream,
  });

  if (res.status === 308) {
    return { done: false };
  }
  if (res.ok) {
    const file = await res.json();
    return { done: true, file };
  }
  const errText = await res.text();
  throw new Error(`Google Drive chunk upload failed (${res.status}): ${errText.slice(0, 200)}`);
}

export async function streamDriveFile(env, driveFileId) {
  const res = await driveFetch(
    env,
    `${DRIVE_API}/files/${encodeURIComponent(driveFileId)}?alt=media`
  );
  if (!res.ok) {
    return null;
  }
  return res;
}
