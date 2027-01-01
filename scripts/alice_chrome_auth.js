#!/usr/bin/env node
/*
  Automatic capture helper for alice.yandex.ru (no DevTools knowledge required).

  Opens a clean Chrome window at https://alice.yandex.ru/, listens to network
  requests & WebSocket frames automatically via Chrome DevTools Protocol (CDP),
  and writes two local files (both owner-only 0600 and gitignored):
    1. alice-auth.json   — local Yandex cookies & detected auth headers (DO NOT SHARE)
    2. alice-trace.json  — sanitized protocol snapshot with all secrets redacted
                           (SAFE to share so the Alice provider adapter can be wired)

  Usage:
    npm run alice:capture
    # optional: CHROME_PATH="/path/to/chrome" npm run alice:capture
    # optional: ALICE_CHROME_PORT=9335 npm run alice:capture
*/
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { loadDotEnv } = require('../lib/env');
const { secureWriteJson } = require('./auth_import');

const repoRoot = path.resolve(__dirname, '..');
if (require.main === module) loadDotEnv(path.join(repoRoot, '.env'));

const TARGET_URL = 'https://alice.yandex.ru/';
const profileDir =
    process.env.ALICE_CHROME_PROFILE ||
    path.join(repoRoot, '.chrome-for-testing-profile-alice');
const port = Number(process.env.ALICE_CHROME_PORT || 9335);
const authOutPath =
    process.env.ALICE_AUTH_PATH || path.join(repoRoot, 'alice-auth.json');
const traceOutPath = path.join(repoRoot, 'alice-trace.json');
const reuseChrome = /^(1|true|yes|on)$/i.test(process.env.ALICE_REUSE_CHROME || '');
const keepProfile = /^(1|true|yes|on)$/i.test(process.env.ALICE_KEEP_CHROME_PROFILE || '');

const SENSITIVE_HEADER_RE =
    /^(cookie|set-cookie|authorization|proxy-authorization|x-csrf-token|x-xsrf-token|x-retpath-y|x-yandex-.*auth.*|x-alice-.*token.*|x-auth-token|x-api-key|x-secret.*|x-session.*)$/i;
const SENSITIVE_KEY_RE =
    /(cookie|token|secret|auth|csrf|xsrf|session|password|passwd|sid|oauth|jwt|signature|sign|yandex_login|email|phone|uid|passport|ticket|key|sk|cred)/i;
const SENSITIVE_PARAM_RE =
    /(cookie|token|secret|auth|csrf|xsrf|session|sid|oauth|jwt|sign|ticket|key|uid|passport|email|login|phone|yu|yandexuid)/i;
const SAFE_HEADER_NAMES = new Set([
    'content-type',
    'accept',
    'origin',
    'referer',
    'x-requested-with',
    'sec-fetch-dest',
    'sec-fetch-mode',
    'sec-fetch-site',
]);
const IGNORED_URL_RE =
    /(\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|eot|css|map|mp3|mp4|webm|wasm)(?:\?|$))|(mc\.yandex\.|metrika\.|an\.yandex\.|yastatic\.net|yandex-metrica|report\.yandex|clck\.yandex|strm\.yandex|favicon|fonts\.googleapis|google-analytics|iot\.quasar\.yandex\.|surveys\.yandex\.|\/clck\/|\/messenger\/api\/unread_count)/i;
const INTERESTING_HOST_RE = /(^|\.)(alice\.yandex\.(ru|net|com|by|kz|uz|com\.tr)|yandex\.(ru|net|com|by|kz|uz|com\.tr)|ya\.ru)$/i;

function isInterestingUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    if (IGNORED_URL_RE.test(rawUrl)) return false;
    if (/^wss?:\/\//i.test(rawUrl)) {
        try {
            return INTERESTING_HOST_RE.test(new URL(rawUrl).hostname);
        } catch {
            return false;
        }
    }
    try {
        const parsed = new URL(rawUrl);
        return (
            (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
            INTERESTING_HOST_RE.test(parsed.hostname)
        );
    } catch {
        return false;
    }
}

function redactStringValue(str) {
    if (typeof str !== 'string') return str;
    if (str.length === 0) return '';
    // Emails
    if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(str)) {
        return '<REDACTED_EMAIL>';
    }
    // Cookie / session / bearer blobs
    if (/(?:Session_id|sessionid2|sessar|yandexuid|_yasc)=/i.test(str) || /^Bearer\s+/i.test(str)) {
        return '<REDACTED>';
    }
    // Long opaque tokens
    if (str.length > 48 && /^[A-Za-z0-9+/=._:%~|-]+$/.test(str)) {
        return `<REDACTED_TOKEN len=${str.length}>`;
    }
    return str.length > 240 ? `${str.slice(0, 240)}...<truncated len=${str.length}>` : str;
}

function sanitizeUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const queryKeys = [];
        for (const [k, v] of parsed.searchParams.entries()) {
            queryKeys.push(k);
            if (SENSITIVE_PARAM_RE.test(k)) {
                parsed.searchParams.set(k, '<REDACTED>');
            } else {
                parsed.searchParams.set(k, redactStringValue(v));
            }
        }
        return {
            origin: `${parsed.protocol}//${parsed.host}`,
            pathname: parsed.pathname,
            queryKeys,
            url: parsed.toString(),
        };
    } catch {
        return { origin: '', pathname: '', queryKeys: [], url: '<INVALID_URL>' };
    }
}

function sanitizeHeaders(headers) {
    const out = {};
    if (!headers || typeof headers !== 'object') return out;
    for (const [k, v] of Object.entries(headers)) {
        const lk = k.toLowerCase();
        if (lk.startsWith(':')) continue;
        if (SENSITIVE_HEADER_RE.test(lk)) {
            out[lk] = '<REDACTED>';
        } else if (SAFE_HEADER_NAMES.has(lk)) {
            out[lk] = lk === 'referer' || lk === 'origin' ? sanitizeUrl(String(v)).origin + (lk === 'referer' ? sanitizeUrl(String(v)).pathname : '') : String(v).slice(0, 120);
        } else if (/^x-/i.test(lk)) {
            out[lk] = '<REDACTED>';
        }
    }
    return out;
}

function sanitizePayload(value, depth = 0) {
    if (value == null) return value;
    if (depth > 8) return '<MAX_DEPTH>';
    if (typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return redactStringValue(value);
    if (Array.isArray(value)) {
        const sample = value.slice(0, 5).map(item => sanitizePayload(item, depth + 1));
        if (value.length > 5) sample.push(`<...${value.length - 5} more items>`);
        return sample;
    }
    if (typeof value === 'object') {
        const out = {};
        const entries = Object.entries(value);
        for (const [k, v] of entries.slice(0, 40)) {
            if (SENSITIVE_KEY_RE.test(k)) {
                out[k] = typeof v === 'string' ? `<REDACTED len=${v.length}>` : '<REDACTED>';
            } else {
                out[k] = sanitizePayload(v, depth + 1);
            }
        }
        if (entries.length > 40) out['__truncated_keys__'] = entries.length - 40;
        return out;
    }
    return String(value);
}

function summarizeBody(rawBody) {
    if (!rawBody || typeof rawBody !== 'string') return null;
    try {
        return { format: 'json', data: sanitizePayload(JSON.parse(rawBody)) };
    } catch {
        // SSE / NDJSON preview (first few lines redacted)
        const lines = rawBody.split(/\r?\n/).filter(Boolean).slice(0, 10);
        const sanitizedLines = lines.map(line => {
            if (line.startsWith('data:')) {
                const payload = line.slice(5).trim();
                try {
                    return `data: ${JSON.stringify(sanitizePayload(JSON.parse(payload)))}`;
                } catch {
                    return `data: ${redactStringValue(payload)}`;
                }
            }
            return redactStringValue(line);
        });
        return {
            format: rawBody.includes('data:') ? 'sse' : 'text',
            length: rawBody.length,
            preview: sanitizedLines,
        };
    }
}

function shellPatternSafe(s) {
    return String(s).replace(/[\\"']/g, '.');
}

function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {}
}

function killExistingTestingChrome() {
    if (process.platform === 'win32') return;
    const patterns = [`--remote-debugging-port=${port}`, profileDir].map(shellPatternSafe);
    for (const pattern of patterns) {
        try {
            execFileSync('pkill', ['-f', '--', pattern], { stdio: 'ignore' });
        } catch {}
    }
    sleepSync(800);
}

function resolveChromePath() {
    if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
    const home = process.env.HOME || process.env.USERPROFILE || '';
    if (home) {
        const cacheRoot = path.join(home, '.cache', 'puppeteer', 'chrome');
        try {
            const candidates = fs
                .readdirSync(cacheRoot)
                .flatMap(dir => {
                    const baseDir = path.join(cacheRoot, dir);
                    if (process.platform === 'darwin') {
                        return [
                            path.join(baseDir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
                            path.join(baseDir, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
                        ];
                    }
                    if (process.platform === 'win32') {
                        return [path.join(baseDir, 'chrome-win64', 'chrome.exe')];
                    }
                    return [path.join(baseDir, 'chrome-linux64', 'chrome')];
                })
                .filter(p => p && fs.existsSync(p))
                .sort()
                .reverse();
            if (candidates[0]) return candidates[0];
        } catch {}
    }
    if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA || '';
        const candidates = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            localAppData && path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
            localAppData && path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
            localAppData && path.join(localAppData, 'Yandex', 'YandexBrowser', 'Application', 'browser.exe'),
        ].filter(Boolean);
        for (const c of candidates) if (fs.existsSync(c)) return c;
    } else if (process.platform === 'darwin') {
        const candidates = [
            '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
            '/Applications/Yandex.app/Contents/MacOS/Yandex',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ];
        for (const c of candidates) if (fs.existsSync(c)) return c;
    } else {
        const linuxPaths = [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/snap/bin/chromium',
            '/usr/bin/microsoft-edge',
            '/usr/bin/brave-browser',
            '/usr/bin/yandex-browser',
            '/usr/bin/yandex-browser-stable',
        ];
        for (const c of linuxPaths) if (fs.existsSync(c)) return c;
        for (const cmd of ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser', 'yandex-browser']) {
            try {
                const found = execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
                if (found && fs.existsSync(found)) return found;
            } catch {}
        }
    }
    return '';
}

function chromeInstallHelp(missingPath) {
    return `Браузер на базе Chromium не найден${missingPath ? `: ${missingPath}` : ''}.

Подходят: Google Chrome, Chromium, Microsoft Edge, Brave, Яндекс Браузер.
Firefox / LibreWolf / модифицированный Firefox не поддерживают протокол CDP.

Что можно сделать:
  1. Указать путь через CHROME_PATH:
     Windows (PowerShell):
       $env:CHROME_PATH="C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"; npm run alice:capture
     macOS:
       CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" npm run alice:capture
     Linux:
       CHROME_PATH=$(which chromium || which google-chrome || which microsoft-edge) npm run alice:capture
  2. Или использовать любой браузер (включая Firefox) через HAR-файл:
     F12 → Сеть (Network) → отправить "Привет" → ПКМ → "Сохранить всё как HAR"
     Затем выполнить:
       npm run alice:har -- ./alice.har`;
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function ask(q) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(resolve => rl.question(q, ans => { rl.close(); resolve(ans); }));
}

async function fetchJson(u) {
    const r = await fetch(u);
    if (!r.ok) throw new Error(`${u} -> HTTP ${r.status}`);
    return await r.json();
}

async function devtoolsReady() {
    try {
        return await fetchJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
        return null;
    }
}

async function waitDevtools(procState = null) {
    for (let i = 0; i < 120; i++) {
        const v = await devtoolsReady();
        if (v) return v;
        if (procState && procState.exited) {
            const extra = procState.stderr.trim();
            throw new Error(
                `Браузер завершился до запуска DevTools (код ${procState.code ?? 'unknown'}).` +
                (extra ? `\nВывод браузера:\n${extra.slice(-1000)}` : '') +
                '\n\nЕсли у вас только Firefox — используйте вариант через HAR: npm run alice:har -- ./alice.har'
            );
        }
        await sleep(250);
    }
    const extra = procState?.stderr?.trim() || '';
    throw new Error(
        `Chrome DevTools endpoint не запустился на порту ${port} за 30 секунд.` +
        (extra ? `\nВывод браузера:\n${extra.slice(-1000)}` : '') +
        '\n\nПопробуйте закрыть лишние окна браузера, задать другой порт (ALICE_CHROME_PORT=9345) или использовать HAR из Firefox: npm run alice:har -- ./alice.har'
    );
}

async function getPageTarget() {
    for (let i = 0; i < 40; i++) {
        const targets = await fetchJson(`http://127.0.0.1:${port}/json`);
        const page =
            targets.find(t => t.type === 'page' && /alice\.yandex\./.test(t.url)) ||
            targets.find(t => t.type === 'page');
        if (page?.webSocketDebuggerUrl) return page;
        await sleep(250);
    }
    throw new Error('No Chrome page target found');
}

class CDP {
    constructor(wsUrl) {
        if (typeof WebSocket === 'undefined') {
            throw new Error(`npm run alice:capture needs Node.js 22+ (built-in WebSocket); this is Node ${process.versions.node}.`);
        }
        this.ws = new WebSocket(wsUrl);
        this.id = 0;
        this.pending = new Map();
        this.listeners = [];
        this.ws.onmessage = ev => {
            const msg = JSON.parse(ev.data);
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
            } else if (msg.method) {
                for (const fn of this.listeners) fn(msg);
            }
        };
    }
    onEvent(fn) {
        this.listeners.push(fn);
    }
    ready() {
        return new Promise((resolve, reject) => {
            this.ws.onopen = resolve;
            this.ws.onerror = reject;
        });
    }
    send(method, params = {}) {
        const id = ++this.id;
        this.ws.send(JSON.stringify({ id, method, params }));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
    }
    close() {
        try {
            this.ws.close();
        } catch {}
    }
}

async function closeChromeViaDevtools() {
    if (typeof WebSocket === 'undefined') return;
    const version = await devtoolsReady();
    if (!version?.webSocketDebuggerUrl) return;
    try {
        const browser = new CDP(version.webSocketDebuggerUrl);
        await Promise.race([browser.ready(), sleep(2000)]);
        await Promise.race([browser.send('Browser.close'), sleep(2000)]);
        browser.close();
    } catch {}
    for (let i = 0; i < 20 && (await devtoolsReady()); i++) await sleep(250);
}

function removeProfileSafely(dir) {
    if (!fs.existsSync(dir)) return;
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
    } catch {
        const staleDir = `${dir}.stale-${Date.now()}`;
        try { fs.renameSync(dir, staleDir); } catch {}
    }
}

async function main() {
    const chromePath = resolveChromePath();
    if (/firefox|librewolf|waterfox|camoufox|floorp|zen-browser/i.test(chromePath)) {
        throw new Error(
            `Обнаружен браузер на базе Firefox (${chromePath}), он не поддерживает Chrome DevTools Protocol.\n` +
            'Используйте браузер на базе Chromium (Chrome, Edge, Brave, Яндекс Браузер) или сохраните HAR в Firefox и запустите:\n' +
            '  npm run alice:har -- ./alice.har'
        );
    }
    if (!fs.existsSync(chromePath)) throw new Error(chromeInstallHelp(chromePath));
    if (typeof WebSocket === 'undefined') {
        throw new Error(`npm run alice:capture needs Node.js 22+ (built-in WebSocket); this is Node ${process.versions.node}.`);
    }

    if (!reuseChrome) {
        await closeChromeViaDevtools();
        killExistingTestingChrome();
        if (!keepProfile && fs.existsSync(profileDir)) removeProfileSafely(profileDir);
    }
    fs.mkdirSync(profileDir, { recursive: true });

    let procState = null;
    if (!(reuseChrome && (await devtoolsReady()))) {
        console.log(`[alice-capture] Запуск браузера: ${chromePath}`);
        console.log(`[alice-capture] Профиль: ${profileDir} (порт DevTools: ${port})`);
        procState = { exited: false, code: null, stderr: '' };
        const chrome = spawn(
            chromePath,
            [
                `--user-data-dir=${profileDir}`,
                `--remote-debugging-port=${port}`,
                '--remote-allow-origins=*',
                '--use-mock-keychain',
                '--password-store=basic',
                '--disable-sync',
                '--disable-extensions',
                '--no-first-run',
                '--no-default-browser-check',
                '--disable-infobars',
                TARGET_URL,
            ],
            { stdio: ['ignore', 'ignore', 'pipe'], detached: true },
        );
        chrome.stderr?.on('data', chunk => {
            if (procState.stderr.length < 4000) procState.stderr += chunk.toString('utf8');
        });
        chrome.on('exit', code => {
            procState.exited = true;
            procState.code = code;
        });
        chrome.on('error', err => {
            procState.exited = true;
            procState.stderr += `\nspawn error: ${err.message}`;
        });
        chrome.stderr?.unref?.();
        chrome.unref();
    }

    await waitDevtools(procState);
    const target = await getPageTarget();
    const cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.ready();

    const httpRequests = new Map();
    const wsConnections = new Map();
    const authHeaderNames = new Set();
    const authHeaders = {};

    cdp.onEvent(msg => {
        const p = msg.params || {};
        if (msg.method === 'Network.requestWillBeSent') {
            const req = p.request || {};
            if (!isInterestingUrl(req.url)) return;
            if (!['XHR', 'Fetch', 'EventSource', 'Other'].includes(p.type || 'Other')) return;
            const rawHeaders = req.headers || {};
            for (const [k, v] of Object.entries(rawHeaders)) {
                const lk = k.toLowerCase();
                if ((/^(x-csrf-token|x-xsrf-token|x-retpath-y|authorization)$/i.test(lk) || lk.startsWith('x-ya-')) && v) {
                    authHeaderNames.add(lk);
                    authHeaders[lk] = String(v);
                }
            }
            httpRequests.set(p.requestId, {
                method: req.method,
                type: p.type || 'Other',
                urlInfo: sanitizeUrl(req.url),
                requestHeaders: sanitizeHeaders(rawHeaders),
                requestBody: summarizeBody(req.postData),
                status: null,
                responseHeaders: null,
                responseBody: null,
                finished: false,
            });
        } else if (msg.method === 'Network.responseReceived') {
            const entry = httpRequests.get(p.requestId);
            if (!entry) return;
            entry.status = p.response?.status ?? null;
            entry.responseHeaders = sanitizeHeaders(p.response?.headers);
            entry.mimeType = p.response?.mimeType || '';
        } else if (msg.method === 'Network.loadingFinished') {
            const entry = httpRequests.get(p.requestId);
            if (!entry) return;
            entry.finished = true;
            if (entry.mimeType && /json|event-stream|text/i.test(entry.mimeType)) {
                cdp.send('Network.getResponseBody', { requestId: p.requestId })
                    .then(bodyRes => {
                        if (bodyRes?.body && !bodyRes.base64Encoded) {
                            entry.responseBody = summarizeBody(bodyRes.body);
                        }
                    })
                    .catch(() => {});
            }
        } else if (msg.method === 'Network.webSocketCreated') {
            if (!isInterestingUrl(p.url)) return;
            wsConnections.set(p.requestId, {
                urlInfo: sanitizeUrl(p.url),
                sent: [],
                received: [],
            });
        } else if (msg.method === 'Network.webSocketFrameSent') {
            const ws = wsConnections.get(p.requestId);
            if (!ws || ws.sent.length >= 12) return;
            ws.sent.push(summarizeBody(p.response?.payloadData || ''));
        } else if (msg.method === 'Network.webSocketFrameReceived') {
            const ws = wsConnections.get(p.requestId);
            if (!ws || ws.received.length >= 15) return;
            ws.received.push(summarizeBody(p.response?.payloadData || ''));
        }
    });

    await cdp.send('Network.enable');

    console.log('\n[alice-capture] Chrome открыт на https://alice.yandex.ru/');
    console.log('[alice-capture] Шаг 1: Войдите в свой аккаунт Яндекс в этом окне.');
    console.log('[alice-capture] Шаг 2: Отправьте Алисе одно короткое сообщение (например: Привет) и дождитесь ответа.');
    await ask('[alice-capture] Шаг 3: Когда ответ появится — нажмите ENTER здесь: ');

    await sleep(1000);

    const cookieRes = await cdp.send('Network.getAllCookies');
    const yandexCookies = (cookieRes.cookies || []).filter(c =>
        /(^|\.)(yandex\.(ru|net|com|by|kz|uz|com\.tr)|ya\.ru)$/i.test(String(c.domain || '').trim()),
    );
    const cookieHeader = yandexCookies.map(c => `${c.name}=${c.value}`).join('; ');

    if (cookieHeader) {
        secureWriteJson(authOutPath, {
            baseUrl: TARGET_URL,
            cookie: cookieHeader,
            headers: authHeaders,
            capturedAt: new Date().toISOString(),
        });
        console.log(`[alice-capture] Локальная авторизация сохранена (НЕ пересылайте этот файл!): ${authOutPath}`);
    } else {
        console.log('[alice-capture] ВНИМАНИЕ: cookies Яндекса не найдены — проверьте, что вы вошли в аккаунт.');
    }

    const trace = {
        capturedAt: new Date().toISOString(),
        target: TARGET_URL,
        detectedAuthHeaderNames: Array.from(authHeaderNames),
        cookieCount: yandexCookies.length,
        http: Array.from(httpRequests.values())
            .filter(r => r.method === 'POST' || r.responseBody || (r.mimeType && /event-stream|json/i.test(r.mimeType)))
            .slice(-30),
        websockets: Array.from(wsConnections.values()),
    };

    secureWriteJson(traceOutPath, trace);
    console.log(`[alice-capture] Безопасный отчёт (без секретов) сохранён: ${traceOutPath}`);
    console.log(`[alice-capture] Захвачено HTTP-запросов: ${trace.http.length}, WebSocket-соединений: ${trace.websockets.length}`);
    console.log('[alice-capture] Пришлите содержимое alice-trace.json в чат (НЕ alice-auth.json!).');
    cdp.close();
}

if (require.main === module) {
    main().catch(err => {
        console.error('[alice-capture] ERROR:', err.message || err);
        process.exit(1);
    });
}

module.exports = {
    isInterestingUrl,
    sanitizeUrl,
    sanitizeHeaders,
    sanitizePayload,
    summarizeBody,
    redactStringValue,
};
