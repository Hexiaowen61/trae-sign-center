'use strict';

/*
 * 统一网络请求层：超时 + 指数退避重试
 *
 * 背景：Node 的 fetch 默认没有超时，弱网或服务端挂起时进程会一直阻塞，
 * 开机计划任务会卡在后台且无日志。所有 HTTP 调用统一走这里。
 */

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RETRIES = 1;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        return AbortSignal.timeout(ms);
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms).unref();
    return controller.signal;
}

function describeError(error) {
    if (!error) return '未知错误';
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return '请求超时';
    return error.message || String(error);
}

// 返回 { status, text }；网络错误/超时会按 retries 重试，最终抛出带说明的 Error
async function fetchText(url, options = {}, settings = {}) {
    const timeoutMs = Number(settings.timeoutMs || DEFAULT_TIMEOUT_MS);
    const retries = settings.retries === undefined ? DEFAULT_RETRIES : Number(settings.retries);

    let lastError = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const attemptOptions = Object.assign({}, options);
        if (!attemptOptions.signal) attemptOptions.signal = timeoutSignal(timeoutMs);

        try {
            const res = await fetch(url, attemptOptions);
            const text = await res.text();
            return { status: res.status, text };
        } catch (e) {
            lastError = e;
            if (attempt < retries) await sleep(300 * (attempt + 1));
        }
    }

    const error = new Error('网络请求失败: ' + describeError(lastError));
    error.cause = lastError;
    throw error;
}

module.exports = { fetchText, sleep, describeError, DEFAULT_TIMEOUT_MS };
