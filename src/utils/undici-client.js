/**
 * src/utils/undici-client.js
 * 基于 Undici 封装的高性能同构 HTTP 客户端
 */

import { fetch, Agent as UndiciAgent } from 'undici';
import { Readable } from 'stream';
import logger from './logger.js';
import requestContext from './context.js';
import { NETWORK } from './constants.js';
import { computeDynamicTimeout, DYNAMIC_STREAM_IDLE_TIMEOUT_MS } from './dynamic-timeout.js';

/**
 * 统一 HTTP 错误类，完全兼容原有 Axios 错误结构
 */
export class HttpError extends Error {
    constructor(message, { status = 0, statusText = '', headers = {}, data = null, code = null, request = null } = {}) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
        this.statusText = statusText;
        this.code = code || (status ? `ERR_BAD_RESPONSE_${status}` : 'ERR_NETWORK');
        this.isAxiosError = true; // 兼容上层对 AxiosError 的判断守卫

        // 兼容原有的 error.response 结构
        this.response = {
            status,
            statusText,
            headers,
            data
        };
        this.request = request;
    }
}

const isBun = typeof Bun !== 'undefined' || !!process.versions?.bun;

/**
 * 格式化代理 URL 供 Bun 原生 fetch 使用（Bun 原生 fetch 仅支持 HTTP/HTTPS 代理）
 * 对于 SOCKS5 代理（如 Clash 混合端口），转换为 http:// 协议
 */
function formatBunProxy(proxyUrl) {
    if (!proxyUrl || typeof proxyUrl !== 'string') return undefined;
    const trimmed = proxyUrl.trim();
    if (!trimmed) return undefined;
    return trimmed.replace(/^socks5h?:\/\//i, 'http://');
}

/**
 * 检查目标 URL 是否为本机回环或受 NO_PROXY 豁免的局域网地址
 */
function isLocalOrNoProxy(urlStr) {
    try {
        const u = new URL(urlStr);
        const host = u.hostname.toLowerCase();
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
        const noProxyEnv = process.env.NO_PROXY || process.env.no_proxy || '';
        if (noProxyEnv) {
            const parts = noProxyEnv.split(',').map(p => p.trim().toLowerCase());
            for (const part of parts) {
                if (!part) continue;
                if (host === part || host.endsWith('.' + part)) return true;
                if (part.includes('/')) {
                    const prefix = part.split('/')[0].replace(/\.0+$/, '');
                    if (host.startsWith(prefix)) return true;
                }
            }
        }
        return false;
    } catch {
        return false;
    }
}

// 本地专用 Dispatcher 单例（仅用于与本地 Sidecar 通信，严格禁用外部代理）
let localDispatcherInstance = null;

function getLocalDispatcher() {
    if (!localDispatcherInstance) {
        localDispatcherInstance = new UndiciAgent({
            keepAliveTimeout: 30000,
            keepAliveMaxTimeout: 60000,
            connections: 64,
        });
        localDispatcherInstance._isLocal = true;
    }
    return localDispatcherInstance;
}

// 直连（无代理）默认 Dispatcher：undici 默认 keepAliveTimeout 仅 4s，低频请求每次都要重新握手 TLS
// 注意：在 Bun 环境下 `import { fetch } from 'undici'` 仍走 undici JS 栈（非 globalThis.fetch），同样需要长连接 Dispatcher
let defaultDispatcherInstance = null;

function getDefaultDispatcher() {
    if (!defaultDispatcherInstance) {
        defaultDispatcherInstance = new UndiciAgent({
            keepAliveTimeout: 30000,
            keepAliveMaxTimeout: 60000,
            connections: 128,
        });
    }
    return defaultDispatcherInstance;
}

/**
 * 快速检查请求头是否存在（大小写不敏感，零数组分配）
 */
function hasHeader(headers, nameLower) {
    if (!headers) return false;
    for (const key in headers) {
        if (key.toLowerCase() === nameLower) return true;
    }
    return false;
}

/**
 * 快速删除请求头（大小写不敏感）
 */
function deleteHeader(headers, nameLower) {
    if (!headers) return;
    for (const key in headers) {
        if (key.toLowerCase() === nameLower) {
            delete headers[key];
        }
    }
}

export class UndiciHttpClient {
    /**
     * @param {Object} options
     * @param {string} [options.baseURL]
     * @param {Object} [options.headers]
     * @param {number} [options.timeout] 默认超时时间（毫秒）
     * @param {any} [options.dispatcher] Undici Dispatcher / Agent
     */
    constructor(options = {}) {
        this.baseURL = (options.baseURL || '').replace(/\/$/, '');
        this.defaultHeaders = options.headers || {};
        this.defaultTimeout = options.timeout || NETWORK.DEFAULT_TIMEOUT || 120000;
        this.dispatcher = options.dispatcher || null;
        this.proxyUrl = options.proxyUrl || options.proxy || options.dispatcher?._proxyUrl || null;
    }

    /**
     * 构建完整请求 URL
     * @param {string} endpoint 
     * @returns {string}
     */
    _buildUrl(endpoint) {
        if (!endpoint) return this.baseURL;
        if (/^https?:\/\//i.test(endpoint)) {
            return endpoint;
        }
        const path = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
        return `${this.baseURL}${path}`;
    }

    /**
     * 构建复合 AbortSignal（支持外部 signal 与内部超时 signal）
     * @param {AbortSignal} [customSignal]
     * @param {number} [timeoutMs]
     * @returns {AbortSignal}
     */
    _resolveSignal(customSignal, timeoutMs) {
        const timeout = timeoutMs || this.defaultTimeout;
        const timeoutSignal = AbortSignal.timeout(timeout);

        if (!customSignal) {
            return timeoutSignal;
        }

        if (typeof AbortSignal.any === 'function') {
            return AbortSignal.any([customSignal, timeoutSignal]);
        }

        // Fallback for runtimes lacking AbortSignal.any
        const controller = new AbortController();
        const onAbort = () => {
            if (!controller.signal.aborted) {
                controller.abort(customSignal.aborted ? customSignal.reason : timeoutSignal.reason);
            }
        };

        if (customSignal.aborted) {
            controller.abort(customSignal.reason);
            return controller.signal;
        }
        if (timeoutSignal.aborted) {
            controller.abort(timeoutSignal.reason);
            return controller.signal;
        }

        customSignal.addEventListener('abort', onAbort, { once: true });
        timeoutSignal.addEventListener('abort', onAbort, { once: true });
        return controller.signal;
    }

    /**
     * 合并请求头
     * @param {Object|Headers} [extraHeaders]
     * @returns {Object}
     */
    _mergeHeaders(extraHeaders) {
        const merged = { ...this.defaultHeaders };
        if (extraHeaders instanceof Headers) {
            extraHeaders.forEach((val, key) => {
                merged[key] = val;
            });
        } else if (extraHeaders && typeof extraHeaders === 'object') {
            Object.assign(merged, extraHeaders);
        }
        return merged;
    }

    /**
     * 发送普通 HTTP 请求（支持 JSON / text / arraybuffer / stream 响应）
     * @param {Object} options
     * @returns {Promise<Object>}
     */
    async request(options = {}) {
        const {
            url: endpoint,
            method = 'GET',
            headers = {},
            data = null,
            body: explicitBody = null,
            params = null,
            timeout,
            signal: customSignal,
            dispatcher = this.dispatcher,
            proxyUrl = options.proxyUrl || options.proxy || dispatcher?._proxyUrl || this.proxyUrl,
            responseType = 'json',
            validateStatus
        } = options;

        let fullUrl = this._buildUrl(endpoint);
        if (params && typeof params === 'object') {
            const searchParams = new URLSearchParams(params);
            const queryString = searchParams.toString();
            if (queryString) {
                fullUrl += (fullUrl.includes('?') ? '&' : '?') + queryString;
            }
        }

        const mergedHeaders = this._mergeHeaders(headers);
        let reqTimeout = timeout;
        if (reqTimeout === undefined && options.dynamicTimeout === true) {
            const rawBody = explicitBody !== null ? explicitBody : data;
            if (rawBody && typeof rawBody === 'object') {
                const dynamic = computeDynamicTimeout(rawBody);
                reqTimeout = dynamic.timeoutMs;
            }
        }
        const contextAbortSignal = !options.ignoreClientAbort ? requestContext.get('upstreamAbortSignal') : null;
        const effectiveCustomSignal = customSignal || contextAbortSignal || undefined;
        const signal = this._resolveSignal(effectiveCustomSignal, reqTimeout);

        let reqBody = explicitBody !== null ? explicitBody : data;
        let isFormData = false;

        if (reqBody !== null && reqBody !== undefined) {
            if (typeof FormData !== 'undefined' && reqBody instanceof FormData) {
                isFormData = true;
                // 让 fetch 自动注入带有正确 boundary 的 multipart/form-data
                deleteHeader(mergedHeaders, 'content-type');
            } else if (
                typeof reqBody === 'string' ||
                reqBody instanceof ArrayBuffer ||
                ArrayBuffer.isView(reqBody) ||
                reqBody instanceof URLSearchParams
            ) {
                // 原样传递
            } else {
                // 默认 JSON 序列化
                reqBody = JSON.stringify(reqBody);
                if (!hasHeader(mergedHeaders, 'content-type')) {
                    mergedHeaders['Content-Type'] = 'application/json';
                }
            }
        }

        if (!isFormData && !hasHeader(mergedHeaders, 'accept')) {
            if (responseType === 'json') {
                mergedHeaders['Accept'] = 'application/json, text/plain, */*';
            } else if (responseType === 'arraybuffer') {
                mergedHeaders['Accept'] = '*/*';
            }
        }

        const reqMeta = { url: fullUrl, method: method.toUpperCase() };

        const fetchOptions = {
            method: reqMeta.method,
            headers: mergedHeaders,
            body: reqBody,
            signal,
            dispatcher: dispatcher || getDefaultDispatcher(),
        };

        if (isBun) {
            const isLocal = dispatcher?._isLocal || isLocalOrNoProxy(fullUrl);
            if (!isLocal && proxyUrl) {
                const bunProxy = formatBunProxy(proxyUrl);
                if (bunProxy) {
                    fetchOptions.proxy = bunProxy;
                }
            }
        }

        try {
            const response = await fetch(fullUrl, fetchOptions);

            // 转换响应 Headers 为普通小写 key 对象
            const resHeaders = {};
            response.headers.forEach((val, key) => {
                resHeaders[key.toLowerCase()] = val;
            });

            let responseData = null;
            if (responseType === 'stream') {
                responseData = response.body && typeof Readable.fromWeb === 'function'
                    ? Readable.fromWeb(response.body)
                    : response.body;
            } else if (responseType === 'arraybuffer') {
                const arrayBuffer = await response.arrayBuffer();
                responseData = Buffer.from(arrayBuffer);
            } else if (responseType === 'text') {
                responseData = await response.text();
            } else {
                // json
                const contentType = (resHeaders['content-type'] || '').toLowerCase();
                if (contentType.includes('application/json')) {
                    responseData = await response.json().catch(() => null);
                } else {
                    const text = await response.text();
                    try {
                        responseData = JSON.parse(text);
                    } catch {
                        responseData = text;
                    }
                }
            }

            const isSuccess = typeof validateStatus === 'function'
                ? validateStatus(response.status)
                : response.ok;

            if (!isSuccess) {
                const errorMsg = (typeof responseData === 'object' && responseData !== null)
                    ? (responseData.error?.message || responseData.message || `Request failed with status code ${response.status}`)
                    : (typeof responseData === 'string' && responseData.trim() ? responseData : `Request failed with status code ${response.status}`);

                throw new HttpError(errorMsg, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: resHeaders,
                    data: responseData,
                    request: reqMeta,
                });
            }

            return {
                data: responseData,
                status: response.status,
                statusText: response.statusText,
                headers: resHeaders,
                rawResponse: response,
            };
        } catch (error) {
            if (error instanceof HttpError) {
                throw error;
            }

            const isClientAbort = Boolean(effectiveCustomSignal?.aborted);
            const isTimeout = !isClientAbort && (error.name === 'TimeoutError' || error.code === 23 || (error.name === 'AbortError' && signal.aborted && signal.reason?.name === 'TimeoutError'));
            const isAbort = isClientAbort || error.name === 'AbortError' || error.code === 20;

            let errorCode = error.code;
            if (isTimeout || errorCode === 23) {
                errorCode = 'ETIMEDOUT';
            } else if (isAbort || errorCode === 20) {
                errorCode = 'ECONNABORTED';
            } else if (!errorCode || typeof errorCode === 'number') {
                errorCode = 'ECONNRESET';
            }

            const httpErr = new HttpError(error.message, {
                status: isTimeout ? 408 : 0,
                statusText: isTimeout ? 'Request Timeout' : (isAbort ? 'Aborted' : 'Network Error'),
                headers: {},
                data: null,
                code: errorCode,
                request: reqMeta,
            });
            if (isClientAbort) {
                httpErr.isClientAbort = true;
                httpErr.skipErrorCount = true;
            }
            throw httpErr;
        }
    }

    async get(url, options = {}) {
        return this.request({ ...options, url, method: 'GET' });
    }

    async post(url, data, options = {}) {
        return this.request({ ...options, url, method: 'POST', data });
    }

    async put(url, data, options = {}) {
        return this.request({ ...options, url, method: 'PUT', data });
    }

    async delete(url, options = {}) {
        return this.request({ ...options, url, method: 'DELETE' });
    }

    /**
     * 高级流式请求：获取原始响应、流以及行切分生成器
     * @param {string} endpoint 
     * @param {Object} options
     * @returns {Promise<{ response: Response, body: ReadableStream, headers: Object, status: number, lines: AsyncGenerator<string> }>}
     */
    async streamRequest(endpoint, options = {}) {
        const {
            method = 'POST',
            data = null,
            body: explicitBody = null,
            headers = {},
            timeout = 300000,
            signal: customSignal,
            dispatcher = this.dispatcher,
            proxyUrl = options.proxyUrl || options.proxy || dispatcher?._proxyUrl || this.proxyUrl,
            validateStatus
        } = options;

        const fullUrl = this._buildUrl(endpoint);
        const mergedHeaders = this._mergeHeaders(headers);
        if (!hasHeader(mergedHeaders, 'accept')) {
            mergedHeaders['Accept'] = 'text/event-stream';
        }
        if (!hasHeader(mergedHeaders, 'content-type')) {
            mergedHeaders['Content-Type'] = 'application/json';
        }

        let effectiveTimeout = options.timeout;
        if (effectiveTimeout === undefined) {
            const rawBody = explicitBody !== null ? explicitBody : data;
            if (rawBody && typeof rawBody === 'object' && options.dynamicTimeout !== false) {
                const dynamic = computeDynamicTimeout(rawBody);
                effectiveTimeout = dynamic.timeoutMs;
            } else {
                effectiveTimeout = 300000;
            }
        }

        const contextAbortSignal = !options.ignoreClientAbort ? requestContext.get('upstreamAbortSignal') : null;
        const effectiveCustomSignal = customSignal || contextAbortSignal || undefined;

        // 关键修复：流式请求的 dynamic timeout 仅用于首包/响应头（TTFB）熔断，
        // 拿到响应头后立即清除定时器，流式传输阶段交由 lines() 的 per-chunk idleTimeoutMs 守护，
        // 彻底避免 90s 总时长硬切正在稳定输出的长回复（如 Codex 长上下文流式响应）。
        const headerTimeoutController = new AbortController();
        let headerTimedOut = false;
        let headerTimer = null;
        if (effectiveTimeout && effectiveTimeout > 0) {
            headerTimer = setTimeout(() => {
                headerTimedOut = true;
                const timeoutErr = new Error(`Stream response headers timed out after ${effectiveTimeout}ms`);
                timeoutErr.name = 'TimeoutError';
                timeoutErr.code = 23;
                headerTimeoutController.abort(timeoutErr);
            }, effectiveTimeout);
            headerTimer.unref?.();
        }

        let signal;
        let cleanupSignalBridge = null;
        if (!effectiveCustomSignal) {
            signal = headerTimeoutController.signal;
        } else if (typeof AbortSignal.any === 'function') {
            signal = AbortSignal.any([effectiveCustomSignal, headerTimeoutController.signal]);
        } else {
            const bridge = new AbortController();
            const onCustomAbort = () => !bridge.signal.aborted && bridge.abort(effectiveCustomSignal.reason);
            const onHeaderAbort = () => !bridge.signal.aborted && bridge.abort(headerTimeoutController.signal.reason);
            if (effectiveCustomSignal.aborted) {
                bridge.abort(effectiveCustomSignal.reason);
            } else {
                effectiveCustomSignal.addEventListener('abort', onCustomAbort, { once: true });
                headerTimeoutController.signal.addEventListener('abort', onHeaderAbort, { once: true });
                cleanupSignalBridge = () => {
                    headerTimeoutController.signal.removeEventListener('abort', onHeaderAbort);
                };
            }
            signal = bridge.signal;
        }

        let reqBody = explicitBody !== null ? explicitBody : data;
        if (reqBody !== null && typeof reqBody !== 'string' && !(reqBody instanceof ArrayBuffer) && !ArrayBuffer.isView(reqBody)) {
            reqBody = JSON.stringify(reqBody);
        }

        const reqMeta = { url: fullUrl, method: method.toUpperCase() };

        const fetchOptions = {
            method: reqMeta.method,
            headers: mergedHeaders,
            body: reqBody,
            signal,
            dispatcher: dispatcher || getDefaultDispatcher(),
        };

        if (isBun) {
            const isLocal = dispatcher?._isLocal || isLocalOrNoProxy(fullUrl);
            if (!isLocal && proxyUrl) {
                const bunProxy = formatBunProxy(proxyUrl);
                if (bunProxy) {
                    fetchOptions.proxy = bunProxy;
                }
            }
        }

        let response;
        try {
            response = await fetch(fullUrl, fetchOptions);
        } catch (error) {
            const isClientAbort = Boolean(effectiveCustomSignal?.aborted);
            const isTimeout = !isClientAbort && (headerTimedOut || error.name === 'TimeoutError' || error.code === 23 || (error.name === 'AbortError' && signal.aborted && signal.reason?.name === 'TimeoutError'));
            const isAbort = isClientAbort || error.name === 'AbortError' || error.code === 20;

            let errorCode = error.code;
            if (isTimeout || errorCode === 23) {
                errorCode = 'ETIMEDOUT';
            } else if (isAbort || errorCode === 20) {
                errorCode = 'ECONNABORTED';
            } else if (!errorCode || typeof errorCode === 'number') {
                errorCode = 'ECONNRESET';
            }
            const httpErr = new HttpError(error.message, {
                status: isTimeout ? 408 : 0,
                statusText: isTimeout ? 'Request Timeout' : (isAbort ? 'Aborted' : 'Network Error'),
                headers: {},
                data: null,
                code: errorCode,
                request: reqMeta,
            });
            if (isClientAbort) {
                httpErr.isClientAbort = true;
                httpErr.skipErrorCount = true;
            }
            throw httpErr;
        } finally {
            if (headerTimer) {
                clearTimeout(headerTimer);
                headerTimer = null;
            }
            if (cleanupSignalBridge) {
                cleanupSignalBridge();
            }
        }

        const resHeaders = {};
        response.headers.forEach((val, key) => {
            resHeaders[key.toLowerCase()] = val;
        });

        const isSuccess = typeof validateStatus === 'function'
            ? validateStatus(response.status)
            : response.ok;

        if (!isSuccess) {
            const errorText = await response.text().catch(() => '');
            let errorJson = null;
            try {
                errorJson = JSON.parse(errorText);
            } catch {
                // ignore
            }

            const errorMsg = errorJson?.error?.message || errorJson?.message || `Stream request failed with status code ${response.status}`;
            throw new HttpError(errorMsg, {
                status: response.status,
                statusText: response.statusText,
                headers: resHeaders,
                data: errorJson || errorText,
                request: reqMeta,
            });
        }

        return {
            response,
            body: response.body,
            headers: resHeaders,
            status: response.status,
            async *lines(customIdleTimeout = options.idleTimeout) {
                if (!response.body) return;
                const idleTimeoutMs = customIdleTimeout !== undefined ? customIdleTimeout : DYNAMIC_STREAM_IDLE_TIMEOUT_MS;
                const reader = response.body.getReader();
                const decoder = new TextDecoder('utf-8');
                let buffer = '';

                let idleTimer = null;
                const clearIdle = () => {
                    if (idleTimer) {
                        clearTimeout(idleTimer);
                        idleTimer = null;
                    }
                };

                const onUpstreamAbort = () => {
                    const abortErr = new Error('Stream aborted by client disconnect');
                    abortErr.code = 'ECONNABORTED';
                    abortErr.isClientAbort = true;
                    abortErr.skipErrorCount = true;
                    try { reader.cancel(abortErr); } catch (_) {}
                };
                if (effectiveCustomSignal) {
                    if (effectiveCustomSignal.aborted) {
                        onUpstreamAbort();
                    } else {
                        effectiveCustomSignal.addEventListener('abort', onUpstreamAbort, { once: true });
                    }
                }

                const readNext = () => {
                    if (!idleTimeoutMs || idleTimeoutMs <= 0) {
                        return reader.read();
                    }
                    clearIdle();
                    return new Promise((resolve, reject) => {
                        idleTimer = setTimeout(() => {
                            const err = new Error(`Stream idle timeout after ${idleTimeoutMs}ms without data`);
                            err.code = 'ETIMEDOUT';
                            try { reader.cancel(err); } catch (_) {}
                            reject(err);
                        }, idleTimeoutMs);

                        reader.read().then(
                            (res) => { clearIdle(); resolve(res); },
                            (err) => {
                                clearIdle();
                                if (effectiveCustomSignal?.aborted && err && typeof err === 'object') {
                                    err.isClientAbort = true;
                                    err.skipErrorCount = true;
                                }
                                reject(err);
                            }
                        );
                    });
                };

                try {
                    while (true) {
                        const { done, value } = await readNext();
                        if (done) break;
                        if (effectiveCustomSignal?.aborted) {
                            const abortErr = new Error('Stream aborted by client disconnect');
                            abortErr.code = 'ECONNABORTED';
                            abortErr.isClientAbort = true;
                            abortErr.skipErrorCount = true;
                            throw abortErr;
                        }

                        buffer += decoder.decode(value, { stream: true });
                        // 用游标切行，只在块末尾做一次 slice，避免长缓冲被反复拷贝
                        let start = 0;
                        let newlineIndex;
                        while ((newlineIndex = buffer.indexOf('\n', start)) !== -1) {
                            yield buffer.substring(start, newlineIndex);
                            start = newlineIndex + 1;
                        }
                        if (start > 0) buffer = buffer.substring(start);
                    }

                    if (buffer.length > 0) {
                        yield buffer;
                    }
                } catch (streamErr) {
                    if (effectiveCustomSignal?.aborted && streamErr && typeof streamErr === 'object') {
                        streamErr.isClientAbort = true;
                        streamErr.skipErrorCount = true;
                    }
                    throw streamErr;
                } finally {
                    clearIdle();
                    if (effectiveCustomSignal) {
                        try { effectiveCustomSignal.removeEventListener('abort', onUpstreamAbort); } catch (_) {}
                    }
                    try {
                        await reader.cancel();
                    } catch {
                        // ignore
                    }
                    try {
                        reader.releaseLock();
                    } catch {
                        // ignore
                    }
                }
            }
        };
    }

    /**
     * 高性能流式生成器：直接产出 AsyncIterable<string>，按行切分
     * @param {string} endpoint 
     * @param {any} body 
     * @param {Object} options 
     * @returns {AsyncGenerator<string>}
     */
    async *stream(endpoint, body, options = {}) {
        const streamResult = await this.streamRequest(endpoint, {
            ...options,
            data: body,
            method: options.method || 'POST',
        });
        yield* streamResult.lines();
    }

    /**
     * 获取专用的本地 Dispatcher
     * @returns {UndiciAgent}
     */
    static getLocalDispatcher() {
        return getLocalDispatcher();
    }
}

export default UndiciHttpClient;
