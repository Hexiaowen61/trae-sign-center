'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { formatNumber, visualWidth, centerText, buildReport } = require('../src/report');

function statsOf(overrides) {
    return Object.assign({
        total: 0,
        alreadyChecked: 0,
        newChecked: 0,
        failed: 0,
        amount: 0,
        consumed: 0,
        remain: 0,
        creditRemain: 0,
        creditTotal: 0,
        creditUsed: 0
    }, overrides);
}

test('formatNumber 千分位与小数位', () => {
    assert.strictEqual(formatNumber(1234.5, 2), '1,234.50');
    assert.strictEqual(formatNumber(0, 2), '0.00');
    assert.strictEqual(formatNumber(10305, 0), '10,305');
});

test('visualWidth 中文与 emoji 按 2 列计算', () => {
    assert.strictEqual(visualWidth('abc'), 3);
    assert.strictEqual(visualWidth('账号'), 4);
    assert.strictEqual(visualWidth('📅 今日签到报表'), 15);
});

test('centerText 不改变文本内容且居中', () => {
    const line = centerText('📅 今日签到报表', 50);
    assert.ok(line.endsWith('📅 今日签到报表'));
    const pad = line.length - line.trimStart().length;
    assert.ok(pad >= 16 && pad <= 18, `左侧留白 ${pad}`);
});

test('buildReport 汇总两个平台并计算合计', () => {
    const stats = {
        trae: statsOf({ total: 3, alreadyChecked: 3, amount: 8105, consumed: 4929.5, remain: 3175.5 }),
        workbuddy: statsOf({ total: 1, alreadyChecked: 1, creditTotal: 2200, creditUsed: 0, creditRemain: 2200 })
    };
    const report = buildReport(stats, 0);

    assert.match(report, /\[Trae CN\]/);
    assert.match(report, /\[WorkBuddy\]/);
    assert.match(report, /\[合计\] 账号 4 \| 本次新签 0 \| 今日已签 4 \| 异常 0/);
    assert.match(report, /总池 10,305\.00 \| 消耗 4,929\.50 \| 剩余 5,375\.50/);
});

test('本次新签计入今日已签', () => {
    const stats = {
        trae: statsOf({ total: 1, newChecked: 1, amount: 100, remain: 100 }),
        workbuddy: statsOf({ total: 1, newChecked: 1, creditTotal: 100, creditRemain: 100 })
    };
    const report = buildReport(stats, 0);

    assert.strictEqual((report.match(/今日已签 1 \| 异常 0/g) || []).length, 2);
    assert.match(report, /\[合计\] 账号 2 \| 本次新签 2 \| 今日已签 2 \| 异常 0/);
});

test('buildReport 只统计存在的平台且带异常数', () => {
    const stats = {
        trae: statsOf({ total: 2, alreadyChecked: 1, failed: 1, amount: 1000, consumed: 200, remain: 800 }),
        workbuddy: statsOf()
    };
    const report = buildReport(stats, 1);

    assert.match(report, /\[Trae CN\]/);
    assert.doesNotMatch(report, /\[WorkBuddy\]/);
    assert.match(report, /异常 1/);
});
