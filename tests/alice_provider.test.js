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

    const structuredDelta = alice.parseUniProxyMessage({
        streaming: { source: 'InitialRequest', routing: { dialog_id: 'd-struct-1' } },
        directive: {
            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
            payload: {
                json_response: {
                    response_partial_num: 7,
                    base_response: {
                        cards: [{
                            card_id: 'futuris_status_artifact',
                            neuro_structured_blocks_card: {
                                plain_text: 'Привет! Столица Италии — **Рим**',
                            },
                        }],
                    },
                },
            },
        },
    });
    assert.equal(structuredDelta.kind, 'delta');
    assert.equal(structuredDelta.done, false);
    assert.equal(structuredDelta.text, 'Привет! Столица Италии — **Рим**');
    assert.equal(structuredDelta.dialogId, 'd-struct-1');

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
    let lastWs = null;
    class CapturingMockWS extends MockWebSocket {
        constructor(url, options) { super(url, options); lastWs = this; }
    }
    const result = await alice.runAliceCompletion(account, {
        text: 'Привет',
        mode: 'Pro',
        preset: '',
        WebSocketImpl: CapturingMockWS,
        onDelta: (content, reasoning) => deltas.push({ content, reasoning }),
    });
    const textInput = lastWs.sent.find(e => e?.event?.header?.name === 'TextInput');
    assert.ok(textInput?.event?.payload?.header?.dialog_id, 'expected auto-generated dialog_id');
    assert.equal(textInput?.event?.payload?.header?.dialog_type, 'DEDICATED_CHAT');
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

test('resolveAliceTimeouts scales thinking and max limits for deep thinking modes', () => {
    const base = alice.resolveAliceTimeouts('Base', '');
    const deep = alice.resolveAliceTimeouts('DeepResearch', 'thinking');
    assert.equal(base.deep, false);
    assert.equal(deep.deep, true);
    assert.ok(deep.thinkingTimeoutMs > base.thinkingTimeoutMs);
    assert.ok(deep.maxTimeoutMs > base.maxTimeoutMs);
    assert.ok(base.thinkingTimeoutMs >= 180000);
    assert.ok(deep.thinkingTimeoutMs >= 360000);
    assert.ok(base.connectTimeoutMs < base.ackTimeoutMs);
    assert.ok(base.ackTimeoutMs < base.thinkingTimeoutMs);
});

test('runAliceCompletion phase watchdog: waits longer when thinking, guards empty spam, fails empty final, recovers partial stream', async () => {
    const account = {
        id: 'alice_wd',
        config: { baseUrl: 'https://alice.yandex.ru', wsUrl: 'wss://alice.yandex.ru/uni.ws', cookie: 'S=m', headers: {}, uuid: 'u' },
        cooldownUntil: 0,
        failures: 0,
        lastUsedAt: 0,
    };

    class BaseFakeWS extends EventEmitter {
        constructor() { super(); this.readyState = 1; queueMicrotask(() => this.emit('open')); }
        addEventListener(t, fn) { this.on(t, fn); }
        removeEventListener(t, fn) { this.off(t, fn); }
        close() { this.readyState = 3; this.emit('close', { code: 1000 }); }
        send() {}
    }

    // 1. Fails fast in `connecting` if handshake never completes.
    await assert.rejects(
        () => alice.runAliceCompletion(account, {
            text: 'hi',
            WebSocketImpl: BaseFakeWS,
            connectTimeoutMs: 60,
            ackTimeoutMs: 200,
            thinkingTimeoutMs: 500,
            watchdogTickMs: 20,
        }),
        err => err.status === 504 && err.phase === 'connecting',
    );

    // 2. Advances to `thinking` on InputStartAck and survives well past ackTimeoutMs.
    class ThinkingWS extends BaseFakeWS {
        send(raw) {
            const name = JSON.parse(raw).event.header.name;
            if (name === 'SynchronizeState') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'SynchronizeStateResponse' }, payload: {} } }),
                }));
            } else if (name === 'TextInput') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'InputStartAck' }, payload: {} } }),
                }));
                setTimeout(() => this.emit('message', {
                    data: JSON.stringify({
                        directive: {
                            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
                            payload: { json_response: { is_last: true, base_response: { text: 'Долго думала, но ответила!' } } },
                        },
                    }),
                }), 150);
            }
        }
    }
    const thoughtResult = await alice.runAliceCompletion(account, {
        text: 'think',
        WebSocketImpl: ThinkingWS,
        connectTimeoutMs: 100,
        ackTimeoutMs: 60,
        thinkingTimeoutMs: 400,
        streamIdleTimeoutMs: 100,
        maxTimeoutMs: 1000,
        watchdogTickMs: 20,
    });
    assert.equal(thoughtResult.text, 'Долго думала, но ответила!');

    // 3. Endless empty DialogControl frames cannot bypass thinkingTimeoutMs.
    class SpamWS extends BaseFakeWS {
        send(raw) {
            const name = JSON.parse(raw).event.header.name;
            if (name === 'SynchronizeState') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'SynchronizeStateResponse' }, payload: {} } }),
                }));
            } else if (name === 'TextInput') {
                this._spam = setInterval(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'DialogControl' }, payload: {} } }),
                }), 25);
            }
        }
        close() { clearInterval(this._spam); super.close(); }
    }
    await assert.rejects(
        () => alice.runAliceCompletion(account, {
            text: 'spam',
            WebSocketImpl: SpamWS,
            connectTimeoutMs: 100,
            ackTimeoutMs: 100,
            thinkingTimeoutMs: 120,
            maxTimeoutMs: 2000,
            watchdogTickMs: 20,
        }),
        err => err.status === 504 && err.phase === 'thinking',
    );

    // 4. Empty final DeferredAliceResponse fails fast with 502 instead of hanging.
    class EmptyFinalWS extends BaseFakeWS {
        send(raw) {
            const name = JSON.parse(raw).event.header.name;
            if (name === 'SynchronizeState') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'SynchronizeStateResponse' }, payload: {} } }),
                }));
            } else if (name === 'TextInput') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({
                        directive: {
                            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
                            payload: { json_response: { is_last: true, base_response: { cards: [] } } },
                        },
                    }),
                }));
            }
        }
    }
    await assert.rejects(
        () => alice.runAliceCompletion(account, {
            text: 'empty',
            WebSocketImpl: EmptyFinalWS,
            watchdogTickMs: 20,
        }),
        err => err.status === 502 && /empty response/i.test(err.message),
    );

    // 5. Partial streamed text is recovered cleanly when stream stalls.
    class StallMidStreamWS extends BaseFakeWS {
        send(raw) {
            const name = JSON.parse(raw).event.header.name;
            if (name === 'SynchronizeState') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({ directive: { header: { namespace: 'System', name: 'SynchronizeStateResponse' }, payload: {} } }),
                }));
            } else if (name === 'TextInput') {
                queueMicrotask(() => this.emit('message', {
                    data: JSON.stringify({
                        directive: {
                            header: { namespace: 'Vins', name: 'DeferredAliceResponse' },
                            payload: { json_response: { is_last: false, base_response: { text: 'Часть ответа' } } },
                        },
                    }),
                }));
            }
        }
    }
    const partial = await alice.runAliceCompletion(account, {
        text: 'stall',
        WebSocketImpl: StallMidStreamWS,
        streamIdleTimeoutMs: 90,
        thinkingTimeoutMs: 500,
        maxTimeoutMs: 1000,
        watchdogTickMs: 20,
    });
    assert.equal(partial.text, 'Часть ответа');
});
