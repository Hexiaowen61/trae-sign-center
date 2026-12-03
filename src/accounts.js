'use strict';

const fs = require('fs');
const path = require('path');
const { VENDOR_WORKBUDDY } = require('./vendors');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'TraeAccounts');
const BACKUP_DIR = path.join(DATA_DIR, '.backup');

function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return null;
    }
}

function accountFiles() {
    if (!fs.existsSync(DATA_DIR)) return [];
    return fs.readdirSync(DATA_DIR)
        .filter(name => name.toLowerCase().endsWith('.json') && !name.toLowerCase().endsWith('.device.json'))
        .sort()
        .map(name => path.join(DATA_DIR, name));
}

// 账号归属：旧账号文件没有标记，一律视为 Trae
function vendorOf(file) {
    const data = readJson(file) || {};
    return data.signCenterVendor === VENDOR_WORKBUDDY ? VENDOR_WORKBUDDY : 'trae';
}

function countAccounts() {
    const count = { trae: 0, workbuddy: 0 };
    for (const file of accountFiles()) count[vendorOf(file)]++;
    return count;
}

function accountCountLabel() {
    const count = countAccounts();
    const total = count.trae + count.workbuddy;
    if (total === 0) return '0';
    return `${total}（Trae CN ${count.trae} / WorkBuddy ${count.workbuddy}）`;
}

function nextAccountName() {
    let max = 0;
    for (const file of accountFiles()) {
        const m = path.basename(file).match(/^号(\d+)\.json$/);
        if (m) max = Math.max(max, Number(m[1]));
    }
    return `号${max + 1}`;
}

function isValidAccountName(name) {
    return Boolean(name) && !/[\\/:*?"<>|]/.test(name);
}

// 账号名对应的一组文件（Trae 额外有设备文件）
function accountFilesForName(name) {
    return [
        path.join(DATA_DIR, `${name}.json`),
        path.join(DATA_DIR, `${name}.device.json`)
    ];
}

// 覆盖/删除前的兜底备份，避免误操作后无法恢复
function backupFile(file) {
    if (!fs.existsSync(file)) return null;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const base = `${path.basename(file)}.${stamp}`;

    let target = path.join(BACKUP_DIR, `${base}.bak`);
    let index = 1;
    while (fs.existsSync(target)) {
        target = path.join(BACKUP_DIR, `${base}-${index++}.bak`);
    }

    fs.copyFileSync(file, target);
    return target;
}

function backupAccountFiles(name) {
    return accountFilesForName(name).map(backupFile).filter(Boolean);
}

function deleteAccount(name) {
    const files = accountFilesForName(name).filter(file => fs.existsSync(file));
    if (files.length === 0) throw new Error(`账号 ${name} 不存在`);

    const backups = files.map(backupFile).filter(Boolean);
    for (const file of files) {
        fs.rmSync(file, { force: true });
    }
    return backups;
}

function renameAccount(oldName, newName) {
    if (!isValidAccountName(newName)) {
        throw new Error('名称包含非法字符 \\ / : * ? " < > |');
    }

    const from = accountFilesForName(oldName).filter(file => fs.existsSync(file));
    if (from.length === 0) throw new Error(`账号 ${oldName} 不存在`);
    if (oldName === newName) return [];

    const to = accountFilesForName(newName);
    if (to.some(file => fs.existsSync(file))) {
        throw new Error(`账号 ${newName} 已存在`);
    }

    const moved = [];
    for (const file of from) {
        const suffix = file.endsWith('.device.json') ? '.device.json' : '.json';
        const target = path.join(DATA_DIR, `${newName}${suffix}`);
        fs.renameSync(file, target);
        moved.push(target);
    }
    return moved;
}

// 供「管理账号」列表使用；不尝试解密，读取失败也不影响管理操作
function listAccounts() {
    return accountFiles().map(file => {
        const name = path.basename(file, '.json');
        const vendor = vendorOf(file);
        const data = readJson(file) || {};
        const meta = vendor === VENDOR_WORKBUDDY ? data.workBuddy || {} : data.traeSignCenter || {};
        const stat = fs.statSync(file);

        return {
            name,
            vendor,
            file,
            uid: vendor === VENDOR_WORKBUDDY ? String((meta.account && meta.account.uid) || '') : '',
            updatedAt: String(meta.updatedAt || ''),
            size: stat.size,
            mtime: stat.mtime
        };
    });
}

module.exports = {
    ROOT,
    DATA_DIR,
    BACKUP_DIR,
    readJson,
    accountFiles,
    vendorOf,
    countAccounts,
    accountCountLabel,
    nextAccountName,
    isValidAccountName,
    accountFilesForName,
    backupFile,
    backupAccountFiles,
    deleteAccount,
    renameAccount,
    listAccounts
};
