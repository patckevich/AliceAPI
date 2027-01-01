#!/usr/bin/env node
/*
  Diagnostic probe for alice.yandex.ru using your local alice-auth.json.
  Keeps the WebSocket open after `VinsResponse (is_streaming: true)` so we
  capture ALL actual streamed reply frames into alice-ws-trace.json (secrets redacted).

  Usage:
    npm run alice:probe
*/
'use strict';

const crypto = require('crypto');
const path = require('path');
const { loadDotEnv } = require('../lib/env');
const { secureWriteJson } = require('./auth_import');
const { summarizeBody } = require('./alice_chrome_auth');
const {
    loadAliceAccounts,
    fetchAliceState,
    aliceRpc,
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
        replyText: '',
        receivedFrames: [],
    };

    await new Promise((resolve) => {
        const ws = new WebSocket(account.config.wsUrl, { headers });
        let inputSent = false;
        let done = false;
        let idleTimer = null;

        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(maxTimer);
            clearTimeout(idleTimer);
            try { ws.close(); } catch {}
            resolve();
        };
        const armIdle = (ms = 8000) => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(finish, ms);
        };
        const maxTimer = setTimeout(finish, 35000);

        const sendInput = () => {
            if (inputSent || done) return;
            inputSent = true;
            const input = buildTextInputEvent(account, variant.params);
            ws.send(JSON.stringify(input));
            armIdle(12000);
        };

        ws.addEventListener('open', () => {
            result.wsConnected = true;
            ws.send(JSON.stringify(buildSynchronizeStateEvent(account)));
            setTimeout(sendInput, 1200);
            armIdle(15000);
        });

        ws.addEventListener('message', (ev) => {
            const rawData = ev?.data;
            if (typeof rawData !== 'string') {
                const byteLen = rawData?.byteLength ?? rawData?.size ?? rawData?.length ?? 0;
                if (result.receivedFrames.length < 30) {
                    result.receivedFrames.push({
                        parsedKind: 'binary',
                        namespace: '',
                        name: `binary_${byteLen}b`,
                        done: false,
                        textPreview: '',
                        body: { byteLen },
                    });
                }
                console.log(`    <- binary (${byteLen} bytes)`);
                armIdle(12000);
                return;
            }
            const raw = rawData;
            let json = null;
            try { json = JSON.parse(raw); } catch {}
            const parsed = parseUniProxyMessage(raw);

            if (result.receivedFrames.length < 30) {
                result.receivedFrames.push({
                    parsedKind: parsed.kind,
                    namespace: parsed.namespace || '',
                    name: parsed.name || '',
                    done: Boolean(parsed.done),
                    textPreview: (parsed.text || '').slice(0, 120),
                    body: summarizeBody(raw),
                });
            }

            console.log(`    <- ${parsed.kind} ${parsed.namespace || ''}.${parsed.name || ''}${parsed.text ? `: ${parsed.text.slice(0, 80)}` : ''}`);

            if (parsed.kind === 'ack') {
                sendInput();
                return;
            }
            if (parsed.kind === 'error') {
                result.wsError = `${parsed.name}: ${parsed.message}`;
                finish();
                return;
            }
            const eff = json?.directive?.payload?.effective_alice_2_settings
                || json?.directive?.payload?.response?.alice_2_effective_settings?.effective_settings;
            if (eff?.mode) result.effectiveMode = eff.mode;

            if (parsed.text) {
                result.replyText = parsed.text.startsWith(result.replyText)
                    ? parsed.text
                    : result.replyText + parsed.text;
            }
            if (parsed.kind === 'stream_start') {
                // Keep listening long enough to capture slow/streaming responses or confirm silence.
                armIdle(20000);
                return;
            }
            if (parsed.kind === 'delta') {
                armIdle(12000);
                return;
            }
            if (parsed.done) {
                finish();
            } else {
                armIdle(15000);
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

    if (variant.params.dialogId && !result.replyText) {
        try {
            const rpcObj = await aliceRpc(account, '/rpc/dialog/get_objects', {
                object_ids: [{ dialog_id: variant.params.dialogId }],
            });
            result.dialogRpcCheck = summarizeBody(JSON.stringify(rpcObj));
        } catch (err) {
            result.dialogRpcError = err.message;
        }
    }

    return result;
}

async function main() {
    const accounts = loadAliceAccounts(repoRoot);
    if (accounts.length === 0) {
        console.error('[alice-probe] Не найден alice-auth.json. Сначала выполните `npm run alice:har -- ./alice.har`.');
        process.exit(1);
    }
    const account = accounts[0];
    console.log(`[alice-probe] Аккаунт: ${account.id} (ws: ${account.config.wsUrl})`);

    const trace = {
        capturedAt: new Date().toISOString(),
        rpcStateOk: false,
        variants: [],
    };

    try {
        await fetchAliceState(account);
        trace.rpcStateOk = true;
    } catch (err) {
        trace.rpcError = err.message;
    }

    const longPrompt = 'Привет! Назови столицу Италии и подробно объясни почему так называется. Как профессор по истории.';
    const freshDialogId = crypto.randomUUID();
    const variants = [
        {
            name: 'A_long_no_dialog_full_vins',
            params: {
                text: longPrompt,
                mode: 'Base',
                includeExperiments: true,
                includeFeatures: true,
            },
        },
        {
            name: 'B_long_dedicated_chat_rpc_check',
            params: {
                text: longPrompt,
                mode: 'Base',
                dialogId: freshDialogId,
                includeExperiments: true,
                includeFeatures: true,
                headerExtras: { dialog_type: 'DEDICATED_CHAT' },
            },
        },
        {
            name: 'C_long_no_features',
            params: {
                text: longPrompt,
                mode: 'Base',
                includeExperiments: true,
                includeFeatures: false,
            },
        },
    ];

    for (const v of variants) {
        console.log(`[alice-probe] Тестирую ${v.name}...`);
        const res = await testWsVariant(account, v);
        trace.variants.push(res);
        console.log(`  => mode=${res.effectiveMode || '-'} frames=${res.receivedFrames.length} replyLen=${(res.replyText || '').length} reply=${JSON.stringify((res.replyText || '').slice(0, 120))}${res.wsError ? ` err=${res.wsError}` : ''}`);
    }

    const outFile = path.join(repoRoot, 'alice-ws-trace.json');
    secureWriteJson(outFile, trace);
    console.log(`[alice-probe] Готово! Отчёт сохранён: ${outFile}`);
}

main().catch(err => {
    console.error('[alice-probe] FATAL:', err.message || err);
    process.exit(1);
});
