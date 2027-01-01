#!/usr/bin/env node
/*
  Diagnostic probe for alice.yandex.ru using your local alice-auth.json.
  1. Verifies POST /rpc/get_alice_state (shows available models & auth validity).
  2. Lists captured x-ya-* header NAMES (never prints secret values).
  3. Tests multiple TextInput variants over wss://alice.yandex.ru/uni.ws and
     writes a sanitized (secret-free) trace to alice-ws-trace.json.

  Usage:
    npm run alice:probe
*/
'use strict';

const crypto = require('crypto');
const path = require('path');
const { loadDotEnv } = require('../lib/env');
const { secureWriteJson } = require('./auth_import');
const { sanitizePayload, summarizeBody } = require('./alice_chrome_auth');
const {
    loadAliceAccounts,
    fetchAliceState,
    listAliceDialogs,
    buildAliceHeaders,
    buildSynchronizeStateEvent,
    buildTextInputEvent,
    parseUniProxyMessage,
} = require('../lib/providers/alice');

const repoRoot = path.resolve(__dirname, '..');
loadDotEnv(path.join(repoRoot, '.env'));

async function testWsVariant(account, variant) {
    const headers = buildAliceHeaders(account);
    delete headers['content-type'];
    delete headers.accept;

    const result = {
        variant: variant.name,
        wsConnected: false,
        wsCloseCode: null,
        wsError: null,
        effectiveMode: null,
        replyText: null,
        receivedCount: 0,
        sentFrame: null,
        finalFrame: null,
    };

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
        const timer = setTimeout(finish, 18000);

        const sendInput = () => {
            if (inputSent || done) return;
            inputSent = true;
            const input = buildTextInputEvent(account, variant.params);
            result.sentFrame = sanitizePayload(input);
            ws.send(JSON.stringify(input));
        };

        ws.addEventListener('open', () => {
            result.wsConnected = true;
            const sync = buildSynchronizeStateEvent(account);
            ws.send(JSON.stringify(sync));
            setTimeout(sendInput, 1200);
        });

        ws.addEventListener('message', (ev) => {
            result.receivedCount++;
            const raw = typeof ev.data === 'string' ? ev.data : String(ev.data || '');
            let json = null;
            try { json = JSON.parse(raw); } catch {}
            const parsed = parseUniProxyMessage(raw);
            if (parsed.kind === 'ack') {
                sendInput();
                return;
            }
            if (parsed.kind === 'error') {
                result.wsError = `${parsed.name}: ${parsed.message}`;
                result.finalFrame = summarizeBody(raw);
                finish();
                return;
            }
            if (parsed.kind === 'delta' || parsed.kind === 'final') {
                if (parsed.text) result.replyText = parsed.text;
                const eff = json?.directive?.payload?.effective_alice_2_settings
                    || json?.directive?.payload?.response?.alice_2_effective_settings?.effective_settings;
                if (eff?.mode) result.effectiveMode = eff.mode;
                if (parsed.done) {
                    result.finalFrame = summarizeBody(raw);
                    finish();
                }
            }
        });

        ws.addEventListener('error', (err) => {
            result.wsError = err?.message || 'WebSocket error';
        });

        ws.addEventListener('close', (ev) => {
            result.wsCloseCode = ev?.code ?? null;
            finish();
        });
    });

    return result;
}

async function main() {
    const accounts = loadAliceAccounts(repoRoot);
    if (accounts.length === 0) {
        console.error('[alice-probe] Не найден alice-auth.json. Сначала выполните `npm run alice:har -- ./alice.har`.');
        process.exit(1);
    }
    const account = accounts[0];
    const headerKeys = Object.keys(account.config.headers || {}).sort();
    console.log(`[alice-probe] Аккаунт: ${account.id} (ws: ${account.config.wsUrl})`);
    console.log(`[alice-probe] Сохранённые заголовки (только имена): ${headerKeys.join(', ') || 'нет'}`);

    const trace = {
        capturedAt: new Date().toISOString(),
        headerKeys,
        rpcStateOk: false,
        hasExistingDialog: false,
        models: [],
        variants: [],
    };

    let existingDialogId = null;
    try {
        const state = await fetchAliceState(account);
        trace.rpcStateOk = true;
        trace.models = (state?.AliceModels?.Models || []).map(m => ({
            id: m.Id,
            mode: m.ModeInfo?.mode || '',
            preset: m.ModeInfo?.preset || '',
        }));
        console.log(`[alice-probe] /rpc/get_alice_state OK — моделей: ${trace.models.length}`);
    } catch (err) {
        console.error('[alice-probe] /rpc/get_alice_state ERROR:', err.message);
        trace.rpcError = err.message;
    }

    try {
        const dialogs = await listAliceDialogs(account, 5);
        existingDialogId = dialogs?.objects?.[0]?.dialog?.dialog_id || null;
        trace.hasExistingDialog = Boolean(existingDialogId);
    } catch {}

    if (typeof WebSocket === 'undefined') {
        console.error('[alice-probe] Нужен Node.js 22+ для проверки WebSocket.');
        secureWriteJson(path.join(repoRoot, 'alice-ws-trace.json'), trace);
        process.exit(1);
    }

    const variants = [
        {
            name: 'A_pro_with_features_and_experiments',
            params: { text: 'Привет! Назови столицу Франции одним словом.', mode: 'Pro', includeExperiments: true, includeFeatures: true },
        },
        {
            name: 'B_pro_with_fresh_dialog_id',
            params: {
                text: 'Привет! Назови столицу Франции одним словом.',
                mode: 'Pro',
                dialogId: crypto.randomUUID(),
                includeExperiments: true,
                includeFeatures: true,
            },
        },
        {
            name: 'C_pro_with_dedicated_chat_and_base_fallback',
            params: {
                text: 'Привет! Назови столицу Франции одним словом.',
                mode: 'Base',
                dialogId: existingDialogId || crypto.randomUUID(),
                includeExperiments: true,
                includeFeatures: true,
                headerExtras: { dialog_type: 'DEDICATED_CHAT' },
            },
        },
    ];

    for (const v of variants) {
        console.log(`[alice-probe] Тестирую вариант ${v.name}...`);
        const res = await testWsVariant(account, v);
        trace.variants.push(res);
        console.log(`  -> mode=${res.effectiveMode || '-'} reply=${JSON.stringify((res.replyText || '').slice(0, 100))}${res.wsError ? ` err=${res.wsError}` : ''}`);
    }

    const outFile = path.join(repoRoot, 'alice-ws-trace.json');
    secureWriteJson(outFile, trace);
    console.log(`[alice-probe] Безопасный отчёт сохранён: ${outFile}`);
}

main().catch(err => {
    console.error('[alice-probe] FATAL:', err.message || err);
    process.exit(1);
});
