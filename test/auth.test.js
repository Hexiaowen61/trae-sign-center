'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { encryptAuth, decryptAuth } = require('../src/auth-engine');

test('登录态加解密往返一致', () => {
    const auth = {
        accessToken: 'token-abc',
        refreshToken: 'refresh-xyz',
        userId: '123456',
        nested: { region: 'cn', count: 2 }
    };

    const blob = encryptAuth(auth);
    assert.strictEqual(typeof blob, 'string');
    assert.ok(blob.length > 0);

    const decoded = decryptAuth(blob);
    assert.deepStrictEqual(decoded, auth);
});

test('每次加密使用随机密钥，密文不同', () => {
    const auth = { accessToken: 'same-token' };
    const first = encryptAuth(auth);
    const second = encryptAuth(auth);

    assert.notStrictEqual(first, second);
    assert.deepStrictEqual(decryptAuth(first), auth);
    assert.deepStrictEqual(decryptAuth(second), auth);
});

test('密文被篡改时解密失败', () => {
    const blob = encryptAuth({ accessToken: 'abc' });
    const bytes = Buffer.from(blob, 'base64');
    bytes[bytes.length - 1] ^= 0xff;

    assert.throws(() => decryptAuth(bytes.toString('base64')));
});
