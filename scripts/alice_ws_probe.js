#!/usr/bin/env node
/*
  Diagnostic probe for alice.yandex.ru using your local alice-auth.json.
  1. Verifies POST /rpc/get_alice_state (shows available models & auth validity).
  2. Connects to wss://alice.yandex.ru/uni.ws, sends SynchronizeState + TextInput("Привет"),
     and writes a sanitized (secret-free) frame trace to alice-ws-trace.json.

  Usage:
    npm run alice:probe
*/
'use strict';

const path = require('path');
const { loadDotEnv } = require('../lib/env');
const { secureWriteJson } = require('./auth_import');
const { sanitizePayload, summarizeBody } = require('./alice_chrome_auth');
const {
    loadAliceAccounts,
    fetchAliceState,
    buildAliceHeaders,
    buildSynchronizeStateEvent,
    buildTextInputEvent,
    parseUniProxyMessage,
} = require('../lib/providers/alice');

const repoRoot = path.resolve(__dirname, '..');
loadDotEnv(path.join(repoRoot, '.env'));

async function main() {
    const accounts = loadAliceAccounts(repoRoot);
    if (accounts.length === 0) {
        console.error('[alice-probe] Не найден alice-auth.json. Сначала выполните `npm run alice:har -- ./alice.har` или `npm run alice:capture`.');
        process.exit(1);
    }
    const account = accounts[0];
    console.log(`[alice-probe] Используем аккаунт: ${account.id} (ws: ${account.config.wsUrl})`);

    const trace = {
        capturedAt: new Date().toISOString(),
        rpcStateOk: false,
        models: [],
        wsConnected: false,
        wsCloseCode: null,
        wsError: null,
        sentFrames: [],
        receivedFrames: [],
    };

    try {
        const state = await fetchAliceState(account);
        trace.rpcStateOk = true;
        trace.models = (state?.AliceModels?.Models || []).map(m => ({
            id: m.Id,
            name: m.Name,
            mode: m.ModeInfo?.mode || '',
            preset: m.ModeInfo?.preset || '',
            maxInput: m.MaxInputLength || null,
        }));
        console.log(`[alice-probe] /rpc/get_alice_state OK — моделей: ${trace.models.length}`);
        for (const m of trace.models) {
            console.log(`  - ${m.id}: mode=${m.mode || '-'} preset=${m.preset || '-'} (${m.name})`);
        }
    } catch (err) {
        console.error('[alice-probe] /rpc/get_alice_state ERROR:', err.message);
        trace.rpcError = err.message;
    }

    if (typeof WebSocket === 'undefined') {
        console.error('[alice-probe] Нужен Node.js 22+ для проверки WebSocket.');
        secureWriteJson(path.join(repoRoot, 'alice-ws-trace.json'), trace);
        process.exit(1);
    }

    const headers = buildAliceHeaders(account);
    delete headers['content-type'];
    delete headers.accept;

    await new Promise((resolve) => {
        const ws = new WebSocket(account.config.wsUrl, { headers });
        let inputSent = false;
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.close(); } catch {}
            resolve();
        };
        const timer = setTimeout(finish, 15000);

        ws.addEventListener('open', () => {
            trace.wsConnected = true;
            console.log('[alice-probe] WebSocket подключён!');
            const sync = buildSynchronizeStateEvent(account);
            trace.sentFrames.push(sanitizePayload(sync));
            ws.send(JSON.stringify(sync));

            setTimeout(() => {
                if (inputSent || done) return;
                inputSent = true;
                const input = buildTextInputEvent(account, { text: 'Привет', mode: 'Pro' });
                trace.sentFrames.push(sanitizePayload(input));
                ws.send(JSON.stringify(input));
            }, 1000);
        });

        ws.addEventListener('message', (ev) => {
            const raw = typeof ev.data === 'string' ? ev.data : String(ev.data || '');
            const summary = summarizeBody(raw);
            if (trace.receivedFrames.length < 20) trace.receivedFrames.push(summary);
            const parsed = parseUniProxyMessage(raw);
            console.log(`[alice-probe] <- ${parsed.kind} ${parsed.namespace || ''}.${parsed.name || ''}${parsed.text ? `: ${parsed.text.slice(0, 80)}` : ''}`);
            if (parsed.kind === 'error' || parsed.done) finish();
        });

        ws.addEventListener('error', (err) => {
            trace.wsError = err?.message || 'WebSocket error';
            console.error('[alice-probe] WebSocket ERROR:', trace.wsError);
        });

        ws.addEventListener('close', (ev) => {
            trace.wsCloseCode = ev?.code ?? null;
            console.log(`[alice-probe] WebSocket закрыт (code=${trace.wsCloseCode})`);
            finish();
        });
    });

    const outFile = path.join(repoRoot, 'alice-ws-trace.json');
    secureWriteJson(outFile, trace);
    console.log(`[alice-probe] Безопасный отчёт сохранён: ${outFile}`);
    console.log('[alice-probe] Если ответ не пришёл — пришлите alice-ws-trace.json (секреты уже вырезаны).');
}

main().catch(err => {
    console.error('[alice-probe] FATAL:', err.message || err);
    process.exit(1);
});
