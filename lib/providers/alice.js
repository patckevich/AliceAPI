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
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15000;
const DEFAULT_WS_ACK_TIMEOUT_MS = 30000;
const DEFAULT_WS_THINKING_TIMEOUT_MS = 180000;
const DEFAULT_WS_DEEP_THINKING_TIMEOUT_MS = 360000;
const DEFAULT_WS_STREAM_IDLE_TIMEOUT_MS = 60000;
const DEFAULT_WS_IDLE_TIMEOUT_MS = DEFAULT_WS_STREAM_IDLE_TIMEOUT_MS;
const DEFAULT_WS_MAX_MS = 420000;
const DEFAULT_WS_DEEP_MAX_MS = 600000;
const DEFAULT_WS_WATCHDOG_TICK_MS = 5000;
const DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

function isDeepThinkingMode(mode = '', preset = '') {
    const m = String(mode || '');
    const p = String(preset || '');
    return m === 'DeepResearch' || p === 'thinking' || /think|research/i.test(m);
}

function resolveAliceTimeouts(mode = 'Pro', preset = '', overrides = {}) {
    const deep = isDeepThinkingMode(mode, preset);
    const hasCustomIdle = overrides.idleTimeoutMs !== undefined && overrides.idleTimeoutMs !== null;
    const streamIdleFallback = envNumber(
        'ALICE_WS_STREAM_IDLE_TIMEOUT_MS',
        envNumber('ALICE_WS_IDLE_TIMEOUT_MS', DEFAULT_WS_IDLE_TIMEOUT_MS, 1000),
        1000
    );
    const thinkingFallback = deep
        ? envNumber('ALICE_WS_DEEP_THINKING_TIMEOUT_MS', DEFAULT_WS_DEEP_THINKING_TIMEOUT_MS, 1000)
        : envNumber('ALICE_WS_THINKING_TIMEOUT_MS', DEFAULT_WS_THINKING_TIMEOUT_MS, 1000);
    const maxFallback = deep
        ? envNumber('ALICE_WS_DEEP_MAX_MS', DEFAULT_WS_DEEP_MAX_MS, 1000)
        : envNumber('ALICE_WS_MAX_MS', DEFAULT_WS_MAX_MS, 1000);

    const connectTimeoutMs = Math.max(50, Number(overrides.connectTimeoutMs ?? envNumber('ALICE_WS_CONNECT_TIMEOUT_MS', DEFAULT_WS_CONNECT_TIMEOUT_MS, 1000)));
    const ackTimeoutMs = Math.max(50, Number(overrides.ackTimeoutMs ?? envNumber('ALICE_WS_ACK_TIMEOUT_MS', DEFAULT_WS_ACK_TIMEOUT_MS, 1000)));
    const streamIdleTimeoutMs = Math.max(50, Number(overrides.streamIdleTimeoutMs ?? (hasCustomIdle ? overrides.idleTimeoutMs : streamIdleFallback)));
    const thinkingTimeoutMs = Math.max(50, Number(overrides.thinkingTimeoutMs ?? (hasCustomIdle ? overrides.idleTimeoutMs : thinkingFallback)));
    const maxTimeoutMs = Math.max(50, Number(overrides.maxTimeoutMs ?? maxFallback));
    const watchdogTickMs = Math.max(20, Number(overrides.watchdogTickMs ?? envNumber('ALICE_WS_WATCHDOG_TICK_MS', DEFAULT_WS_WATCHDOG_TICK_MS, 200)));

    return {
        deep,
        connectTimeoutMs,
        ackTimeoutMs,
        thinkingTimeoutMs,
        streamIdleTimeoutMs,
        maxTimeoutMs,
        watchdogTickMs,
    };
}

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

function parseHeaderList(raw) {
    if (!raw) return [];
    const str = String(raw).trim();
    if (!str) return [];
    if (str.startsWith('[')) {
        try {
            const parsed = JSON.parse(str);
            return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
        } catch {}
    }
    return str.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
}

function parseExperiments(headers = {}) {
    const out = {};
    const rawExp = headers['x-ya-experiments'];
    if (rawExp) {
        const str = String(rawExp).trim();
        if (str.startsWith('{')) {
            try {
                const parsed = JSON.parse(str);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    Object.assign(out, parsed);
                }
            } catch {}
        } else {
            for (const item of parseHeaderList(str)) {
                const eq = item.indexOf('=');
                if (eq > 0) out[item.slice(0, eq)] = item.slice(eq + 1);
                else out[item] = '1';
            }
        }
    }
    return out;
}

function parseTestIds(headers = {}) {
    return parseHeaderList(headers['x-ya-test-ids']);
}

function buildApplicationBlock(account) {
    const headers = account?.config?.headers || {};
    const uuid = account?.config?.uuid || headers['x-ya-uuid'] || crypto.randomUUID();
    const rawApp = String(headers['x-ya-application'] || '').trim();
    let appBlock = {
        app_id: headers['x-ya-app-id'] || 'ru.yandex.webstandalone.desktop',
        app_version: '1.0.0',
        os_version: '1.0',
        platform: headers['x-ya-platform'] || 'web',
        uuid,
        device_id: headers['x-ya-device-id'] || uuid,
        device_model: headers['x-ya-device-model'] || 'browser',
    };
    if (rawApp && rawApp.startsWith('{')) {
        try {
            const parsed = JSON.parse(rawApp);
            if (parsed && typeof parsed === 'object') appBlock = { ...appBlock, ...parsed, uuid };
        } catch {}
    }
    return appBlock;
}

function buildSynchronizeStateEvent(account, messageId = crypto.randomUUID()) {
    const headers = account?.config?.headers || {};
    const uuid = account?.config?.uuid || headers['x-ya-uuid'] || crypto.randomUUID();
    const supportedFeatures = parseHeaderList(headers['x-ya-supported-features']);
    const experiments = parseExperiments(headers);
    const testIds = parseTestIds(headers);
    const lang = headers['x-ya-language'] === 'ru' ? 'ru-RU' : (headers['x-ya-language'] || 'ru-RU');
    const payload = {
        uuid,
        auth_token: account?.config?.oauthToken || undefined,
        lang,
        vins: {
            application: buildApplicationBlock(account),
        },
        user_agent: 'AliceWeb',
        disable_local_experiments: false,
        ...(supportedFeatures.length > 0 ? { supported_features: supportedFeatures } : {}),
        ...(Object.keys(experiments).length > 0 ? { experiments } : {}),
        ...(testIds.length > 0 ? { test_ids: testIds } : {}),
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

function buildTextInputEvent(account, {
    text,
    mode = 'Pro',
    preset = '',
    dialogId = null,
    messageId = crypto.randomUUID(),
    includeExperiments = true,
    includeFeatures = true,
    extraOptions = {},
    headerExtras = {},
}) {
    const headers = account?.config?.headers || {};
    const supportedFeatures = includeFeatures ? parseHeaderList(headers['x-ya-supported-features']) : [];
    const experiments = includeExperiments ? parseExperiments(headers) : {};
    const testIds = includeExperiments ? parseTestIds(headers) : [];
    const alice2Settings = { mode };
    if (preset) alice2Settings.preset = preset;
    const nowSec = Math.floor(Date.now() / 1000);
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Moscow';
    const requestHeader = {
        request_id: crypto.randomUUID(),
        ...(dialogId ? { dialog_id: dialogId, dialog_type: 'DEDICATED_CHAT' } : {}),
        ...headerExtras,
    };
    const payload = {
        header: requestHeader,
        request: {
            event: {
                type: 'text_input',
                text,
            },
            ...(dialogId ? { dialog_id: dialogId } : {}),
            ...(Object.keys(experiments).length > 0 ? { experiments } : {}),
            ...(testIds.length > 0 ? { test_ids: testIds } : {}),
            reset_session: false,
            voice_session: false,
            device_state: {},
            additional_options: {
                client_time: nowSec,
                timezone,
                alice_2_settings: alice2Settings,
                ...(preset ? { preset } : {}),
                ...(supportedFeatures.length > 0 ? { supported_features: supportedFeatures } : {}),
                ...extraOptions,
            },
            alice_2_settings: alice2Settings,
        },
        application: buildApplicationBlock(account),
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
        else if (typeof card.text_card?.text === 'string' && card.text_card.text.trim()) parts.push(card.text_card.text);
        else if (typeof card.neuro_structured_blocks_card?.plain_text === 'string' && card.neuro_structured_blocks_card.plain_text.trim()) {
            parts.push(card.neuro_structured_blocks_card.plain_text);
        }
        else if (typeof card.markdown_card?.text === 'string' && card.markdown_card.text.trim()) parts.push(card.markdown_card.text);
        else if (typeof card.text_card?.markdown === 'string' && card.text_card.markdown.trim()) parts.push(card.text_card.markdown);
        else if (typeof card.body?.text === 'string' && card.body.text.trim()) parts.push(card.body.text);
    }
    return parts.join('\n').trim();
}

function extractReasoningFromCards(cards = []) {
    if (!Array.isArray(cards)) return '';
    const parts = [];
    for (const card of cards) {
        if (!card || typeof card !== 'object') continue;
        if (typeof card.thinking_card?.text === 'string' && card.thinking_card.text.trim()) parts.push(card.thinking_card.text);
        else if (typeof card.reasoning_card?.text === 'string' && card.reasoning_card.text.trim()) parts.push(card.reasoning_card.text);
    }
    return parts.join('\n').trim();
}

function extractAnyAliceText(payload = {}, resp = {}) {
    if (typeof resp?.text === 'string' && resp.text.trim()) return resp.text;
    const cardsText = extractTextFromCards(resp?.cards || payload?.cards);
    if (cardsText) return cardsText;
    const singleCard = resp?.card || payload?.card;
    if (typeof singleCard?.text === 'string' && singleCard.text.trim()) return singleCard.text;
    if (typeof singleCard?.text_card?.text === 'string' && singleCard.text_card.text.trim()) return singleCard.text_card.text;
    if (typeof singleCard?.neuro_structured_blocks_card?.plain_text === 'string' && singleCard.neuro_structured_blocks_card.plain_text.trim()) {
        return singleCard.neuro_structured_blocks_card.plain_text;
    }
    if (typeof singleCard?.markdown_card?.text === 'string' && singleCard.markdown_card.text.trim()) return singleCard.markdown_card.text;
    if (typeof payload?.text === 'string' && payload.text.trim()) return payload.text;
    if (typeof payload?.delta === 'string' && payload.delta) return payload.delta;
    if (typeof payload?.chunk === 'string' && payload.chunk) return payload.chunk;
    if (typeof resp?.delta === 'string' && resp.delta) return resp.delta;
    if (typeof resp?.chunk === 'string' && resp.chunk) return resp.chunk;
    if (typeof resp?.output_speech?.text === 'string' && resp.output_speech.text.trim()) return resp.output_speech.text;
    if (typeof payload?.output_speech?.text === 'string' && payload.output_speech.text.trim()) return payload.output_speech.text;
    if (typeof payload?.streaming_response?.text === 'string' && payload.streaming_response.text) return payload.streaming_response.text;
    if (typeof payload?.response?.content?.text === 'string' && payload.response.content.text) return payload.response.content.text;
    return '';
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
    const routingDialogId = msg?.streaming?.routing?.dialog_id || null;

    if (name === 'SynchronizeStateResponse' || name === 'Ack') {
        return { kind: 'ack', namespace, name, dialogId: payload?.header?.dialog_id || routingDialogId || null };
    }

    if (namespace === 'System' && (name === 'Exception' || name === 'Error' || name === 'InvalidAuth')) {
        const message = payload?.message || payload?.error?.message || name;
        const code = Number(payload?.code || payload?.error?.code || 0);
        return { kind: 'error', namespace, name, message: String(message), code };
    }

    if (name === 'DialogControl') {
        return {
            kind: 'other',
            namespace,
            name,
            dialogId: payload?.object_id?.dialog_id || routingDialogId || null,
            payload,
        };
    }

    let parsedJsonResp = null;
    if (payload && typeof payload.json_response === 'object' && payload.json_response !== null) {
        parsedJsonResp = payload.json_response;
    } else if (payload && typeof payload.json_response === 'string' && payload.json_response.trim().startsWith('{')) {
        try { parsedJsonResp = JSON.parse(payload.json_response); } catch {}
    }

    if (name === 'DeferredAliceResponse' || parsedJsonResp) {
        const jsonResp = parsedJsonResp || {};
        const baseResp = jsonResp.base_response || jsonResp;
        const text = extractAnyAliceText(payload, baseResp) || extractAnyAliceText(jsonResp, baseResp);
        const reasoning = typeof baseResp?.reasoning_text === 'string'
            ? baseResp.reasoning_text
            : (typeof baseResp?.thinking === 'string'
                ? baseResp.thinking
                : (typeof jsonResp?.reasoning_text === 'string'
                    ? jsonResp.reasoning_text
                    : (typeof jsonResp?.thinking === 'string'
                        ? jsonResp.thinking
                        : extractReasoningFromCards(baseResp?.cards || jsonResp?.cards))));
        const isLast = jsonResp.is_last === true || payload.is_last === true || payload.is_final === true;
        const dialogId = payload?.header?.dialog_id || baseResp?.dialog_id || jsonResp?.dialog_id || payload?.dialog_id || routingDialogId || null;
        return {
            kind: isLast ? 'final' : 'delta',
            namespace,
            name,
            text,
            reasoning,
            dialogId,
            done: isLast,
        };
    }

    if (/(StreamEnd|StreamingEnd|StreamFinished|EndOfStream|ResponseEnd|Done)$/i.test(name)) {
        const resp = payload.response || payload;
        return {
            kind: 'final',
            namespace,
            name,
            text: extractAnyAliceText(payload, resp),
            reasoning: '',
            dialogId: payload?.header?.dialog_id || resp?.dialog_id || payload?.dialog_id || routingDialogId || null,
            done: true,
        };
    }

    const resp = payload.response || payload;
    const isStreamingStart = Boolean(
        resp?.is_streaming === true || payload?.voice_response?.is_streaming_response === true
    );
    const hasResponseShape = (
        name === 'VinsResponse'
        || name === 'AliceResponse'
        || name === 'StreamResponse'
        || /Response|Stream|Chunk|Delta|Partial|Card|Message/i.test(name)
        || Boolean(payload?.response)
    );

    if (hasResponseShape) {
        const dialogId = payload?.header?.dialog_id || resp?.dialog_id || payload?.dialog_id || routingDialogId || null;
        const text = extractAnyAliceText(payload, resp);
        const reasoning = typeof resp?.reasoning_text === 'string'
            ? resp.reasoning_text
            : (typeof resp?.thinking === 'string' ? resp.thinking : (typeof payload?.thinking === 'string' ? payload.thinking : extractReasoningFromCards(resp?.cards || payload?.cards)));

        // VinsResponse with is_streaming: true and empty text is only the header —
        // keep the WebSocket open for the actual DeferredAliceResponse frames!
        if (isStreamingStart && !text && payload?.is_final !== true && resp?.is_final !== true) {
            return {
                kind: 'stream_start',
                namespace,
                name,
                text: '',
                reasoning,
                dialogId,
                done: false,
            };
        }

        const isExplicitlyPartial = name === 'StreamResponse'
            || /Chunk|Delta|Partial/i.test(name)
            || payload?.is_final === false
            || resp?.is_final === false
            || (isStreamingStart && payload?.is_final !== true && resp?.is_final !== true);
        const isDone = !isExplicitlyPartial && (
            name === 'VinsResponse'
            || name === 'AliceResponse'
            || payload?.is_final === true
            || resp?.is_final === true
        );
        return {
            kind: isDone ? 'final' : 'delta',
            namespace,
            name,
            text,
            reasoning,
            dialogId,
            done: isDone,
        };
    }

    return { kind: 'other', namespace, name, dialogId: routingDialogId || null, payload };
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
    idleTimeoutMs = undefined,
    connectTimeoutMs = undefined,
    ackTimeoutMs = undefined,
    thinkingTimeoutMs = undefined,
    streamIdleTimeoutMs = undefined,
    maxTimeoutMs = undefined,
    watchdogTickMs = undefined,
}) {
    if (typeof WebSocketImpl !== 'function') {
        throw new Error('Alice WebSocket provider requires Node.js 22+ (built-in WebSocket).');
    }
    const wsUrl = String(account?.config?.wsUrl || aliceWsUrl());
    const headers = buildAliceHeaders(account);
    delete headers['content-type'];
    delete headers.accept;

    const timeouts = resolveAliceTimeouts(mode, preset, {
        idleTimeoutMs,
        connectTimeoutMs,
        ackTimeoutMs,
        thinkingTimeoutMs,
        streamIdleTimeoutMs,
        maxTimeoutMs,
        watchdogTickMs,
    });
    const accountLabel = account?.id || 'unknown';

    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        let settled = false;
        let phase = 'connecting'; // connecting -> input_ack -> thinking -> streaming
        let phaseEnteredAt = startedAt;
        let lastFrameAt = startedAt;
        let lastProgressAt = startedAt;
        let accumulatedText = '';
        let accumulatedReasoning = '';
        // Alice agent/expert/reasoning modes (e.g. agents_RnServiceAliceExpert) silently
        // drop DeferredAliceResponse streams unless a DEDICATED_CHAT dialog_id is provided.
        let resolvedDialogId = dialogId || crypto.randomUUID();
        let syncSent = false;
        let inputSent = false;
        let thinkingLogged = false;
        let fallbackInputTimer = null;
        let watchdogTimer = null;
        const seenFrames = [];

        const ws = new WebSocketImpl(wsUrl, { headers });

        const summarizeSeenFrames = () => (seenFrames.length ? seenFrames.join(', ') : 'none');

        const setPhase = (nextPhase) => {
            const rank = { connecting: 0, input_ack: 1, thinking: 2, streaming: 3 };
            if ((rank[nextPhase] ?? -1) > (rank[phase] ?? -1)) {
                phase = nextPhase;
                phaseEnteredAt = Date.now();
                lastProgressAt = phaseEnteredAt;
                if (phase === 'thinking' && !thinkingLogged) {
                    thinkingLogged = true;
                    console.log(`[alice:${accountLabel}] Request accepted — waiting for Alice (mode=${mode}${preset ? `, preset=${preset}` : ''}, thinkingTimeout=${Math.round(timeouts.thinkingTimeoutMs / 1000)}s, max=${Math.round(timeouts.maxTimeoutMs / 1000)}s)`);
                }
            }
        };

        const cleanup = () => {
            clearTimeout(fallbackInputTimer);
            clearInterval(watchdogTimer);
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

        const makeTimeoutError = (reason, limitMs) => {
            const elapsedMs = Date.now() - startedAt;
            const frames = summarizeSeenFrames();
            console.warn(`[alice:${accountLabel}] Watchdog timeout phase=${phase} elapsed=${elapsedMs}ms limit=${limitMs}ms frames=[${frames}]`);
            return Object.assign(new Error(`${reason} after ${limitMs}ms (phase: ${phase}, elapsed: ${elapsedMs}ms, frames: ${frames})`), {
                name: 'TimeoutError',
                status: 504,
                type: 'request_timeout',
                phase,
                elapsedMs,
            });
        };

        const checkWatchdog = () => {
            if (settled) return;
            const now = Date.now();
            const elapsed = now - startedAt;

            // Detect dead/half-closed socket that never emitted a `close` event.
            if ((ws.readyState === 2 || ws.readyState === 3) && now - lastFrameAt >= Math.min(2000, timeouts.connectTimeoutMs)) {
                if (accumulatedText) {
                    console.warn(`[alice:${accountLabel}] Returning partial reply (${accumulatedText.length} chars): socket stuck in readyState=${ws.readyState}`);
                    succeed();
                } else {
                    const frames = summarizeSeenFrames();
                    fail(Object.assign(new Error(`Alice WebSocket closed unexpectedly (readyState=${ws.readyState}, phase=${phase}, frames: ${frames})`), {
                        status: 502,
                        type: 'upstream_error',
                        phase,
                    }));
                }
                return;
            }

            // Hard ceiling prevents leaked sockets even if frames keep arriving.
            if (elapsed >= timeouts.maxTimeoutMs) {
                if (accumulatedText) {
                    console.warn(`[alice:${accountLabel}] Reached max timeout (${timeouts.maxTimeoutMs}ms) — returning partial reply (${accumulatedText.length} chars)`);
                    succeed();
                } else {
                    fail(makeTimeoutError('Alice WebSocket exceeded max timeout', timeouts.maxTimeoutMs));
                }
                return;
            }

            if (phase === 'connecting' && now - phaseEnteredAt >= timeouts.connectTimeoutMs) {
                fail(makeTimeoutError('Alice WebSocket handshake timed out', timeouts.connectTimeoutMs));
                return;
            }
            if (phase === 'input_ack' && now - phaseEnteredAt >= timeouts.ackTimeoutMs) {
                fail(makeTimeoutError('Alice did not acknowledge the request', timeouts.ackTimeoutMs));
                return;
            }
            if (phase === 'thinking' && now - lastProgressAt >= timeouts.thinkingTimeoutMs) {
                fail(makeTimeoutError('Alice stopped responding while thinking', timeouts.thinkingTimeoutMs));
                return;
            }
            if (phase === 'streaming' && now - lastProgressAt >= timeouts.streamIdleTimeoutMs) {
                if (accumulatedText) {
                    console.warn(`[alice:${accountLabel}] Stream stalled for ${timeouts.streamIdleTimeoutMs}ms — returning partial reply (${accumulatedText.length} chars)`);
                    succeed();
                } else {
                    fail(makeTimeoutError('Alice WebSocket idle timeout', timeouts.streamIdleTimeoutMs));
                }
            }
        };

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
            clearTimeout(fallbackInputTimer);
            setPhase('input_ack');
            ws.send(JSON.stringify(buildTextInputEvent(account, {
                text,
                mode,
                preset,
                dialogId: resolvedDialogId,
            })));
        };

        watchdogTimer = setInterval(checkWatchdog, timeouts.watchdogTickMs);

        ws.addEventListener('open', () => {
            if (settled) return;
            lastFrameAt = Date.now();
            syncSent = true;
            ws.send(JSON.stringify(buildSynchronizeStateEvent(account)));
            // Fallback in case the server doesn't send an explicit ack frame before accepting input.
            fallbackInputTimer = setTimeout(() => { if (!inputSent && !settled) sendInput(); }, 1500);
            fallbackInputTimer.unref?.();
        });

        ws.addEventListener('message', (ev) => {
            if (settled) return;
            lastFrameAt = Date.now();
            const data = ev?.data;
            if (typeof data !== 'string') {
                const byteLen = data?.byteLength ?? data?.size ?? data?.length ?? 0;
                if (seenFrames.length < 20) seenFrames.push(`binary(${byteLen}b)`);
                if (inputSent) setPhase('thinking');
                return;
            }
            const parsed = parseUniProxyMessage(data);
            if (seenFrames.length < 20) {
                const tag = `${parsed.kind}:${parsed.namespace || ''}.${parsed.name || ''}${parsed.text ? `(t=${parsed.text.length})` : ''}${parsed.done ? '!' : ''}`;
                seenFrames.push(tag);
            }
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
                    phase,
                }));
                return;
            }

            if (parsed.name === 'InputStartAck' || parsed.kind === 'stream_start' || parsed.name === 'DialogControl') {
                setPhase('thinking');
                return;
            }

            if (parsed.kind === 'delta' || parsed.kind === 'final') {
                const prevText = accumulatedText;
                const prevReasoning = accumulatedReasoning;
                accumulatedText = mergeStreamText(accumulatedText, parsed.text);
                accumulatedReasoning = mergeStreamText(accumulatedReasoning, parsed.reasoning);
                const textGrew = accumulatedText !== prevText;
                const reasoningGrew = accumulatedReasoning !== prevReasoning;

                if (textGrew) {
                    setPhase('streaming');
                    lastProgressAt = Date.now();
                } else if (reasoningGrew) {
                    setPhase('thinking');
                    lastProgressAt = Date.now();
                } else if (inputSent) {
                    // Empty DeferredAliceResponse means Alice accepted the turn and is still thinking,
                    // but intentionally does NOT refresh lastProgressAt so endless empty frames cannot hang forever.
                    setPhase('thinking');
                }

                if (typeof onDelta === 'function' && (textGrew || reasoningGrew)) {
                    onDelta(accumulatedText, accumulatedReasoning);
                }
                if (parsed.done) {
                    if (accumulatedText) {
                        succeed();
                    } else {
                        const frames = summarizeSeenFrames();
                        console.warn(`[alice:${accountLabel}] Final frame arrived with empty text frames=[${frames}]`);
                        fail(Object.assign(new Error(`Alice returned an empty response (frames: ${frames})`), {
                            status: 502,
                            type: 'upstream_error',
                            phase,
                        }));
                    }
                }
            }
        });

        ws.addEventListener('error', (err) => {
            const message = err?.message || err?.error?.message || 'WebSocket connection error';
            fail(Object.assign(new Error(`Alice WebSocket error: ${message}`), { status: 502, type: 'upstream_error', phase }));
        });

        ws.addEventListener('close', (ev) => {
            if (settled) return;
            if (accumulatedText) {
                if (phase !== 'streaming' || (ev?.code && ev.code !== 1000)) {
                    console.warn(`[alice:${accountLabel}] WS closed (code ${ev?.code || 0}) — returning accumulated reply (${accumulatedText.length} chars)`);
                }
                succeed();
            } else {
                const frames = summarizeSeenFrames();
                console.warn(`[alice:${accountLabel}] WS closed early (code ${ev?.code || 0}, phase=${phase}) frames=[${frames}]`);
                fail(Object.assign(new Error(`Alice WebSocket closed before reply (code ${ev?.code || 0}, phase: ${phase}, frames: ${frames})`), {
                    status: 502,
                    type: 'upstream_error',
                    phase,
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
    isDeepThinkingMode,
    resolveAliceTimeouts,
    runAliceCompletion,
};
