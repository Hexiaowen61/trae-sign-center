'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { isValidAccountName, accountFiles, nextAccountName, vendorOf } = require('../src/accounts');

test('账号名校验', () => {
    assert.strictEqual(isValidAccountName('号1'), true);
    assert.strictEqual(isValidAccountName('my-account_01'), true);
    assert.strictEqual(isValidAccountName(''), false);
    assert.strictEqual(isValidAccountName('a/b'), false);
    assert.strictEqual(isValidAccountName('a\\b'), false);
    assert.strictEqual(isValidAccountName('a:b'), false);
});

test('账号文件枚举不包含设备文件', () => {
    for (const file of accountFiles()) {
        assert.ok(!file.toLowerCase().endsWith('.device.json'), file);
    }
});

test('账号列表与下一个默认名一致', () => {
    const files = accountFiles();
    const next = nextAccountName();

    if (files.length === 0) {
        assert.strictEqual(next, '号1');
        return;
    }

    assert.match(next, /^号\d+$/);
    for (const file of files) {
        assert.ok(['trae', 'workbuddy'].includes(vendorOf(file)), file);
    }
});
