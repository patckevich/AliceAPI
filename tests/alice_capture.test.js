'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    isInterestingUrl,
    sanitizeUrl,
    sanitizeHeaders,
    sanitizePayload,
    summarizeBody,
} = require('../scripts/alice_chrome_auth');

test('isInterestingUrl filters Alice/Yandex endpoints and skips static assets', () => {
    assert.equal(isInterestingUrl('https://alice.yandex.ru/api/v1/chat'), true);
    assert.equal(isInterestingUrl('wss://uniproxy.alice.yandex.net/uni.ws'), true);
    assert.equal(isInterestingUrl('https://yastatic.net/bundle.js'), false);
    assert.equal(isInterestingUrl('https://mc.yandex.ru/watch/12345'), false);
    assert.equal(isInterestingUrl('https://alice.yandex.ru/logo.png'), false);
    assert.equal(isInterestingUrl('https://evil-yandex.example/api'), false);
});

test('sanitizeUrl redacts sensitive query parameters and keeps path/keys', () => {
    const info = sanitizeUrl('https://alice.yandex.ru/api/chat?session_id=secret123&mode=pro&csrf=abc');
    assert.equal(info.pathname, '/api/chat');
    assert.deepEqual(info.queryKeys, ['session_id', 'mode', 'csrf']);
    assert.equal(info.url.includes('secret123'), false);
    assert.equal(info.url.includes('abc'), false);
    assert.equal(info.url.includes('mode=pro'), true);
});

test('sanitizeHeaders redacts cookies, auth, CSRF, and unknown x-* headers', () => {
    const out = sanitizeHeaders({
        Cookie: 'Session_id=super-secret; yandexuid=12345',
        Authorization: 'Bearer live-token',
        'X-Csrf-Token': 'csrf-secret',
        'X-Custom-Token': 'custom-secret',
        'Content-Type': 'application/json',
        Origin: 'https://alice.yandex.ru',
    });
    assert.equal(out.cookie, '<REDACTED>');
    assert.equal(out.authorization, '<REDACTED>');
    assert.equal(out['x-csrf-token'], '<REDACTED>');
    assert.equal(out['x-custom-token'], '<REDACTED>');
    assert.equal(out['content-type'], 'application/json');
    assert.equal(out.origin, 'https://alice.yandex.ru');
});

test('sanitizePayload redacts tokens, emails, cookies, and keeps structure', () => {
    const out = sanitizePayload({
        message: 'Привет',
        csrf_token: 'abc-secret',
        user: { email: 'test@example.com', role: 'user' },
        cookies: 'Session_id=xyz',
        nested: { mode: 'search' },
    });
    assert.equal(out.message, 'Привет');
    assert.match(out.csrf_token, /^<REDACTED/);
    assert.match(out.user.email, /^<REDACTED/);
    assert.equal(out.user.role, 'user');
    assert.match(out.cookies, /^<REDACTED/);
    assert.equal(out.nested.mode, 'search');
});

test('summarizeBody handles JSON, SSE, and plain text safely', () => {
    const json = summarizeBody('{"text":"hi","token":"secret"}');
    assert.equal(json.format, 'json');
    assert.equal(json.data.text, 'hi');
    assert.match(json.data.token, /^<REDACTED/);

    const sse = summarizeBody('data: {"delta":"ok","session":"abc"}\n\ndata: [DONE]\n');
    assert.equal(sse.format, 'sse');
    assert.equal(sse.preview.some(l => l.includes('abc')), false);
});
