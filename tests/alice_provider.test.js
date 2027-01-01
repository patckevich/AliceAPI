'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');

const alice = require('../lib/providers/alice');
const { __test: serverInternals } = require('../server');

class MockWebSocket extends EventEmitter {
    constructor(url, options) {
        super();
        this.url = url;
        this.options = options;
        this.sent = [];
        queueMicrotask(() => this.emit('open'));
    }
    addEventListener(type, fn) {
        this.on(type, fn);
    }
    removeEventListener(type, fn) {
        this.off(type, fn);
    }
    send(data) {
        const parsed = JSON.parse(data);
        this.sent.push(parsed);
        const name = parsed?.event?.header?.name;
        if (name === 'SynchronizeState') {
            queueMicrotask(() => this.emit('message', {
                data: JSON.stringify({
                    directive: {
                        header: { namespace: 'System', name: 'SynchronizeStateResponse' },
                        payload: {},
                    },
                }),
            }));
        } else if (name === 'TextInput') {
            queueMicrotask(() => {
                this.emit('message', {
                    data: JSON.stringify({
                        directive: {
                            header: { namespace: 'Vins', name: 'StreamResponse' },
                            payload: {
                                header: { dialog_id: 'dlg-mock-1' },
                                response: { cards: [{ text: 'При' }], is_final: false },
                            },
                        },
                    }),
                });
                this.emit('message', {
                    data: JSON.stringify({
                        directive: {
                            header: { namespace: 'Vins', name: 'VinsResponse' },
                            payload: {
                                header: { dialog_id: 'dlg-mock-1' },
                                response: {
                                    cards: [{ text: 'Привет из mock Алисы!' }],
                                    reasoning_text: 'Краткое размышление',
                                },
                            },
                        },
                    }),
                });
            });
        }
    }
    close() {
        this.emit('close', { code: 1000 });
    }
}

test('Alice model configs are registered in server.js with provider=alice', () => {
    for (const id of ['alice', 'alice-pro', 'alice-base', 'alice-thinking', 'alice-deep-research']) {
        assert.ok(serverInternals.SUPPORTED_MODEL_IDS.includes(id), `missing ${id}`);
        assert.equal(serverInternals.MODEL_CONFIGS[id].provider, 'alice');
    }
    assert.equal(serverInternals.MODEL_CONFIGS['alice-deep-research'].alice_mode, 'DeepResearch');
    assert.equal(serverInternals.MODEL_CONFIGS['alice-deep-research'].alice_preset, 'thinking');
});

test('parseUniProxyMessage handles ack, delta, final, and errors', () => {
    assert.equal(alice.parseUniProxyMessage({
        directive: { header: { namespace: 'System', name: 'SynchronizeStateResponse' }, payload: {} },
    }).kind, 'ack');

    const finalMsg = alice.parseUniProxyMessage({
        directive: {
            header: { namespace: 'Vins', name: 'VinsResponse' },
            payload: {
                header: { dialog_id: 'd-1' },
                response: { cards: [{ text: 'Ответ' }] },
            },
        },
    });
    assert.equal(finalMsg.kind, 'final');
    assert.equal(finalMsg.text, 'Ответ');
    assert.equal(finalMsg.dialogId, 'd-1');
    assert.equal(finalMsg.done, true);

    const streamStart = alice.parseUniProxyMessage({
        directive: {
            header: { namespace: 'Vins', name: 'VinsResponse' },
            payload: {
                header: { dialog_id: 'd-stream' },
                response: { is_streaming: true, card: null, cards: [] },
                voice_response: { is_streaming_response: true },
            },
        },
    });
    assert.equal(streamStart.kind, 'stream_start');
    assert.equal(streamStart.done, false);
    assert.equal(streamStart.dialogId, 'd-stream');

    const deferredDelta = alice.parseUniProxyMessage({
        streaming: { source: 'InitialRequest', routing: { dialog_id: 'd-def-1' } },
        directive: {
            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
            payload: {
                json_response: {
                    is_last: false,
                    base_response: {
                        text: 'Пар',
                        cards: [{ text_card: { text: 'Пар' } }],
                    },
                },
            },
        },
    });
    assert.equal(deferredDelta.kind, 'delta');
    assert.equal(deferredDelta.done, false);
    assert.equal(deferredDelta.text, 'Пар');
    assert.equal(deferredDelta.dialogId, 'd-def-1');

    const deferredFinal = alice.parseUniProxyMessage({
        streaming: { source: 'InitialRequest', routing: { dialog_id: 'd-def-1' } },
        directive: {
            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
            payload: {
                json_response: {
                    is_last: true,
                    base_response: {
                        cards: [
                            { text_card: { text: 'Париж' } },
                            { sources_card: { sources: [] } },
                        ],
                    },
                },
            },
        },
    });
    assert.equal(deferredFinal.kind, 'final');
    assert.equal(deferredFinal.done, true);
    assert.equal(deferredFinal.text, 'Париж');
    assert.equal(deferredFinal.dialogId, 'd-def-1');

    const dialogCtrl = alice.parseUniProxyMessage({
        streaming: { source: 'BackgroundResponseStreaming', routing: { dialog_id: 'd-def-1' } },
        directive: {
            header: { namespace: 'System', name: 'DialogControl' },
            payload: { object_id: { dialog_id: 'd-def-1' } },
        },
    });
    assert.equal(dialogCtrl.kind, 'other');
    assert.equal(dialogCtrl.dialogId, 'd-def-1');

    const errMsg = alice.parseUniProxyMessage({
        directive: {
            header: { namespace: 'System', name: 'InvalidAuth' },
            payload: { message: 'Session expired', code: 401 },
        },
    });
    assert.equal(errMsg.kind, 'error');
    assert.equal(errMsg.code, 401);
});

test('runAliceCompletion completes handshake, streams deltas, and captures dialogId', async () => {
    const account = {
        id: 'alice_1',
        config: {
            baseUrl: 'https://alice.yandex.ru',
            wsUrl: 'wss://alice.yandex.ru/uni.ws',
            cookie: 'Session_id=mock-only',
            headers: { 'x-ya-platform': 'web' },
            uuid: '00000000-0000-0000-0000-000000000001',
        },
        cooldownUntil: 0,
        failures: 0,
        lastUsedAt: 0,
    };
    const deltas = [];
    const result = await alice.runAliceCompletion(account, {
        text: 'Привет',
        mode: 'Pro',
        preset: '',
        WebSocketImpl: MockWebSocket,
        onDelta: (content, reasoning) => deltas.push({ content, reasoning }),
    });
    assert.equal(result.dialogId, 'dlg-mock-1');
    assert.equal(result.text, 'Привет из mock Алисы!');
    assert.equal(result.reasoning, 'Краткое размышление');
    assert.ok(deltas.length >= 2);
});

test('fetchAliceState and listAliceDialogs call exact Alice RPC paths with cookies and x-ya-* headers', async () => {
    const seen = [];
    const mockServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, cookie: req.headers.cookie, yaApp: req.headers['x-ya-app-id'], body: JSON.parse(body || '{}') });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(req.url === '/rpc/get_alice_state'
                ? { AliceModels: { Models: [{ Id: 'pro', ModeInfo: { mode: 'Pro' } }] } }
                : { objects: [] }));
        });
    });
    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    try {
        const port = mockServer.address().port;
        const account = {
            id: 'alice_mock',
            config: {
                baseUrl: `http://127.0.0.1:${port}`,
                wsUrl: `ws://127.0.0.1:${port}/uni.ws`,
                cookie: 'Session_id=mock',
                headers: { 'x-ya-app-id': 'test-app' },
            },
            cooldownUntil: 0,
            failures: 0,
            lastUsedAt: 0,
        };
        const state = await alice.fetchAliceState(account);
        await alice.listAliceDialogs(account, 10);
        assert.equal(state.AliceModels.Models[0].Id, 'pro');
        assert.equal(seen[0].url, '/rpc/get_alice_state');
        assert.equal(seen[0].cookie, 'Session_id=mock');
        assert.equal(seen[0].yaApp, 'test-app');
        assert.equal(seen[1].url, '/rpc/dialog/list');
        assert.equal(seen[1].body.limit, 10);
    } finally {
        await new Promise(r => mockServer.close(r));
    }
});

test('selectAliceAccount fails with 503 no_auth when no Alice accounts are configured', () => {
    assert.throws(
        () => alice.selectAliceAccount([]),
        err => err.status === 503 && err.type === 'no_auth',
    );
});

test('POST /v1/chat/completions routes alice-base through server.js cleanly (non-stream and stream)', async () => {
    const origWS = globalThis.WebSocket;
    const origAccounts = [...serverInternals.aliceAccounts];
    globalThis.WebSocket = MockWebSocket;
    serverInternals.aliceAccounts.length = 0;
    serverInternals.aliceAccounts.push({
        id: 'alice_e2e_mock',
        file: 'mock',
        config: {
            baseUrl: 'https://alice.yandex.ru',
            wsUrl: 'wss://alice.yandex.ru/uni.ws',
            cookie: 'Session_id=mock-only',
            headers: { 'x-ya-platform': 'web' },
            uuid: '00000000-0000-0000-0000-000000000002',
        },
        cooldownUntil: 0,
        failures: 0,
        lastUsedAt: 0,
    });

    await new Promise(r => serverInternals.server.listen(0, '127.0.0.1', r));
    try {
        const port = serverInternals.server.address().port;
        const resp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-agent-session': 'alice-e2e-1' },
            body: JSON.stringify({
                model: 'alice-base',
                messages: [{ role: 'user', content: 'Привет!' }],
            }),
        });
        assert.equal(resp.status, 200);
        const data = await resp.json();
        assert.equal(data.model, 'alice-base');
        assert.equal(data.choices[0].message.content, 'Привет из mock Алисы!');

        const streamResp = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-agent-session': 'alice-e2e-2' },
            body: JSON.stringify({
                model: 'alice-base',
                stream: true,
                messages: [{ role: 'user', content: 'Привет потоком!' }],
            }),
        });
        assert.equal(streamResp.status, 200);
        const sse = await streamResp.text();
        assert.ok(sse.includes('data: [DONE]'), 'expected SSE [DONE]');
        const streamedText = sse.split(/\r?\n/)
            .filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
            .map(line => JSON.parse(line.slice(6)).choices?.[0]?.delta?.content || '')
            .join('');
        assert.equal(streamedText, 'Привет из mock Алисы!');
    } finally {
        globalThis.WebSocket = origWS;
        serverInternals.aliceAccounts.length = 0;
        serverInternals.aliceAccounts.push(...origAccounts);
        serverInternals.sessions.delete('alice-e2e-1');
        serverInternals.sessions.delete('alice-e2e-2');
        await new Promise(r => serverInternals.server.close(r));
    }
});
