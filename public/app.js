const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CREATOR_TOKENS_KEY = 'codeshare_creator_tokens';
const RECENT_SESSIONS_KEY = 'codeshare_recent_sessions';
const THEME_STORAGE_KEY = 'codeshare_theme';

const SUN_ICON_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square"><circle cx="12" cy="12" r="4"></circle><line x1="12" y1="2" x2="12" y2="5"></line><line x1="12" y1="19" x2="12" y2="22"></line><line x1="2" y1="12" x2="5" y2="12"></line><line x1="19" y1="12" x2="22" y2="12"></line><line x1="4.9" y1="4.9" x2="7.1" y2="7.1"></line><line x1="16.9" y1="16.9" x2="19.1" y2="19.1"></line><line x1="16.9" y1="7.1" x2="19.1" y2="4.9"></line><line x1="4.9" y1="19.1" x2="7.1" y2="16.9"></line></svg>';
const MOON_ICON_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square"><path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11z"></path></svg>';

const state = {
    code: null,
    session: null,
    queuedFiles: [],
    pollTimer: null,
    countdownTimer: null,
    network: null,
    activeTab: 'files',
    lastFilesSig: '',
    lastClipSig: '',
    prevJoinValue: '',
    isJoining: false,
    scrambleTimers: [],
    lastQrCode: '',
};

const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ----------------- Boot & Init -----------------

document.addEventListener('DOMContentLoaded', async () => {
    syncThemeUI(document.documentElement.getAttribute('data-theme') || 'light');

    setupDropzone('createDropzone', 'createFileInput', 'createDropTitle', 'Drop files here', (files) => {
        for (const f of files) {
            state.queuedFiles.push(f);
        }
        renderQueuedFiles();
    });

    setupDropzone('sessionDropzone', 'sessionFileInput', 'sessionDropTitle', 'Drop more files here', (files) => {
        uploadFilesToSession(files);
    });

    setupJoinTiles();

    const clipComposer = document.getElementById('sessionClipboardInput');
    clipComposer.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            addClipboardSnippet();
        }
    });

    await fetchNetworkStatus();
    renderRecentSessions();

    const initialCode = (document.body.dataset.initialCode || '').trim();
    const initialError = (document.body.dataset.initialError || '').trim();

    if (initialError) {
        showBannerError('landingError', initialError);
    }

    if (initialCode) {
        enterSessionWorkspace(initialCode);
    }
});

// ----------------- Theme Toggle (Light / Dark) -----------------

function syncThemeUI(theme) {
    const isDark = theme === 'dark';
    const btn = document.getElementById('themeToggleBtn');
    const iconEl = document.getElementById('themeToggleIcon');
    const textEl = document.getElementById('themeToggleText');
    const metaTheme = document.querySelector('meta[name="theme-color"]');

    if (iconEl) iconEl.innerHTML = isDark ? SUN_ICON_SVG : MOON_ICON_SVG;
    if (textEl) textEl.textContent = isDark ? 'Light' : 'Dark';
    if (btn) {
        btn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
        btn.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
    }
    if (metaTheme) metaTheme.setAttribute('content', isDark ? '#0c0c0c' : '#111111');
}

function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
        localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
        // ignore storage restrictions
    }
    syncThemeUI(next);
}

// ----------------- Split-Flap Tiles Engine -----------------

function triggerTileFlip(tile) {
    if (prefersReducedMotion()) return;
    tile.classList.remove('is-flipping');
    void tile.offsetWidth;
    tile.classList.add('is-flipping');
}

function focusJoinInput() {
    const input = document.getElementById('joinCodeInput');
    if (input) input.focus();
}

function setupJoinTiles() {
    const input = document.getElementById('joinCodeInput');
    const shell = input?.closest('.flap-input-shell');
    const tiles = Array.from(document.querySelectorAll('#joinFlapBoard .flap-tile'));
    if (!input || !shell || !tiles.length) return;

    const syncTiles = (val, prevVal) => {
        for (let i = 0; i < 6; i++) {
            const tile = tiles[i];
            const charEl = tile.querySelector('.flap-char');
            const ch = val[i] || '';
            const prevCh = prevVal[i] || '';

            tile.classList.toggle('is-filled', Boolean(ch));
            tile.classList.toggle('is-empty', !ch);
            tile.classList.toggle('is-cursor', i === Math.min(val.length, 5));

            if (ch !== prevCh) {
                charEl.textContent = ch || '·';
                triggerTileFlip(tile);
            }
        }
    };

    input.addEventListener('focus', () => {
        shell.classList.add('is-focused');
        syncTiles(input.value, input.value);
    });

    input.addEventListener('blur', () => {
        shell.classList.remove('is-focused');
    });

    input.addEventListener('input', () => {
        const clean = input.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        if (input.value !== clean) input.value = clean;

        showBannerError('joinError', '');
        syncTiles(clean, state.prevJoinValue);
        state.prevJoinValue = clean;

        if (clean.length === 6 && !state.isJoining) {
            quickJoinCode(clean);
        }
    });

    syncTiles('', '');
}

function clearScrambleTimers() {
    for (const id of state.scrambleTimers) {
        clearInterval(id);
        clearTimeout(id);
    }
    state.scrambleTimers = [];
}

function setRoomTilesStatic(code) {
    clearScrambleTimers();
    const tiles = document.querySelectorAll('#roomFlapBoard .flap-tile');
    for (let i = 0; i < tiles.length; i++) {
        const ch = code[i] || '-';
        tiles[i].querySelector('.flap-char').textContent = ch;
        tiles[i].classList.add('is-filled');
        tiles[i].classList.remove('is-empty', 'is-flipping');
    }
}

function animateRoomTilesReveal(code) {
    clearScrambleTimers();
    const tiles = Array.from(document.querySelectorAll('#roomFlapBoard .flap-tile'));
    if (!tiles.length) return;

    if (prefersReducedMotion()) {
        setRoomTilesStatic(code);
        return;
    }

    tiles.forEach((tile, idx) => {
        const charEl = tile.querySelector('.flap-char');
        tile.classList.remove('is-filled');
        tile.classList.add('is-empty');

        const intervalId = setInterval(() => {
            charEl.textContent = CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
            triggerTileFlip(tile);
        }, 55);
        state.scrambleTimers.push(intervalId);

        const settleDelay = 280 + idx * 72; // 60-80ms stagger per tile
        const timeoutId = setTimeout(() => {
            clearInterval(intervalId);
            charEl.textContent = code[idx] || '-';
            tile.classList.remove('is-empty');
            tile.classList.add('is-filled');
            triggerTileFlip(tile);
        }, settleDelay);
        state.scrambleTimers.push(timeoutId);
    });
}

// ----------------- Helpers -----------------

function getCreatorTokens() {
    try {
        return JSON.parse(localStorage.getItem(CREATOR_TOKENS_KEY) || '{}');
    } catch {
        return {};
    }
}

function saveCreatorToken(code, token) {
    const tokens = getCreatorTokens();
    tokens[code] = token;
    localStorage.setItem(CREATOR_TOKENS_KEY, JSON.stringify(tokens));
}

function getCreatorTokenFor(code) {
    return getCreatorTokens()[code] || '';
}

function removeCreatorToken(code) {
    const tokens = getCreatorTokens();
    delete tokens[code];
    localStorage.setItem(CREATOR_TOKENS_KEY, JSON.stringify(tokens));
}

function saveRecentSession(code) {
    try {
        let list = JSON.parse(localStorage.getItem(RECENT_SESSIONS_KEY) || '[]');
        list = [code, ...list.filter((c) => c !== code)].slice(0, 6);
        localStorage.setItem(RECENT_SESSIONS_KEY, JSON.stringify(list));
        renderRecentSessions();
    } catch {
        // ignore storage errors
    }
}

function removeRecentSession(code) {
    try {
        let list = JSON.parse(localStorage.getItem(RECENT_SESSIONS_KEY) || '[]');
        list = list.filter((c) => c !== code);
        localStorage.setItem(RECENT_SESSIONS_KEY, JSON.stringify(list));
        renderRecentSessions();
    } catch {
        // ignore
    }
}

function renderRecentSessions() {
    const box = document.getElementById('recentSessionsBox');
    const listEl = document.getElementById('recentSessionsList');
    let list = [];
    try {
        list = JSON.parse(localStorage.getItem(RECENT_SESSIONS_KEY) || '[]');
    } catch {
        list = [];
    }
    if (!list.length) {
        box.classList.add('hidden');
        return;
    }
    box.classList.remove('hidden');
    listEl.innerHTML = '';
    for (const code of list) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'recent-chip';
        btn.textContent = code;
        btn.onclick = () => quickJoinCode(code);
        listEl.appendChild(btn);
    }
}

function formatBytes(size) {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let val = size;
    for (const unit of units) {
        if (val < 1024 || unit === 'TB') {
            return unit === 'B' ? `${val} B` : `${val.toFixed(1)} ${unit}`;
        }
        val /= 1024;
    }
    return `${size} B`;
}

function formatRemaining(seconds) {
    if (seconds <= 0) return 'Expired';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.add('hidden'), 2400);
}

function showBannerError(elId, msg) {
    const el = document.getElementById(elId);
    if (!msg) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
}

async function copyText(text, successMsg = 'Copied!', buttonEl = null) {
    if (!text) return;
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
    }
    showToast(successMsg);
    if (buttonEl) {
        const orig = buttonEl.textContent;
        buttonEl.textContent = 'Copied!';
        clearTimeout(buttonEl._copyTimer);
        buttonEl._copyTimer = setTimeout(() => { buttonEl.textContent = orig; }, 1400);
    }
}

async function pasteIntoElement(elId) {
    try {
        const text = await navigator.clipboard.readText();
        if (!text) {
            showToast('Clipboard is empty');
            return;
        }
        const el = document.getElementById(elId);
        el.value = el.value ? `${el.value}\n${text}` : text;
        el.focus();
        showToast('Pasted from clipboard');
    } catch {
        showToast('Press Ctrl+V inside the box to paste');
    }
}

function setupDropzone(zoneId, inputId, titleId, defaultTitle, onFiles) {
    const zone = document.getElementById(zoneId);
    const input = document.getElementById(inputId);
    const titleEl = document.getElementById(titleId);
    if (!zone || !input) return;

    zone.addEventListener('click', () => input.click());
    zone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            input.click();
        }
    });

    input.addEventListener('change', () => {
        if (input.files && input.files.length) {
            onFiles(Array.from(input.files));
            input.value = '';
        }
    });

    ['dragenter', 'dragover'].forEach((evt) => {
        zone.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            zone.classList.add('drag-over');
            if (titleEl) titleEl.textContent = 'Drop it.';
        });
    });

    ['dragleave', 'drop'].forEach((evt) => {
        zone.addEventListener(evt, (e) => {
            e.preventDefault();
            e.stopPropagation();
            zone.classList.remove('drag-over');
            if (titleEl) titleEl.textContent = defaultTitle;
        });
    });

    zone.addEventListener('drop', (e) => {
        const files = e.dataTransfer?.files;
        if (files && files.length) {
            onFiles(Array.from(files));
        }
    });
}

function authHeaders(code, extra = {}) {
    const token = getCreatorTokenFor(code);
    const headers = { ...extra };
    if (token) headers['X-Creator-Token'] = token;
    return headers;
}

async function fetchNetworkStatus() {
    try {
        const res = await fetch('/api/status');
        if (!res.ok) return;
        state.network = await res.json();
        const pill = document.getElementById('tunnelStatusPill');
        if (pill) {
            if (state.network.storage_backend === 'gdrive') {
                pill.textContent = 'Google Drive (15 GB)';
            } else if (state.network.storage_backend === 'r2') {
                pill.textContent = 'Workers + R2';
            } else {
                pill.textContent = 'Workers + SQLite';
            }
        }
        const hint = document.getElementById('storageLimitHint');
        if (hint && state.network.max_file_size) {
            hint.textContent = `Up to ${formatBytes(state.network.max_file_size)} / file`;
        }
    } catch {
        // ignore
    }
}

// ----------------- Cloudflare Streaming & Multipart Upload Engine -----------------

function xhrPutStream(url, bodyBlob, headers, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', url);
        for (const [k, v] of Object.entries(headers || {})) {
            xhr.setRequestHeader(k, v);
        }
        xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && onProgress) {
                onProgress(e.loaded, e.total);
            }
        };
        xhr.onload = () => {
            try {
                const data = JSON.parse(xhr.responseText);
                if (xhr.status >= 200 && xhr.status < 300) {
                    resolve(data);
                } else {
                    reject(new Error(data.error || `Upload failed (${xhr.status})`));
                }
            } catch {
                reject(new Error(`Upload failed (${xhr.status})`));
            }
        };
        xhr.onerror = () => reject(new Error('Network error during upload'));
        xhr.send(bodyBlob);
    });
}

async function uploadSingleFile(code, file, onByteProgress) {
    const backend = state.network?.storage_backend || 'durable-object-sqlite';
    const threshold = state.network?.multipart_threshold || (25 * 1024 * 1024);
    const defaultChunk = state.network?.multipart_chunk_size || (8 * 1024 * 1024);
    const useChunked = (backend === 'gdrive' || backend === 'r2') && file.size > threshold;
    const mime = file.type || 'application/octet-stream';

    if (!useChunked) {
        const url = `/api/sessions/${code}/files/upload?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(mime)}`;
        return xhrPutStream(url, file, authHeaders(code, { 'Content-Type': 'application/octet-stream' }), (loaded) => {
            onByteProgress(loaded);
        });
    }

    const initRes = await fetch(`/api/sessions/${code}/files/chunked/init`, {
        method: 'POST',
        headers: authHeaders(code, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ name: file.name, mime, size: file.size }),
    });
    const initData = await initRes.json();
    if (!initRes.ok) {
        throw new Error(initData.error || 'Could not initialize chunked upload');
    }

    const chunkSize = initData.chunkSize || defaultChunk;
    const totalParts = Math.ceil(file.size / chunkSize);
    const parts = [];
    let uploadedBefore = 0;

    for (let i = 0; i < totalParts; i++) {
        const start = i * chunkSize;
        const end = Math.min(file.size, start + chunkSize);
        const slice = file.slice(start, end);
        const partNumber = i + 1;
        const partUrl = `/api/sessions/${code}/files/chunked/part?uploadId=${encodeURIComponent(initData.uploadId)}&start=${start}&end=${end}&partNumber=${partNumber}`;

        const partRes = await xhrPutStream(
            partUrl,
            slice,
            authHeaders(code, { 'Content-Type': 'application/octet-stream' }),
            (loaded) => onByteProgress(uploadedBefore + loaded)
        );
        uploadedBefore += (end - start);
        if (initData.storage_mode === 'gdrive' && partRes.done) {
            return partRes;
        }
        parts.push({ partNumber: partRes.partNumber, etag: partRes.etag });
    }

    const compRes = await fetch(`/api/sessions/${code}/files/chunked/complete`, {
        method: 'POST',
        headers: authHeaders(code, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
            name: initData.name,
            r2_key: initData.r2_key,
            mime: initData.mime,
            size: file.size,
            uploadId: initData.uploadId,
            parts,
        }),
    });
    const compData = await compRes.json();
    if (!compRes.ok) {
        throw new Error(compData.error || 'Could not finalize chunked upload');
    }
    return compData;
}

async function uploadFileBatch(code, files, wrapId, barId, textId) {
    const wrap = document.getElementById(wrapId);
    const bar = document.getElementById(barId);
    const label = document.getElementById(textId);

    const totalBytes = files.reduce((acc, f) => acc + f.size, 0) || 1;
    let completedBytes = 0;
    let latestSession = null;

    wrap.classList.remove('hidden');
    bar.style.width = '4%';

    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        label.textContent = `Uploading ${file.name} (${i + 1}/${files.length})...`;
        const res = await uploadSingleFile(code, file, (loadedForFile) => {
            const pct = Math.min(99, Math.round(((completedBytes + loadedForFile) / totalBytes) * 100));
            bar.style.width = `${pct}%`;
            label.textContent = `Uploading ${file.name} (${pct}%)`;
        });
        completedBytes += file.size;
        if (res && res.session) latestSession = res.session;
    }

    bar.style.width = '100%';
    wrap.classList.add('hidden');
    return latestSession;
}

// ----------------- Landing: Create & Join -----------------

function renderQueuedFiles() {
    const listEl = document.getElementById('queuedFilesList');
    if (!state.queuedFiles.length) {
        listEl.classList.add('hidden');
        listEl.innerHTML = '';
        return;
    }
    listEl.classList.remove('hidden');
    listEl.innerHTML = '';
    state.queuedFiles.forEach((file, idx) => {
        const row = document.createElement('div');
        row.className = 'queued-item';
        const nameSpan = document.createElement('span');
        nameSpan.textContent = file.name;

        const meta = document.createElement('div');
        meta.className = 'queued-meta';
        const sizeEl = document.createElement('small');
        sizeEl.textContent = formatBytes(file.size);

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'btn-icon-remove';
        rmBtn.setAttribute('aria-label', `Remove ${file.name}`);
        rmBtn.textContent = '×';
        rmBtn.onclick = () => {
            state.queuedFiles.splice(idx, 1);
            renderQueuedFiles();
        };

        meta.appendChild(sizeEl);
        meta.appendChild(rmBtn);
        row.appendChild(nameSpan);
        row.appendChild(meta);
        listEl.appendChild(row);
    });
}

async function handleCreateSession() {
    showBannerError('landingError', '');
    const btn = document.getElementById('createSessionBtn');
    const ttl = document.getElementById('createTtlSelect').value;
    const allowGuestEdits = document.getElementById('createGuestEdits').checked;
    const clipText = document.getElementById('createClipboardInput').value.trim();

    if (state.network?.max_file_size) {
        for (const f of state.queuedFiles) {
            if (f.size > state.network.max_file_size) {
                showBannerError(
                    'landingError',
                    `${f.name} (${formatBytes(f.size)}) exceeds the ${formatBytes(state.network.max_file_size)} limit.`
                );
                return;
            }
        }
    }

    btn.disabled = true;
    try {
        const res = await fetch('/api/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ttl,
                allow_guest_edits: allowGuestEdits,
                clipboard: clipText,
            }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
            showBannerError('landingError', data.error || 'Could not create session.');
            return;
        }

        saveCreatorToken(data.code, data.creator_token);
        saveRecentSession(data.code);

        let sessionObj = data.session;
        if (state.queuedFiles.length) {
            const filesToUpload = [...state.queuedFiles];
            sessionObj = (await uploadFileBatch(
                data.code,
                filesToUpload,
                'createProgressWrap',
                'createProgressBar',
                'createProgressText'
            )) || sessionObj;
        }

        state.queuedFiles = [];
        document.getElementById('createClipboardInput').value = '';
        renderQueuedFiles();
        openSessionData(sessionObj, { justCreated: true });
    } catch (err) {
        document.getElementById('createProgressWrap').classList.add('hidden');
        showBannerError('landingError', err.message || 'Error while creating session.');
    } finally {
        btn.disabled = false;
    }
}

async function handleJoinSession(e) {
    e.preventDefault();
    const code = document.getElementById('joinCodeInput').value.trim();
    await quickJoinCode(code);
}

async function quickJoinCode(code) {
    if (state.isJoining) return;
    showBannerError('joinError', '');
    const clean = (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (clean.length !== 6) {
        showBannerError('joinError', 'Enter all 6 characters of the session code.');
        focusJoinInput();
        return;
    }

    state.isJoining = true;
    const btn = document.getElementById('joinSessionBtn');
    if (btn) btn.disabled = true;

    try {
        const res = await fetch('/api/sessions/join', {
            method: 'POST',
            headers: authHeaders(clean, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ code: clean }),
        });
        const data = await res.json();
        if (!res.ok) {
            if (res.status === 404) removeRecentSession(clean);
            showBannerError('joinError', data.error || 'Room not found or expired.');
            return;
        }
        saveRecentSession(data.code);
        openSessionData(data.session, { justCreated: false });
    } catch {
        showBannerError('joinError', 'Network error while opening room.');
    } finally {
        state.isJoining = false;
        if (btn) btn.disabled = false;
    }
}

async function enterSessionWorkspace(code) {
    try {
        const res = await fetch(`/api/sessions/${code}`, { headers: authHeaders(code) });
        if (!res.ok) {
            removeRecentSession(code);
            showBannerError('landingError', `Room ${code} is no longer active.`);
            history.replaceState(null, '', '/');
            return;
        }
        const data = await res.json();
        saveRecentSession(code);
        openSessionData(data.session, { justCreated: false });
    } catch {
        showBannerError('landingError', 'Failed to load room.');
    }
}

// ----------------- Room View -----------------

function renderInlineQr(code) {
    if (!code || state.lastQrCode === code) return;
    const box = document.getElementById('inlineQrBox');
    if (!box) return;
    state.lastQrCode = code;
    box.innerHTML = '';
    new QRCode(box, {
        text: `${window.location.origin}/s/${code}`,
        width: 114,
        height: 114,
        colorDark: '#111111',
        colorLight: '#ffffff',
    });
}

function openSessionData(sessionObj, { justCreated = false } = {}) {
    state.code = sessionObj.code;
    state.session = sessionObj;
    state.lastFilesSig = '';
    state.lastClipSig = '';

    document.getElementById('landingView').classList.add('hidden');
    document.getElementById('sessionView').classList.remove('hidden');
    document.getElementById('navSessionActions').style.display = 'flex';

    if (window.location.pathname !== `/s/${state.code}`) {
        history.replaceState(null, '', `/s/${state.code}`);
    }

    const createdPop = document.getElementById('roomCreatedPop');
    if (justCreated) {
        createdPop.classList.remove('hidden');
        animateRoomTilesReveal(state.code);
    } else {
        createdPop.classList.add('hidden');
        setRoomTilesStatic(state.code);
    }

    renderInlineQr(state.code);
    renderSession();
    startLiveSync();
}

function handleLogoClick(e) {
    e.preventDefault();
    leaveSession();
}

function leaveSession() {
    stopLiveSync();
    clearScrambleTimers();
    state.code = null;
    state.session = null;
    state.lastFilesSig = '';
    state.lastClipSig = '';
    state.lastQrCode = '';
    state.prevJoinValue = '';

    const joinInput = document.getElementById('joinCodeInput');
    if (joinInput) {
        joinInput.value = '';
        joinInput.dispatchEvent(new Event('input'));
    }

    document.getElementById('sessionView').classList.add('hidden');
    document.getElementById('landingView').classList.remove('hidden');
    document.getElementById('navSessionActions').style.display = 'none';
    history.replaceState(null, '', '/');
    renderRecentSessions();
}

function startLiveSync() {
    stopLiveSync();
    state.pollTimer = setInterval(async () => {
        if (!state.code) return;
        try {
            const res = await fetch(`/api/sessions/${state.code}`, {
                headers: authHeaders(state.code),
            });
            if (res.status === 404) {
                showToast('Room ended or expired');
                removeRecentSession(state.code);
                removeCreatorToken(state.code);
                leaveSession();
                return;
            }
            if (!res.ok) return;
            const data = await res.json();
            state.session = data.session;
            renderSession();
        } catch {
            // ignore transient poll failures
        }
    }, 3000);

    state.countdownTimer = setInterval(() => {
        if (!state.session) return;
        const left = Math.max(0, Math.floor(state.session.expires_at - Date.now() / 1000));
        document.getElementById('sessionExpiryText').textContent = `Expires in ${formatRemaining(left)}`;
    }, 1000);
}

function stopLiveSync() {
    clearInterval(state.pollTimer);
    clearInterval(state.countdownTimer);
}

function renderSession() {
    const s = state.session;
    if (!s) return;

    document.getElementById('sessionCodeDisplay').textContent = s.code;
    const roleBadge = document.getElementById('sessionRoleBadge');
    roleBadge.textContent = s.is_creator ? 'HOST' : 'GUEST';
    roleBadge.classList.toggle('guest', !s.is_creator);

    document.getElementById('sessionExpiryText').textContent = `Expires in ${formatRemaining(s.remaining_seconds)}`;

    const hostBar = document.getElementById('hostSettingsBar');
    const readOnlyNotice = document.getElementById('readOnlyNotice');
    if (s.is_creator) {
        hostBar.classList.remove('hidden');
        document.getElementById('hostGuestEditToggle').checked = s.allow_guest_edits;
        readOnlyNotice.classList.add('hidden');
    } else {
        hostBar.classList.add('hidden');
        readOnlyNotice.classList.toggle('hidden', s.can_edit);
    }

    document.getElementById('sessionDropzone').classList.toggle('hidden', !s.can_edit);
    document.getElementById('clipboardComposer').classList.toggle('hidden', !s.can_edit);

    document.getElementById('fileCountPill').textContent = s.file_count;
    document.getElementById('clipCountPill').textContent = s.clipboard_count;
    document.getElementById('tabFileCount').textContent = s.file_count;
    document.getElementById('tabClipCount').textContent = s.clipboard_count;
    document.getElementById('totalSizeLabel').textContent = `${s.total_size_formatted} in this room`;
    document.getElementById('downloadAllBtn').classList.toggle('hidden', s.file_count === 0);

    renderSessionFiles(s);
    renderSessionClipboard(s);
}

function renderSessionFiles(s) {
    const sig = JSON.stringify({ can_edit: s.can_edit, files: s.files });
    if (sig === state.lastFilesSig) return;
    state.lastFilesSig = sig;

    const container = document.getElementById('sessionFilesList');
    if (!s.files.length) {
        container.innerHTML = '<div class="empty-state">Nothing dropped here yet. Add a file above and it shows up on every screen in the room.</div>';
        return;
    }

    container.innerHTML = '';
    for (const file of s.files) {
        const row = document.createElement('div');
        row.className = 'file-row';

        const info = document.createElement('div');
        info.className = 'file-info';

        const ext = (file.name.includes('.') ? file.name.split('.').pop() : 'FILE').toUpperCase().slice(0, 4);
        const badge = document.createElement('span');
        badge.className = 'ext-badge';
        badge.textContent = ext;

        const textWrap = document.createElement('div');
        textWrap.style.minWidth = '0';
        const nameEl = document.createElement('div');
        nameEl.className = 'file-name';
        nameEl.textContent = file.name;
        nameEl.title = file.name;

        const subEl = document.createElement('div');
        subEl.className = 'file-sub';
        subEl.textContent = `${file.size_formatted} • ${file.modified}`;

        textWrap.appendChild(nameEl);
        textWrap.appendChild(subEl);
        info.appendChild(badge);
        info.appendChild(textWrap);

        const actions = document.createElement('div');
        actions.className = 'file-actions';

        if (isPreviewable(file.mime, file.name)) {
            const prevBtn = document.createElement('button');
            prevBtn.type = 'button';
            prevBtn.className = 'btn-secondary btn-sm';
            prevBtn.textContent = 'View';
            prevBtn.onclick = () => openPreviewModal(file);
            actions.appendChild(prevBtn);
        }

        const dlLink = document.createElement('a');
        dlLink.className = 'btn-accent btn-sm';
        dlLink.textContent = 'Download';
        dlLink.href = `/api/sessions/${s.code}/files/${encodeURIComponent(file.name)}`;
        dlLink.setAttribute('download', file.name);
        actions.appendChild(dlLink);

        if (s.can_edit) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn-icon-remove';
            delBtn.setAttribute('aria-label', `Delete ${file.name}`);
            delBtn.title = 'Delete file';
            delBtn.textContent = '×';
            delBtn.onclick = () => deleteSessionFile(file.name);
            actions.appendChild(delBtn);
        }

        row.appendChild(info);
        row.appendChild(actions);
        container.appendChild(row);
    }
}

function renderSessionClipboard(s) {
    const sig = JSON.stringify({ can_edit: s.can_edit, clipboard: s.clipboard });
    if (sig === state.lastClipSig) return;
    state.lastClipSig = sig;

    const container = document.getElementById('sessionClipboardList');
    if (!s.clipboard.length) {
        container.innerHTML = '<div class="empty-state">Clipboard is quiet. Paste something above and hit Send &mdash; your other screen can copy it in one tap.</div>';
        return;
    }

    container.innerHTML = '';
    for (const item of s.clipboard) {
        const card = document.createElement('div');
        card.className = 'clip-card';

        const header = document.createElement('div');
        header.className = 'clip-header';

        const meta = document.createElement('span');
        meta.textContent = `${item.author} • ${item.created_at} • ${item.chars} chars`;

        const actions = document.createElement('div');
        actions.className = 'clip-actions';

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'btn-accent btn-sm';
        copyBtn.textContent = 'Copy';
        copyBtn.onclick = () => copyText(item.text, 'Copied to clipboard!', copyBtn);
        actions.appendChild(copyBtn);

        if (s.can_edit) {
            const delBtn = document.createElement('button');
            delBtn.type = 'button';
            delBtn.className = 'btn-icon-remove';
            delBtn.setAttribute('aria-label', 'Delete clipboard entry');
            delBtn.title = 'Delete snippet';
            delBtn.textContent = '×';
            delBtn.onclick = () => deleteClipboardSnippet(item.id);
            actions.appendChild(delBtn);
        }

        const pre = document.createElement('pre');
        pre.className = 'clip-pre';
        pre.textContent = item.text;

        header.appendChild(meta);
        header.appendChild(actions);
        card.appendChild(header);
        card.appendChild(pre);
        container.appendChild(card);
    }
}

// ----------------- Session Actions -----------------

async function uploadFilesToSession(files) {
    if (!state.code || !files.length) return;
    if (state.network?.max_file_size) {
        for (const f of files) {
            if (f.size > state.network.max_file_size) {
                showToast(`${f.name} exceeds ${formatBytes(state.network.max_file_size)} limit.`);
                return;
            }
        }
    }

    try {
        const updatedSession = await uploadFileBatch(
            state.code,
            files,
            'sessionUploadProgress',
            'sessionProgressBar',
            'sessionProgressText'
        );
        if (updatedSession) {
            state.session = updatedSession;
            renderSession();
        }
        showToast(`Uploaded ${files.length} file(s)`);
    } catch (err) {
        document.getElementById('sessionUploadProgress').classList.add('hidden');
        showToast(err.message || 'Upload error');
    }
}

async function deleteSessionFile(filename) {
    if (!state.code) return;
    try {
        const res = await fetch(`/api/sessions/${state.code}/files/${encodeURIComponent(filename)}`, {
            method: 'DELETE',
            headers: authHeaders(state.code),
        });
        const data = await res.json();
        if (res.ok && data.success) {
            state.session = data.session;
            renderSession();
            showToast('File deleted');
        } else {
            showToast(data.error || 'Failed to delete file');
        }
    } catch {
        showToast('Network error');
    }
}

function downloadAllZip() {
    if (!state.code) return;
    window.location.href = `/api/sessions/${state.code}/download-all`;
}

async function addClipboardSnippet() {
    if (!state.code) return;
    const input = document.getElementById('sessionClipboardInput');
    const text = input.value.trim();
    if (!text) {
        showToast('Paste or write something first');
        return;
    }

    const btn = document.getElementById('addClipBtn');
    btn.disabled = true;
    try {
        const res = await fetch(`/api/sessions/${state.code}/clipboard`, {
            method: 'POST',
            headers: authHeaders(state.code, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ text }),
        });
        const data = await res.json();
        if (res.ok && data.success) {
            input.value = '';
            state.session = data.session;
            renderSession();
            showToast('Sent to room');
        } else {
            showToast(data.error || 'Could not add clipboard text');
        }
    } catch {
        showToast('Network error');
    } finally {
        btn.disabled = false;
    }
}

async function deleteClipboardSnippet(clipId) {
    if (!state.code) return;
    try {
        const res = await fetch(`/api/sessions/${state.code}/clipboard/${encodeURIComponent(clipId)}`, {
            method: 'DELETE',
            headers: authHeaders(state.code),
        });
        const data = await res.json();
        if (res.ok && data.success) {
            state.session = data.session;
            renderSession();
            showToast('Clipboard entry removed');
        } else {
            showToast(data.error || 'Failed to delete entry');
        }
    } catch {
        showToast('Network error');
    }
}

async function toggleGuestEdits(enabled) {
    if (!state.code) return;
    try {
        const res = await fetch(`/api/sessions/${state.code}/settings`, {
            method: 'PATCH',
            headers: authHeaders(state.code, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ allow_guest_edits: enabled }),
        });
        const data = await res.json();
        if (res.ok && data.success) {
            state.session = data.session;
            renderSession();
            showToast(enabled ? 'Guests can upload & paste' : 'Room locked to read-only for guests');
        } else {
            showToast(data.error || 'Could not update setting');
        }
    } catch {
        showToast('Network error');
    }
}

async function destroySession() {
    if (!state.code) return;
    if (!confirm(`End room ${state.code} and delete all files and clipboard text inside?`)) {
        return;
    }
    try {
        const res = await fetch(`/api/sessions/${state.code}`, {
            method: 'DELETE',
            headers: authHeaders(state.code),
        });
        if (res.ok) {
            removeRecentSession(state.code);
            removeCreatorToken(state.code);
            showToast('Room deleted');
            leaveSession();
        } else {
            const data = await res.json();
            showToast(data.error || 'Could not delete room');
        }
    } catch {
        showToast('Network error');
    }
}

// ----------------- Share Link, QR & Preview Modals -----------------

function getShareUrl() {
    return `${window.location.origin}/s/${state.code}`;
}

function copyShareLink(btnEl = null) {
    if (!state.code) return;
    copyText(getShareUrl(), 'Direct link copied!', btnEl);
}

function openQrModal() {
    if (!state.code) return;
    const url = getShareUrl();
    document.getElementById('qrModalCode').textContent = state.code;
    document.getElementById('qrShareUrlInput').value = url;

    const hint = document.getElementById('qrNetworkHint');
    hint.textContent = 'Scan on your phone or open this URL directly.';

    const qrBox = document.getElementById('qrContainer');
    qrBox.innerHTML = '';
    new QRCode(qrBox, {
        text: url,
        width: 196,
        height: 196,
        colorDark: '#111111',
        colorLight: '#ffffff',
    });

    document.getElementById('qrModal').classList.remove('hidden');
}

function closeQrModal() {
    document.getElementById('qrModal').classList.add('hidden');
}

function isPreviewable(mime, name) {
    if (mime.startsWith('image/') || mime.startsWith('text/') || mime === 'application/pdf') {
        return true;
    }
    return /\.(md|json|py|js|ts|css|html|csv|log|txt|c|cpp|h|sh|yml|yaml)$/i.test(name);
}

async function openPreviewModal(file) {
    const url = `/api/sessions/${state.code}/files/${encodeURIComponent(file.name)}?inline=1`;
    document.getElementById('previewFileName').textContent = file.name;
    const dlBtn = document.getElementById('previewDownloadBtn');
    dlBtn.href = `/api/sessions/${state.code}/files/${encodeURIComponent(file.name)}`;
    dlBtn.setAttribute('download', file.name);

    const body = document.getElementById('previewBody');
    body.innerHTML = '<p class="hint-text">Loading preview...</p>';
    document.getElementById('previewModal').classList.remove('hidden');

    if (file.mime.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = url;
        img.alt = file.name;
        body.innerHTML = '';
        body.appendChild(img);
    } else if (file.mime === 'application/pdf') {
        const frame = document.createElement('iframe');
        frame.src = url;
        body.innerHTML = '';
        body.appendChild(frame);
    } else {
        try {
            const res = await fetch(url);
            const text = await res.text();
            const pre = document.createElement('pre');
            pre.textContent = text.slice(0, 120000);
            body.innerHTML = '';
            body.appendChild(pre);
        } catch {
            body.innerHTML = '<p class="hint-text">Could not load text preview.</p>';
        }
    }
}

function closePreviewModal() {
    document.getElementById('previewModal').classList.add('hidden');
    document.getElementById('previewBody').innerHTML = '';
}

function switchMobileTab(tab) {
    state.activeTab = tab;
    const filesPanel = document.getElementById('filesPanel');
    const clipPanel = document.getElementById('clipboardPanel');
    const tabFilesBtn = document.getElementById('tabFilesBtn');
    const tabClipBtn = document.getElementById('tabClipboardBtn');

    if (tab === 'files') {
        filesPanel.classList.remove('mobile-hidden');
        clipPanel.classList.add('mobile-hidden');
        tabFilesBtn.classList.add('active');
        tabClipBtn.classList.remove('active');
    } else {
        filesPanel.classList.add('mobile-hidden');
        clipPanel.classList.remove('mobile-hidden');
        tabFilesBtn.classList.remove('active');
        tabClipBtn.classList.add('active');
    }
}
