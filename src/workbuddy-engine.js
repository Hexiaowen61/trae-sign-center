/*
 * WorkBuddy 登录/续期引擎（供 trae.js 调用）
 *
 * 设计与 auth-engine.js（Trae）保持一致：浏览器授权 + 脚本本地轮询取票。
 *
 * 复刻桌面端 external-link 授权流程（product.json: authentication.attributes）:
 *   1. POST /v2/plugin/auth/state?platform=workbuddy  -> { state, authUrl }
 *   2. 用系统浏览器打开 authUrl，完成扫码/短信登录
 *   3. GET  /v2/plugin/auth/token?state=<state>       -> 轮询取 accessToken / refreshToken
 *   4. GET  /v2/plugin/login/account?state=<state>    -> 取当前账号信息
 *
 * 账号文件（TraeAccounts/号N.json）结构:
 *   {
 *     "signCenterVendor": "workbuddy",
 *     "workBuddy": {
 *       "auth": "<加密登录态>",
 *       "endpoint": "https://www.workbuddy.cn",
 *       "account": { uid, nickname, ... },
 *       "updatedAt": "..."
 *     }
 *   }
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const engine = require('./auth-engine');
const net = require('./net');

const CONFIG = {
    host: 'https://www.workbuddy.cn',
    fallbackHost: 'https://copilot.tencent.com',
    domain: 'www.workbuddy.cn',
    prefix: '/v2/plugin',      // 认证接口前缀
    apiPrefix: '/v2',          // 业务接口前缀
    platform: 'workbuddy',
    pollInterval: 1500,
    loginTimeout: 5 * 60 * 1000
};

const PENDING_CODE = 11217;   // 登录进行中
const ACCOUNT_PENDING_CODE = 12151;

function fail(stage, code, message, detail) {
    const err = new Error(message);
    err.stage = stage;
    err.code = code;
    err.detail = detail;
    return err;
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function readAccountFile(file) {
    if (!fs.existsSync(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return null;
    }
}

function writeJson(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

// ---------------- HTTP ----------------
async function request(url, options) {
    let result;
    try {
        result = await net.fetchText(url, options);
    } catch (e) {
        throw fail('http', 'NETWORK', e.message);
    }

    try {
        return { status: result.status, json: JSON.parse(result.text) };
    } catch (e) {
        throw fail('http', String(result.status), '服务端返回了非 JSON 内容', result.text.slice(0, 200));
    }
}

function anonymousHeaders(extra) {
    return Object.assign({
        'Content-Type': 'application/json',
        'X-Domain': CONFIG.domain,
        'X-No-Authorization': 'true',
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true',
        'X-No-Department-Info': 'true'
    }, extra || {});
}

function bearerHeaders(auth, uid, extra) {
    const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
        'X-Domain': String(auth.domain || CONFIG.domain)
    };
    if (uid) headers['X-User-Id'] = String(uid);
    return Object.assign(headers, extra || {});
}

// 归一化时间字段：兼容毫秒、秒、ISO 字符串
function normalizeTime(value) {
    if (value === undefined || value === null || value === '') return 0;
    if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
    const parsed = new Date(value).getTime();
    return isNaN(parsed) ? 0 : parsed;
}

function normalizeAuth(data) {
    const now = Date.now();
    const auth = Object.assign({}, data);
    auth.expiresAt = normalizeTime(data.expiresAt) || (data.expiresIn ? now + Number(data.expiresIn) * 1000 : 0);
    auth.refreshExpiresAt = normalizeTime(data.refreshExpiresAt) ||
        (data.refreshExpiresIn ? now + Number(data.refreshExpiresIn) * 1000 : 0);
    auth.lastRefreshTime = now;
    return auth;
}

// ---------------- 登录流程 ----------------
function openBrowser(url) {
    // explorer.exe 会把 URL 当成路径，改用 start / url.dll 两种方式打开默认浏览器
    execFile('cmd.exe', ['/c', 'start', '', url], (err) => {
        if (!err) return;
        execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], () => { });
    });
}

async function createAuthState() {
    const url = `${CONFIG.host}${CONFIG.prefix}/auth/state?platform=${CONFIG.platform}`;
    const { json } = await request(url, {
        method: 'POST',
        headers: anonymousHeaders(),
        body: '{}'
    });

    const data = json.data || {};
    if (Number(json.code) !== 0 || !data.state || !data.authUrl) {
        throw fail('login', String(json.code), json.msg || '获取登录地址失败');
    }
    return data;
}

async function pollToken(state) {
    const url = `${CONFIG.host}${CONFIG.prefix}/auth/token?state=${encodeURIComponent(state)}`;
    const deadline = Date.now() + CONFIG.loginTimeout;

    while (Date.now() < deadline) {
        await wait(CONFIG.pollInterval);
        let json;
        try {
            json = (await request(url, { headers: anonymousHeaders() })).json;
        } catch (e) {
            if (e.stage === 'http' && e.code === 'NETWORK') continue;
            throw e;
        }

        if (Number(json.code) === 0 && json.data && json.data.accessToken) {
            return normalizeAuth(json.data);
        }
        if (Number(json.code) === PENDING_CODE) continue;
        throw fail('login', String(json.code), json.msg || '登录失败');
    }

    throw fail('login', 'TIMEOUT', '等待浏览器登录超时（5 分钟）');
}

async function fetchAccount(state, auth) {
    const url = `${CONFIG.host}${CONFIG.prefix}/login/account?state=${encodeURIComponent(state)}`;
    const deadline = Date.now() + CONFIG.loginTimeout;

    while (Date.now() < deadline) {
        let json;
        try {
            json = (await request(url, {
                headers: bearerHeaders(auth, '', {
                    'X-No-User-Id': 'true',
                    'X-No-Enterprise-Id': 'true',
                    'X-No-Department-Info': 'true'
                })
            })).json;
        } catch (e) {
            if (e.stage === 'http' && e.code === 'NETWORK') continue;
            throw e;
        }

        if (Number(json.code) === 0 && json.data) return json.data;
        if (Number(json.code) === ACCOUNT_PENDING_CODE) {
            await wait(CONFIG.pollInterval);
            continue;
        }
        throw fail('login', String(json.code), json.msg || '获取账号信息失败');
    }

    throw fail('login', 'TIMEOUT', '获取账号信息超时');
}

function saveAccount(file, auth, account) {
    writeJson(file, {
        signCenterVendor: 'workbuddy',
        workBuddy: {
            auth: engine.encryptAuth(auth),
            endpoint: CONFIG.host,
            account: account || {},
            updatedAt: new Date().toISOString()
        }
    });
}

async function doLogin(options) {
    const state = await createAuthState();

    console.error('即将打开浏览器授权页，请完成登录...');
    openBrowser(state.authUrl);

    const auth = await pollToken(state.state);

    // 账号信息只用于展示与 X-User-Id，失败不阻断登录
    let account = {};
    try {
        account = await fetchAccount(state.state, auth);
    } catch (e) {
        console.error('获取账号信息失败: ' + e.message);
    }

    saveAccount(options.file, auth, account);

    return {
        ok: true,
        action: 'login',
        file: options.file,
        name: options.name || path.basename(options.file, '.json'),
        uid: account.uid || '',
        username: account.nickname || account.displayName || account.uin || '',
        email: account.email || '',
        expiredAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : ''
    };
}

// ---------------- 续期流程 ----------------
function readAuth(storage) {
    const meta = storage && storage.workBuddy;
    if (!meta || !meta.auth) {
        throw fail('refresh', 'NO_AUTH', '账号文件中没有 WorkBuddy 登录态，请重新添加账号');
    }
    try {
        return engine.decryptAuth(meta.auth);
    } catch (e) {
        throw fail('refresh', 'BAD_AUTH', 'WorkBuddy 登录态损坏，请重新添加账号');
    }
}

async function doRefresh(options) {
    const storage = readAccountFile(options.file);
    if (!storage) throw fail('refresh', 'FILE', '账号文件不存在或不是合法 JSON: ' + options.file);

    const meta = storage.workBuddy || {};
    const auth = readAuth(storage);
    if (!auth.refreshToken) {
        throw fail('refresh', 'NO_REFRESH', '账号文件缺少 refreshToken，请重新添加账号');
    }

    const url = `${meta.endpoint || CONFIG.host}${CONFIG.prefix}/auth/token/refresh`;
    let json;
    try {
        json = (await request(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Domain': String(auth.domain || CONFIG.domain),
                'X-Refresh-Token': String(auth.refreshToken),
                'X-Auth-Refresh-Source': 'plugin'
            },
            body: '{}'
        })).json;
    } catch (e) {
        throw fail('refresh', e.code || 'NETWORK', '续期请求失败: ' + e.message);
    }

    const data = json.data || {};
    if (Number(json.code) !== 0 || !data.accessToken) {
        const code = String(json.code);
        const message = String(json.msg || '');
        if (code === '401' || code === '403' || /token|refresh|登录|过期/i.test(message)) {
            throw fail('refresh', code, '登录会话已失效，请重新添加账号');
        }
        throw fail('refresh', code, message || '续期失败');
    }

    const next = normalizeAuth(data);
    if (!next.refreshToken) next.refreshToken = auth.refreshToken;
    if (!next.domain) next.domain = auth.domain;

    storage.workBuddy = Object.assign({}, meta, {
        auth: engine.encryptAuth(next),
        updatedAt: new Date().toISOString()
    });
    writeJson(options.file, storage);

    return {
        ok: true,
        action: 'refresh',
        file: options.file,
        name: options.name || path.basename(options.file, '.json'),
        expiredAt: next.expiresAt ? new Date(next.expiresAt).toISOString() : ''
    };
}

// ---------------- 业务接口 ----------------
// 依次尝试账号记录的域名、主域名与备用域名
async function apiPost(storage, pathName) {
    const meta = (storage && storage.workBuddy) || {};
    const auth = readAuth(storage);
    const account = meta.account || {};
    const headers = bearerHeaders(auth, account.uid);

    const hosts = [meta.endpoint, CONFIG.host, CONFIG.fallbackHost]
        .filter((host, index, arr) => host && arr.indexOf(host) === index);

    let lastError = null;
    for (const host of hosts) {
        try {
            const resp = await request(`${host}${CONFIG.apiPrefix}/${pathName}`, {
                method: 'POST',
                headers,
                body: '{}'
            });
            return resp.json;
        } catch (e) {
            // 鉴权失败不必再换域名重试
            if (e.stage === 'http' && (e.code === '401' || e.code === '403')) {
                throw fail('api', e.code, '登录态已失效，请重新添加账号');
            }
            lastError = e;
        }
    }

    if (lastError) throw lastError;
    return null;
}

// 积分余额：桌面端资源接口不带 /v2 前缀，且需要浏览器类请求头，否则返回 10085
async function fetchResourceSummary(storage) {
    const meta = (storage && storage.workBuddy) || {};
    const auth = readAuth(storage);
    const account = meta.account || {};
    const headers = Object.assign(bearerHeaders(auth, account.uid), {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) WorkBuddy/5.11.3',
        'Origin': 'https://www.workbuddy.cn',
        'Referer': 'https://www.workbuddy.cn/',
        'Accept-Language': 'zh-CN'
    });

    const hosts = [meta.endpoint, CONFIG.host, CONFIG.fallbackHost]
        .filter((host, index, arr) => host && arr.indexOf(host) === index);

    for (const host of hosts) {
        try {
            const resp = await request(`${host}/billing/meter/get-user-resource-summary`, {
                method: 'POST',
                headers,
                body: '{}'
            });
            const json = resp && resp.json;
            if (!json || Number(json.code) !== 0 || !json.data) continue;

            const data = json.data;
            const packages = Array.isArray(data.Packages) ? data.Packages : [];
            const remain = packages.reduce((sum, p) => sum + Number(p.CycleRemainCapacity || 0), 0);
            const used = packages.reduce((sum, p) => sum + Number(p.CycleUsedCapacity || 0), 0);
            let total = Number(data.TotalCredits || 0);
            if (!total) {
                total = packages.reduce((sum, p) => sum + Number(p.CycleTotalCapacity || 0), 0);
            }
            return { total, remain, used, plan: String(data.SubscriptionPackageName || '') };
        } catch (e) {
            if (e.stage === 'http' && (e.code === '401' || e.code === '403')) return null;
        }
    }
    return null;
}

// ---------------- 客户端登录态解密 ----------------
// 复刻客户端 at-rest 加密（sym-v1）：
//   信封 {suite:1,keyId,nonce,authTag,ciphertext}，AES-256-GCM，AAD 见下
//   keyblob 的 static-v1 槽位用保护密钥包裹主密钥；字段用主密钥加密
const AAD_MAGIC = Buffer.from('WB-AAD\0', 'ascii');
const FRAMING = {
    file: { label: 'WBEF1', code: 1 },
    field: { label: 'WBEV1', code: 2 }
};

function lenPrefixed(value) {
    const body = Buffer.from(value, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    return Buffer.concat([len, body]);
}

function uint32(value) {
    const buf = Buffer.alloc(4);
    buf.writeUInt32BE(value);
    return buf;
}

function contextAad(keyId, suite, framing) {
    const f = FRAMING[framing];
    return Buffer.concat([
        AAD_MAGIC,
        Buffer.from([1]),
        lenPrefixed(f.label),
        lenPrefixed('sym-v1'),
        uint32(suite),
        lenPrefixed(keyId),
        Buffer.from([f.code]),
        Buffer.from([0]), // 无 sequence
        Buffer.from([0])  // final 未定义
    ]);
}

function deriveKeyId(key) {
    return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function openEnvelope(envelopeBuffer, key, expectedKeyId, framing) {
    let env;
    try {
        env = JSON.parse(envelopeBuffer.toString('utf8'));
    } catch (e) {
        throw fail('decrypt', 'ENVELOPE', '登录态信封格式无效');
    }
    if (env.suite !== 1) throw fail('decrypt', 'SUITE', `不支持的加密套件: ${env.suite}`);
    if (env.keyId !== expectedKeyId) throw fail('decrypt', 'KEY_MISMATCH', '登录态密钥不匹配');

    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(env.nonce, 'base64'),
        { authTagLength: 16 }
    );
    decipher.setAAD(contextAad(env.keyId, env.suite, framing));
    decipher.setAuthTag(Buffer.from(env.authTag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(env.ciphertext, 'base64')),
        decipher.final()
    ]);
}

function keyblobPath() {
    return path.join(os.homedir(), '.workbuddy', 'keyblob');
}

// 调用 PowerShell 只读扫描客户端进程内存，定位 at-rest 保护密钥
function locateProtectorKey() {
    return new Promise((resolve, reject) => {
        const script = path.join(__dirname, '..', 'scripts', 'wb-memkey.ps1');
        if (!fs.existsSync(script)) {
            reject(fail('key', 'NO_SCRIPT', '缺少内存扫描脚本 scripts\\wb-memkey.ps1'));
            return;
        }

        const keyFile = path.join(os.tmpdir(), `wb-prot-${crypto.randomBytes(8).toString('hex')}.key`);
        // 缓存放在项目根目录 .cache 下，按平台区分，已被 .gitignore 排除
        const cacheFile = path.join(__dirname, '..', '.cache', 'workbuddy-protector.bin');
        execFile('powershell.exe', [
            '-NoProfile',
            '-ExecutionPolicy', 'Bypass',
            '-File', script,
            '-OutFile', keyFile,
            '-CacheFile', cacheFile
        ], { windowsHide: true, timeout: 180000 }, (error, stdout, stderr) => {
            let hex = '';
            try {
                if (fs.existsSync(keyFile)) {
                    hex = fs.readFileSync(keyFile, 'utf8').trim();
                    fs.unlinkSync(keyFile);
                }
            } catch (e) { /* 忽略清理失败 */ }

            if (error) {
                const reason = String(stdout || stderr || '').trim();
                reject(fail('key', 'SCAN', reason || '定位客户端解密密钥失败'));
                return;
            }
            if (!/^[0-9a-f]{64}$/.test(hex)) {
                reject(fail('key', 'SCAN', '定位客户端解密密钥失败'));
                return;
            }
            resolve(Buffer.from(hex, 'hex'));
        });
    });
}

function unwrapMasterKey(protectorKey) {
    const blob = readJsonFile(keyblobPath());
    if (!blob || blob.version !== 1 || !Array.isArray(blob.slots)) {
        throw fail('decrypt', 'KEYBLOB', '未找到客户端密钥文件（~/.workbuddy/keyblob）');
    }

    const protectorKeyId = deriveKeyId(protectorKey);
    const slot = blob.slots.find(item => item.type === 'static-v1');
    if (!slot) throw fail('decrypt', 'KEYBLOB', '客户端密钥文件缺少 static-v1 槽位');
    if (slot.protectorKeyId && slot.protectorKeyId !== protectorKeyId) {
        throw fail('decrypt', 'KEYBLOB', '客户端密钥已更新，请重启 WorkBuddy 后重试');
    }

    const masterKey = openEnvelope(Buffer.from(slot.wrapped, 'base64'), protectorKey, protectorKeyId, 'file');
    if (masterKey.length !== 32 || deriveKeyId(masterKey) !== blob.keyId) {
        throw fail('decrypt', 'KEYBLOB', '客户端主密钥校验失败');
    }
    return { masterKey, masterKeyId: blob.keyId };
}

function readJsonFile(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return null;
    }
}

let masterKeyCache = null;

function getMasterKey(protectorKey) {
    if (!masterKeyCache) masterKeyCache = unwrapMasterKey(protectorKey);
    return masterKeyCache;
}

// 字段可能是明文，也可能是 $wbEncrypted 信封。
// 实际客户端中字段用保护密钥直接加密；若 keyId 指向 keyblob 主密钥则自动兼容。
function decodeField(value, protectorKey, protectorKeyId) {
    if (typeof value === 'string') return value;
    if (!value || value.$wbEncrypted !== 1 || typeof value.envelope !== 'string') return value;

    const envelope = Buffer.from(value.envelope, 'base64');
    let env;
    try {
        env = JSON.parse(envelope.toString('utf8'));
    } catch (e) {
        throw fail('decrypt', 'ENVELOPE', '登录态信封格式无效');
    }
    if (env.suite !== 1) throw fail('decrypt', 'SUITE', `不支持的加密套件: ${env.suite}`);

    if (env.keyId === protectorKeyId) {
        return openEnvelope(envelope, protectorKey, protectorKeyId, 'field').toString('utf8');
    }

    const { masterKey, masterKeyId } = getMasterKey(protectorKey);
    if (env.keyId === masterKeyId) {
        return openEnvelope(envelope, masterKey, masterKeyId, 'field').toString('utf8');
    }
    throw fail('decrypt', 'KEY_MISMATCH', '登录态密钥不匹配');
}

function clientAuthDir() {
    return path.join(process.env.LOCALAPPDATA || '', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

// 解密客户端 .info，返回 [{ file, auth, account }]
// source 可为 auth 目录或单个 .info 文件；缺省使用标准客户端目录
async function extractClientSessions(source) {
    const target = source || clientAuthDir();
    if (!target || !fs.existsSync(target)) {
        throw fail('extract', 'NO_DIR', '未找到 WorkBuddy 客户端登录态目录');
    }

    const stat = fs.statSync(target);
    let files;
    if (stat.isFile()) {
        if (!/\.info$/i.test(target)) {
            throw fail('extract', 'NOT_INFO', '请选择 .info 登录态文件或其所在目录');
        }
        files = [target];
    } else {
        files = fs.readdirSync(target)
            .filter(name => name.toLowerCase().endsWith('.info'))
            .sort()
            .map(name => path.join(target, name));
    }
    if (files.length === 0) throw fail('extract', 'NO_FILE', '客户端登录态目录中没有账号文件');

    const protectorKey = await locateProtectorKey();
    const protectorKeyId = deriveKeyId(protectorKey);
    masterKeyCache = null;

    const list = [];
    const seen = new Set();
    for (const file of files.sort()) {
        const session = readJsonFile(file);
        if (!session) continue;
        const auth = session.auth || {};
        const account = session.account || {};
        if (!auth.accessToken) continue;

        const accessToken = decodeField(auth.accessToken, protectorKey, protectorKeyId);
        if (typeof accessToken !== 'string' || !accessToken) continue;

        const uid = String(account.uid || '');
        if (uid && seen.has(uid)) continue;
        if (uid) seen.add(uid);

        const decryptedAuth = Object.assign({}, auth, {
            accessToken,
            refreshToken: decodeField(auth.refreshToken, protectorKey, protectorKeyId)
        });
        const decryptedAccount = Object.assign({}, account, {
            nickname: decodeField(account.nickname, protectorKey, protectorKeyId),
            email: decodeField(account.email, protectorKey, protectorKeyId)
        });

        list.push({ file, auth: decryptedAuth, account: decryptedAccount });
    }

    if (list.length === 0) throw fail('extract', 'NO_SESSION', '没有可解密的客户端登录态');
    return list;
}

// 保存为可签到账号：与客户端共用登录态，标记 source=client（不自动续期）
function saveClientSession(file, auth, account, sourceFile) {
    const now = new Date().toISOString();
    writeJson(file, {
        signCenterVendor: 'workbuddy',
        workBuddy: {
            auth: engine.encryptAuth({
                accessToken: auth.accessToken,
                refreshToken: auth.refreshToken,
                expiresAt: auth.expiresAt,
                refreshExpiresAt: auth.refreshExpiresAt,
                domain: auth.domain,
                tokenType: auth.tokenType,
                lastRefreshTime: auth.lastRefreshTime
            }),
            endpoint: CONFIG.host,
            account: account || {},
            source: 'client',
            extractedFrom: sourceFile || '',
            extractedAt: now,
            updatedAt: now
        }
    });
}

module.exports = {
    CONFIG,
    doLogin,
    doRefresh,
    readAuth,
    apiPost,
    readAccountFile,
    fetchResourceSummary,
    extractClientSessions,
    saveClientSession
};
