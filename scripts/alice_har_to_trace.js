#!/usr/bin/env node
/*
  Converts a browser-exported HAR file (Firefox, Chrome, Edge, Safari, etc.)
  for alice.yandex.ru into:
    1. alice-auth.json   — local cookies & auth headers (owner-only 0600, DO NOT SHARE)
    2. alice-trace.json  — sanitized protocol snapshot with secrets redacted (SAFE to share)

  Usage:
    npm run alice:har -- ./alice.har
*/
'use strict';

const fs = require('fs');
const path = require('path');

const { loadDotEnv } = require('../lib/env');
const { secureWriteJson } = require('./auth_import');
const {
    isInterestingUrl,
    sanitizeUrl,
    sanitizeHeaders,
    summarizeBody,
} = require('./alice_chrome_auth');

const repoRoot = path.resolve(__dirname, '..');
if (require.main === module) loadDotEnv(path.join(repoRoot, '.env'));

const TARGET_URL = 'https://alice.yandex.ru/';
const authOutPath = process.env.ALICE_AUTH_PATH || path.join(repoRoot, 'alice-auth.json');
const traceOutPath = path.join(repoRoot, 'alice-trace.json');

function headerArrayToObject(headers = []) {
    const out = {};
    for (const h of headers) {
        if (!h || !h.name) continue;
        out[String(h.name)] = String(h.value ?? '');
    }
    return out;
}

function convertHarToTraceAndAuth(har) {
    const entries = Array.isArray(har?.log?.entries) ? har.log.entries : [];
    const authHeaderNames = new Set();
    const authHeaders = {};
    const cookiesMap = new Map();
    const http = [];
    const websockets = [];

    for (const entry of entries) {
        const req = entry?.request || {};
        const res = entry?.response || {};
        const rawUrl = String(req.url || '');
        if (!isInterestingUrl(rawUrl)) continue;

        const reqHeaders = headerArrayToObject(req.headers);
        const resHeaders = headerArrayToObject(res.headers);

        for (const [k, v] of Object.entries(reqHeaders)) {
            const lk = k.toLowerCase();
            if ((/^(x-csrf-token|x-xsrf-token|x-retpath-y|authorization)$/i.test(lk) || lk.startsWith('x-ya-')) && v) {
                authHeaderNames.add(lk);
                authHeaders[lk] = String(v);
            }
        }
        for (const c of Array.isArray(req.cookies) ? req.cookies : []) {
            if (c?.name && c?.value) cookiesMap.set(String(c.name), String(c.value));
        }

        const mimeType = String(res.content?.mimeType || '');
        const reqBodyText = req.postData?.text || '';
        const resBodyText = res.content?.text || '';
        const isWs = /^wss?:\/\//i.test(rawUrl) || entry._resourceType === 'websocket';

        if (isWs) {
            const messages = Array.isArray(entry._webSocketMessages) ? entry._webSocketMessages : [];
            websockets.push({
                urlInfo: sanitizeUrl(rawUrl),
                sent: messages.filter(m => m.type === 'send').slice(0, 12).map(m => summarizeBody(String(m.data || ''))),
                received: messages.filter(m => m.type === 'receive').slice(0, 15).map(m => summarizeBody(String(m.data || ''))),
            });
            continue;
        }

        if (req.method === 'POST' || /json|event-stream/i.test(mimeType)) {
            http.push({
                method: req.method,
                type: entry._resourceType || 'XHR',
                urlInfo: sanitizeUrl(rawUrl),
                requestHeaders: sanitizeHeaders(reqHeaders),
                requestBody: summarizeBody(reqBodyText),
                status: res.status ?? null,
                responseHeaders: sanitizeHeaders(resHeaders),
                mimeType,
                responseBody: summarizeBody(resBodyText),
            });
        }
    }

    const cookieHeader = Array.from(cookiesMap.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    return {
        auth: {
            baseUrl: TARGET_URL,
            cookie: cookieHeader,
            headers: authHeaders,
            capturedAt: new Date().toISOString(),
        },
        trace: {
            capturedAt: new Date().toISOString(),
            target: TARGET_URL,
            source: 'har',
            detectedAuthHeaderNames: Array.from(authHeaderNames),
            cookieCount: cookiesMap.size,
            http: http.slice(-30),
            websockets,
        },
    };
}

function main() {
    const harPath = process.argv[2];
    if (!harPath) {
        console.error('Использование: npm run alice:har -- ./alice.har');
        process.exit(1);
    }
    const resolved = path.resolve(harPath);
    if (!fs.existsSync(resolved)) {
        console.error(`[alice-har] Файл не найден: ${resolved}`);
        process.exit(1);
    }
    const har = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const { auth, trace } = convertHarToTraceAndAuth(har);

    if (auth.cookie) {
        secureWriteJson(authOutPath, auth);
        console.log(`[alice-har] Локальная авторизация сохранена (НЕ пересылайте!): ${authOutPath}`);
    }
    secureWriteJson(traceOutPath, trace);
    console.log(`[alice-har] Безопасный отчёт (без секретов) сохранён: ${traceOutPath}`);
    console.log(`[alice-har] Захвачено HTTP-запросов: ${trace.http.length}, WebSocket-соединений: ${trace.websockets.length}`);
    console.log('[alice-har] Пришлите содержимое alice-trace.json в чат (НЕ alice-auth.json!).');
}

if (require.main === module) {
    try {
        main();
    } catch (err) {
        console.error('[alice-har] ERROR:', err.message || err);
        process.exit(1);
    }
}

module.exports = { convertHarToTraceAndAuth };
