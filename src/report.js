'use strict';

const { VENDOR_TRAE, VENDOR_WORKBUDDY, VENDOR_LABEL } = require('./vendors');

function formatNumber(value, digits) {
    return Number(value || 0).toLocaleString('en-US', {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits
    });
}

// 按显示宽度居中（中文/emoji 占 2 列）
function visualWidth(text) {
    let width = 0;
    for (const ch of text) {
        const code = ch.codePointAt(0);
        const wide = code >= 0x1F300
            || /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch);
        width += wide ? 2 : 1;
    }
    return width;
}

function centerText(text, width) {
    const pad = Math.max(0, Math.floor((width - visualWidth(text)) / 2));
    return ' '.repeat(pad) + text;
}

function vendorReportLines(vendor, v) {
    const pool = vendor === VENDOR_TRAE ? v.amount : v.creditTotal;
    const used = vendor === VENDOR_TRAE ? v.consumed : v.creditUsed;
    const remain = vendor === VENDOR_TRAE ? v.remain : v.creditRemain;
    const todayChecked = v.alreadyChecked + v.newChecked;

    return [
        `  [${VENDOR_LABEL[vendor]}]`,
        `  账号分布 : 共 ${v.total} 个 | 本次新签 ${v.newChecked} | 今日已签 ${todayChecked} | 异常 ${v.failed}`,
        `  积分概览 : 总池 ${formatNumber(pool, 2)} | 消耗 ${formatNumber(used, 2)} | 剩余 ${formatNumber(remain, 2)}`
    ];
}

// 生成完整的「今日签到报表」文本
function buildReport(stats, failedTotal) {
    const activeVendors = [VENDOR_TRAE, VENDOR_WORKBUDDY].filter(vendor => stats[vendor].total > 0);
    const totals = {
        total: stats.trae.total + stats.workbuddy.total,
        newChecked: stats.trae.newChecked + stats.workbuddy.newChecked,
        already: (stats.trae.alreadyChecked + stats.trae.newChecked)
            + (stats.workbuddy.alreadyChecked + stats.workbuddy.newChecked),
        failed: failedTotal,
        pool: stats.trae.amount + stats.workbuddy.creditTotal,
        used: stats.trae.consumed + stats.workbuddy.creditUsed,
        remain: stats.trae.remain + stats.workbuddy.creditRemain
    };

    const width = 50;
    const rule = '='.repeat(width);
    const divider = '  ' + '-'.repeat(width - 2);

    const lines = ['', rule, centerText('📅 今日签到报表', width), rule];
    activeVendors.forEach((vendor, i) => {
        if (i > 0) lines.push(divider);
        lines.push(...vendorReportLines(vendor, stats[vendor]));
    });
    lines.push(divider);
    lines.push(`  [合计] 账号 ${totals.total} | 本次新签 ${totals.newChecked} | 今日已签 ${totals.already} | 异常 ${totals.failed}`);
    lines.push(`         总池 ${formatNumber(totals.pool, 2)} | 消耗 ${formatNumber(totals.used, 2)} | 剩余 ${formatNumber(totals.remain, 2)}`);
    lines.push(rule);
    lines.push('');

    return lines.join('\n');
}

module.exports = { formatNumber, visualWidth, centerText, vendorReportLines, buildReport };
