'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { fetchText } = require('../src/net');

function listen(handler) {
    return new Promise(resolve => {
        const server = http.createServer(handler);
        server.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function close(server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
}

test('fetchText 正常返回状态与内容', async () => {
    const server = await listen((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
    });
    const url = `http://127.0.0.1:${server.address().port}/`;

    const result = await fetchText(url);
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.text, '{"ok":true}');

    await close(server);
});

test('fetchText 超时会抛出网络请求失败', async () => {
    const server = await listen(() => { /* 故意不响应 */ });
    const url = `http://127.0.0.1:${server.address().port}/`;

    await assert.rejects(
        fetchText(url, {}, { timeoutMs: 200, retries: 0 }),
        /网络请求失败/
    );

    await close(server);
});

test('fetchText 网络错误后按次数重试', async () => {
    let hits = 0;
    const server = await listen((req, res) => {
        hits++;
        if (hits === 1) {
            req.socket.destroy();
            return;
        }
        res.end('ok');
    });
    const url = `http://127.0.0.1:${server.address().port}/`;

    const result = await fetchText(url, {}, { timeoutMs: 1000, retries: 1 });
    assert.strictEqual(result.text, 'ok');
    assert.strictEqual(hits, 2);

    await close(server);
});
