'use strict';
// Upstream adapter for alice.yandex.ru (Yandex Alice Web Chat).
//
// Discovered endpoints from live alice.yandex.ru traffic:
//   - HTTP RPC:
//       POST /rpc/get_alice_state
//       POST /rpc/dialog/list
//       POST /rpc/dialog/get_objects
//   - WebSocket (UniProxy):
//       wss://alice.yandex.ru/uni.ws
//
// Zero npm dependencies: uses Node.js 22+ built-in fetch and WebSocket.
// Credentials are NEVER hardcoded — loaded from alice-auth.json (gitignored)
// or ALICE_COOKIE / ALICE_AUTH_PATH / ALICE_BASE_URL / ALICE_WS_URL env vars.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_BASE_URL = 'https://alice.yandex.ru';
const DEFAULT_WS_URL = 'wss://alice.yandex.ru/uni.ws';
const DEFAULT_FETCH_TIMEOUT_MS = 30000;
const DEFAULT_WS_IDLE_TIMEOUT_MS = 45000;
const DEFAULT_WS_MAX_MS = 180000;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

function envNumber(name, fallback, min = 0) {
    const raw = process.env[name];
    const value = raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
    return Number.isFinite(value) ? Math.max(min, value) : fallback;
}

function aliceBaseUrl() {
    return String(process.env.ALICE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function aliceWsUrl() {
    if (process.env.ALICE_WS_URL) return String(process.env.ALICE_WS_URL).trim();
    const base = aliceBaseUrl();
    if (base.startsWith('https://')) return `wss://${base.slice('https://'.length)}/uni.ws`;
    if (base.startsWith('http://')) return `ws://${base.slice('http://'.length)}/uni.ws`;
    return DEFAULT_WS_URL;
}

function aliceModel({ mode, preset = '', realModel, thinking = false, search = false, files = false, legacy = null }) {
    return {
        provider: 'alice',
        alice_mode: mode,
        alice_preset: preset,
        model_type: mode,
        thinking_enabled: thinking,
        search_enabled: search,
        real_model: legacy ? `${realModel}; legacy alias: ${legacy}` : realModel,
        capabilities: { reasoning: thinking, web_search: search, files },
        supported: true,
        deprecated: Boolean(legacy),
    };
}

const ALICE_MODEL_CONFIGS = {
    'alice': aliceModel({ mode: 'Pro', realModel: 'Alice Web (YandexGPT 5 Pro)' }),
    'alice-pro': aliceModel({ mode: 'Pro', realModel: 'Alice Web (YandexGPT 5 Pro)', files: true }),
    'alice-base': aliceModel({ mode: 'Base', realModel: 'Alice Web (YandexGPT 5 Lite)' }),
    'alice-thinking': aliceModel({ mode: 'External', preset: 'thinking', realModel: 'Alice Web (Thinking)', thinking: true }),
    'alice-deep-research': aliceModel({ mode: 'DeepResearch', preset: 'thinking', realModel: 'Alice Web (DeepResearch + Search)', thinking: true, search: true, files: true }),
    'alice-yandex': aliceModel({ mode: 'Pro', realModel: 'Alice Web (YandexGPT 5 Pro)', files: true, legacy: 'alias for alice-pro' }),
};

function createAliceAccount(id, file, config) {
    const cookie = String(config.cookie || '').trim();
    const headers = (config.headers && typeof config.headers === 'object') ? { ...config.headers } : {};
    return {
        id,
        file,
        config: {
            baseUrl: String(config.baseUrl || aliceBaseUrl()).replace(/\/+$/, ''),
            wsUrl: String(config.wsUrl || aliceWsUrl()).trim(),
            cookie,
            headers,
            oauthToken: String(config.oauthToken || config.oauth_token || '').trim(),
            uuid: String(config.uuid || headers['x-ya-uuid'] || crypto.randomUUID()).trim(),
        },
        cooldownUntil: 0,
        failures: 0,
        lastUsedAt: 0,
    };
}

function loadAliceAccounts(rootDir = path.resolve(__dirname, '..', '..'), env = process.env) {
    const list = [];
    const envCookie = String(env.ALICE_COOKIE || '').trim();
    const authPath = String(env.ALICE_AUTH_PATH || path.join(rootDir, 'alice-auth.json')).trim();

    if (authPath) {
        const paths = authPath.includes(',')
            ? authPath.split(',').map(s => s.trim()).filter(Boolean)
            : [authPath];
        for (const file of paths) {
            try {
                if (!fs.existsSync(file)) continue;
                const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (raw && (raw.cookie || raw.oauthToken || raw.oauth_token)) {
                    list.push(createAliceAccount(`alice_${list.length + 1}`, file, raw));
                }
            } catch (e) {
                console.error(`[ALICE] Could not load auth config ${file}: ${e.message}`);
            }
        }
    }

    if (envCookie) {
        list.push(createAliceAccount(`alice_${list.length + 1}`, 'env:ALICE_COOKIE', {
            cookie: envCookie,
            oauthToken: env.ALICE_OAUTH_TOKEN || '',
            baseUrl: env.ALICE_BASE_URL || aliceBaseUrl(),
            wsUrl: env.ALICE_WS_URL || aliceWsUrl(),
        }));
    }

    return list;
}

function hasAliceAuth(accounts = []) {
    return accounts.some(a => Boolean(a.config.cookie || a.config.oauthToken));
}

function aliceAccountStatus(account) {
    return {
        id: account.id,
        ready: Boolean(account.config.cookie || account.config.oauthToken),
        cooldown: account.cooldownUntil > Date.now(),
        cooldown_remaining_sec: Math.max(0, Math.ceil((account.cooldownUntil - Date.now()) / 1000)),
        failures: account.failures,
        last_used_at: account.lastUsedAt || null,
    };
}

function selectAliceAccount(accounts = [], state = { roundRobin: 0 }) {
    const now = Date.now();
    const ready = accounts.filter(a => (a.config.cookie || a.config.oauthToken) && a.cooldownUntil <= now);
    if (ready.length === 0) {
        const waiting = accounts
            .filter(a => a.config.cookie || a.config.oauthToken)
            .sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
        if (waiting) {
            const waitSec = Math.max(1, Math.ceil((waiting.cooldownUntil - now) / 1000));
            const err = new Error(`All Alice auth accounts are cooling down. Retry in ~${waitSec}s.`);
            err.status = 429;
            err.retryAfter = waitSec;
            err.type = 'rate_limit';
            throw err;
        }
        const noAuth = new Error('No valid Alice auth accounts. Run `npm run alice:capture` or `npm run alice:har -- ./alice.har` to create alice-auth.json.');
        noAuth.status = 503;
        noAuth.type = 'no_auth';
        throw noAuth;
    }
    const account = ready[state.roundRobin % ready.length];
    state.roundRobin++;
    account.lastUsedAt = now;
    return account;
}

function markAliceFailure(account, status, reason = '') {
    if (!account) return;
    account.failures++;
    if ([401, 403, 429].includes(Number(status))) {
        const cooldownMs = envNumber('ALICE_ACCOUNT_COOLDOWN_MS', DEFAULT_COOLDOWN_MS, 1000);
        account.cooldownUntil = Date.now() + cooldownMs;
        console.log(`[alice:${account.id}] cooldown for ${Math.round(cooldownMs / 1000)}s after HTTP ${status}${reason ? ` (${reason})` : ''}`);
    }
}

function buildAliceHeaders(account, extra = {}) {
    const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        origin: 'https://alice.yandex.ru',
        referer: 'https://alice.yandex.ru/',
        ...extra,
    };
    const captured = account?.config?.headers || {};
    for (const [k, v] of Object.entries(captured)) {
        const lk = k.toLowerCase();
        if (v && (lk.startsWith('x-ya-') || lk === 'x-csrf-token' || lk === 'x-xsrf-token' || lk === 'authorization')) {
            headers[lk] = String(v);
        }
    }
    if (account?.config?.cookie) {
        headers.cookie = account.config.cookie;
    }
    return headers;
}

async function aliceRpc(account, rpcPath, body = {}, signal = undefined) {
    const base = String(account?.config?.baseUrl || aliceBaseUrl()).replace(/\/+$/, '');
    const timeoutMs = envNumber('ALICE_FETCH_TIMEOUT_MS', DEFAULT_FETCH_TIMEOUT_MS, 1000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Alice RPC timeout after ${timeoutMs}ms`)), timeoutMs);
    if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
    }
    try {
        const resp = await fetch(`${base}${rpcPath}`, {
            method: 'POST',
            headers: buildAliceHeaders(account),
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await resp.text();
        if (!resp.ok) {
            markAliceFailure(account, resp.status, rpcPath);
            const err = new Error(`Alice RPC ${rpcPath} failed with HTTP ${resp.status}: ${text.slice(0, 200)}`);
            err.status = resp.status;
            err.type = resp.status === 429 ? 'rate_limit' : (resp.status === 401 || resp.status === 403 ? 'authentication_error' : 'upstream_error');
            throw err;
        }
        return text ? JSON.parse(text) : {};
    } finally {
        clearTimeout(timer);
    }
}

function fetchAliceState(account, signal) {
    return aliceRpc(account, '/rpc/get_alice_state', {}, signal);
}

function listAliceDialogs(account, limit = 50, signal) {
    return aliceRpc(account, '/rpc/dialog/list', { limit, hints: { not_entrypoint: false } }, signal);
}

function buildSynchronizeStateEvent(account, messageId = crypto.randomUUID()) {
    const headers = account?.config?.headers || {};
    const uuid = account?.config?.uuid || headers['x-ya-uuid'] || crypto.randomUUID();
    const payload = {
        uuid,
        auth_token: account?.config?.oauthToken || undefined,
        lang: headers['x-ya-language'] || 'ru-RU',
        vins: {
            application: {
                app_id: headers['x-ya-app-id'] || 'ru.yandex.alice.web',
                app_version: '1.0.0',
                os_version: '1.0',
                platform: headers['x-ya-platform'] || 'web',
                uuid,
                device_id: headers['x-ya-device-id'] || uuid,
                device_model: headers['x-ya-device-model'] || 'browser',
            },
        },
        user_agent: 'AliceWeb',
        disable_local_experiments: false,
    };
    if (!payload.auth_token) delete payload.auth_token;
    return {
        event: {
            header: {
                namespace: 'System',
                name: 'SynchronizeState',
                messageId,
            },
            payload,
        },
    };
}

function buildTextInputEvent(account, { text, mode = 'Pro', preset = '', dialogId = null, messageId = crypto.randomUUID() }) {
    const headers = account?.config?.headers || {};
    const uuid = account?.config?.uuid || headers['x-ya-uuid'] || crypto.randomUUID();
    const alice2Settings = { mode };
    if (preset) alice2Settings.preset = preset;
    const payload = {
        header: {
            request_id: crypto.randomUUID(),
            ...(dialogId ? { dialog_id: dialogId } : {}),
        },
        request: {
            event: {
                type: 'text_input',
                text,
            },
            ...(dialogId ? { dialog_id: dialogId } : {}),
            additional_options: {
                alice_2_settings: alice2Settings,
                ...(preset ? { preset } : {}),
            },
        },
        application: {
            app_id: headers['x-ya-app-id'] || 'ru.yandex.alice.web',
            app_version: '1.0.0',
            os_version: '1.0',
            platform: headers['x-ya-platform'] || 'web',
            uuid,
            device_id: headers['x-ya-device-id'] || uuid,
            device_model: headers['x-ya-device-model'] || 'browser',
        },
    };
    return {
        event: {
            header: {
                namespace: 'Vins',
                name: 'TextInput',
                messageId,
            },
            payload,
        },
    };
}

function extractTextFromCards(cards = []) {
    if (!Array.isArray(cards)) return '';
    const parts = [];
    for (const card of cards) {
        if (!card || typeof card !== 'object') continue;
        if (typeof card.text === 'string' && card.text.trim()) parts.push(card.text);
        else if (typeof card.body?.text === 'string' && card.body.text.trim()) parts.push(card.body.text);
    }
    return parts.join('\n').trim();
}

function parseUniProxyMessage(raw) {
    let msg;
    if (typeof raw === 'string') {
        try { msg = JSON.parse(raw); } catch { return { kind: 'unknown', raw }; }
    } else if (raw && typeof raw === 'object') {
        msg = raw;
    } else {
        return { kind: 'unknown' };
    }

    const directive = msg.directive || msg.event || msg;
    const header = directive?.header || {};
    const payload = directive?.payload || {};
    const namespace = String(header.namespace || '');
    const name = String(header.name || '');

    if (name === 'SynchronizeStateResponse' || name === 'Ack') {
        return { kind: 'ack', namespace, name, dialogId: payload?.header?.dialog_id || null };
    }

    if (namespace === 'System' && (name === 'Exception' || name === 'Error' || name === 'InvalidAuth')) {
        const message = payload?.message || payload?.error?.message || name;
        const code = Number(payload?.code || payload?.error?.code || 0);
        return { kind: 'error', namespace, name, message: String(message), code };
    }

    if (name === 'VinsResponse' || name === 'AliceResponse' || name === 'StreamResponse' || payload?.response) {
        const resp = payload.response || payload;
        const dialogId = payload?.header?.dialog_id || resp?.dialog_id || payload?.dialog_id || null;
        const cardsText = extractTextFromCards(resp?.cards);
        const outputText = typeof resp?.output_speech?.text === 'string' ? resp.output_speech.text : '';
        const directText = typeof resp?.text === 'string' ? resp.text : (typeof payload?.text === 'string' ? payload.text : '');
        const text = cardsText || directText || outputText;
        const reasoning = typeof resp?.reasoning_text === 'string'
            ? resp.reasoning_text
            : (typeof resp?.thinking === 'string' ? resp.thinking : '');
        const isPartial = name === 'StreamResponse' || payload?.is_final === false || resp?.is_final === false;
        const isDone = name === 'VinsResponse' || name === 'AliceResponse' || payload?.is_final === true || resp?.is_final === true;
        return {
            kind: isPartial && !isDone ? 'delta' : 'final',
            namespace,
            name,
            text,
            reasoning,
            dialogId,
            done: isDone,
        };
    }

    return { kind: 'other', namespace, name, payload };
}

function mergeStreamText(prev, next) {
    if (!next) return prev;
    if (!prev) return next;
    if (next.startsWith(prev)) return next;
    if (prev.endsWith(next)) return prev;
    return prev + next;
}

async function runAliceCompletion(account, {
    text,
    mode = 'Pro',
    preset = '',
    dialogId = null,
    signal = undefined,
    onDelta = null,
    WebSocketImpl = globalThis.WebSocket,
    idleTimeoutMs = envNumber('ALICE_WS_IDLE_TIMEOUT_MS', DEFAULT_WS_IDLE_TIMEOUT_MS, 1000),
    maxTimeoutMs = envNumber('ALICE_WS_MAX_MS', DEFAULT_WS_MAX_MS, 1000),
}) {
    if (typeof WebSocketImpl !== 'function') {
        throw new Error('Alice WebSocket provider requires Node.js 22+ (built-in WebSocket).');
    }
    const wsUrl = String(account?.config?.wsUrl || aliceWsUrl());
    const headers = buildAliceHeaders(account);
    delete headers['content-type'];
    delete headers.accept;

    return new Promise((resolve, reject) => {
        let settled = false;
        let accumulatedText = '';
        let accumulatedReasoning = '';
        let resolvedDialogId = dialogId || null;
        let syncSent = false;
        let inputSent = false;
        let idleTimer = null;

        const ws = new WebSocketImpl(wsUrl, { headers });

        const cleanup = () => {
            clearTimeout(idleTimer);
            clearTimeout(maxTimer);
            if (signal) signal.removeEventListener('abort', onAbort);
            try { ws.close(); } catch {}
        };

        const fail = (err) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const succeed = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
                text: accumulatedText,
                reasoning: accumulatedReasoning,
                dialogId: resolvedDialogId,
            });
        };

        const armIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
                if (accumulatedText) succeed();
                else fail(Object.assign(new Error(`Alice WebSocket idle timeout after ${idleTimeoutMs}ms`), { name: 'TimeoutError', status: 504, type: 'request_timeout' }));
            }, idleTimeoutMs);
        };

        const maxTimer = setTimeout(() => {
            if (accumulatedText) succeed();
            else fail(Object.assign(new Error(`Alice WebSocket exceeded max timeout (${maxTimeoutMs}ms)`), { name: 'TimeoutError', status: 504, type: 'request_timeout' }));
        }, maxTimeoutMs);

        const onAbort = () => {
            fail(Object.assign(new Error('Alice request aborted'), { status: 499, type: 'request_aborted' }));
        };
        if (signal) {
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener('abort', onAbort, { once: true });
        }

        const sendInput = () => {
            if (inputSent || settled) return;
            inputSent = true;
            ws.send(JSON.stringify(buildTextInputEvent(account, {
                text,
                mode,
                preset,
                dialogId: resolvedDialogId,
            })));
            armIdle();
        };

        armIdle();

        ws.addEventListener('open', () => {
            if (settled) return;
            syncSent = true;
            ws.send(JSON.stringify(buildSynchronizeStateEvent(account)));
            armIdle();
            // Fallback in case the server doesn't send an explicit ack frame before accepting input.
            setTimeout(() => { if (!inputSent && !settled) sendInput(); }, 1500).unref?.();
        });

        ws.addEventListener('message', (ev) => {
            if (settled) return;
            armIdle();
            const parsed = parseUniProxyMessage(typeof ev.data === 'string' ? ev.data : String(ev.data || ''));
            if (parsed.dialogId) resolvedDialogId = parsed.dialogId;

            if (parsed.kind === 'ack') {
                if (syncSent && !inputSent) sendInput();
                return;
            }
            if (parsed.kind === 'error') {
                const isAuth = /auth|unauthorized|forbidden|session/i.test(parsed.message) || parsed.name === 'InvalidAuth';
                const status = isAuth ? 401 : (parsed.code >= 400 && parsed.code < 600 ? parsed.code : 502);
                if (isAuth || status === 429) markAliceFailure(account, status, parsed.name);
                fail(Object.assign(new Error(`Alice UniProxy error (${parsed.name}): ${parsed.message}`), {
                    status,
                    type: isAuth ? 'authentication_error' : 'upstream_error',
                }));
                return;
            }
            if (parsed.kind === 'delta' || parsed.kind === 'final') {
                const prevText = accumulatedText;
                const prevReasoning = accumulatedReasoning;
                accumulatedText = mergeStreamText(accumulatedText, parsed.text);
                accumulatedReasoning = mergeStreamText(accumulatedReasoning, parsed.reasoning);
                if (typeof onDelta === 'function' && (accumulatedText !== prevText || accumulatedReasoning !== prevReasoning)) {
                    onDelta(accumulatedText, accumulatedReasoning);
                }
                if (parsed.done) succeed();
            }
        });

        ws.addEventListener('error', (err) => {
            const message = err?.message || err?.error?.message || 'WebSocket connection error';
            fail(Object.assign(new Error(`Alice WebSocket error: ${message}`), { status: 502, type: 'upstream_error' }));
        });

        ws.addEventListener('close', (ev) => {
            if (settled) return;
            if (accumulatedText) succeed();
            else {
                fail(Object.assign(new Error(`Alice WebSocket closed before reply (code ${ev?.code || 0})`), {
                    status: 502,
                    type: 'upstream_error',
                }));
            }
        });
    });
}

module.exports = {
    ALICE_MODEL_CONFIGS,
    DEFAULT_BASE_URL,
    DEFAULT_WS_URL,
    loadAliceAccounts,
    hasAliceAuth,
    aliceAccountStatus,
    selectAliceAccount,
    markAliceFailure,
    buildAliceHeaders,
    aliceRpc,
    fetchAliceState,
    listAliceDialogs,
    buildSynchronizeStateEvent,
    buildTextInputEvent,
    parseUniProxyMessage,
    runAliceCompletion,
};
