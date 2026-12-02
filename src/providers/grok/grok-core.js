import { UndiciHttpClient } from '../../utils/undici-client.js';
import logger from '../../utils/logger.js';
import * as http from 'http';
import * as https from 'https';
import { v4 as uuidv4 } from 'uuid';
import { MODEL_PROTOCOL_PREFIX, isRetryableNetworkError, getRetryAfterMs, normalizeProviderErrorMessage, getNormalizedErrorResponseText, isQuotaExhaustedError, isRateLimitError } from '../../utils/common.js';
import { configureUndiciTLSSidecar, isTLSSidecarEnabledForProvider } from '../../utils/proxy-utils.js';
import { MODEL_PROVIDER } from '../../utils/common.js';
import { ConverterFactory } from '../../converters/ConverterFactory.js';
import requestContext from '../../utils/context.js';
import { getProviderPoolManager } from '../../services/service-manager.js';
import { ImagineWebSocketService } from './ws-imagine.js';
import { sanitizeGrokTools } from './grok-tool-sanitizer.js';
import { refreshGrokToken } from './grok-token-refresher.js';

const DEFAULT_GROK_STREAM_IDLE_TIMEOUT_MS = 90000;
const DEFAULT_GROK_APP_CHAT_TIMEOUT_MS = 180000;

function isGrokClientAbort(error) {
    return Boolean(error?.isClientAbort || requestContext.get('upstreamAbortSignal')?.aborted);
}

/**
 * 带单帧空闲超时与客户端断连感知的行流迭代器。
 * 避免在 Bun + Readable.fromWeb 下 AbortSignal.timeout 被静默吞掉为 EOF，
 * 也避免 app_chat 上游流挂死时无限期占用连接。
 */
async function* iterateStreamLinesWithTimeout(stream, { idleTimeoutMs = DEFAULT_GROK_STREAM_IDLE_TIMEOUT_MS, signal = null, onIdleTimeout = null } = {}) {
    if (!stream) return;
    const effectiveIdleMs = Number(idleTimeoutMs) > 0 ? Number(idleTimeoutMs) : 0;
    const iterator = stream[Symbol.asyncIterator]();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let idleTimer = null;
    let abortReject = null;

    const clearIdle = () => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
        }
    };

    const destroyStream = (err) => {
        try {
            if (typeof stream.destroy === 'function') {
                stream.destroy(err);
            } else if (typeof stream.cancel === 'function') {
                stream.cancel(err).catch?.(() => {});
            }
        } catch {
            // ignore
        }
    };

    const makeClientAbortError = () => {
        const err = new Error('Grok app_chat stream aborted by client disconnect');
        err.code = 'ECONNABORTED';
        err.isClientAbort = true;
        err.skipErrorCount = true;
        return err;
    };

    const onAbort = () => {
        const err = makeClientAbortError();
        clearIdle();
        destroyStream(err);
        if (abortReject) {
            const reject = abortReject;
            abortReject = null;
            reject(err);
        }
    };

    if (signal) {
        if (signal.aborted) {
            throw makeClientAbortError();
        }
        signal.addEventListener('abort', onAbort, { once: true });
    }

    const readNext = () => {
        if (signal?.aborted) {
            return Promise.reject(makeClientAbortError());
        }
        return new Promise((resolve, reject) => {
            let settled = false;
            const finishResolve = (val) => {
                if (settled) return;
                settled = true;
                clearIdle();
                abortReject = null;
                resolve(val);
            };
            const finishReject = (err) => {
                if (settled) return;
                settled = true;
                clearIdle();
                abortReject = null;
                reject(err);
            };

            abortReject = finishReject;

            if (effectiveIdleMs > 0) {
                idleTimer = setTimeout(() => {
                    const err = new Error(`Grok app_chat stream idle timeout after ${effectiveIdleMs}ms without data`);
                    err.code = 'ETIMEDOUT';
                    err.status = 408;
                    err.statusCode = 408;
                    try { onIdleTimeout?.(err); } catch {}
                    destroyStream(err);
                    finishReject(err);
                }, effectiveIdleMs);
                idleTimer.unref?.();
            }

            iterator.next().then(finishResolve, (err) => {
                if (signal?.aborted && err && typeof err === 'object') {
                    err.isClientAbort = true;
                    err.skipErrorCount = true;
                }
                finishReject(err);
            });
        });
    };

    try {
        while (true) {
            const { done, value } = await readNext();
            if (done) break;
            if (signal?.aborted) {
                throw makeClientAbortError();
            }
            if (typeof value === 'string') {
                buffer += value;
            } else if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
                buffer += decoder.decode(value, { stream: true });
            } else if (value != null) {
                buffer += String(value);
            }

            let start = 0;
            let newlineIndex;
            while ((newlineIndex = buffer.indexOf('\n', start)) !== -1) {
                yield buffer.substring(start, newlineIndex);
                start = newlineIndex + 1;
            }
            if (start > 0) buffer = buffer.substring(start);
        }

        buffer += decoder.decode();
        if (buffer.length > 0) {
            yield buffer;
        }
    } finally {
        clearIdle();
        abortReject = null;
        if (signal) {
            try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        if (typeof iterator.return === 'function') {
            try { await iterator.return(); } catch {}
        }
    }
}

const CORE_MODEL_MAPPING = {
    'grok-4.1-mini': { name: 'grok-4-1-thinking-1129', mode: 'MODEL_MODE_GROK_4_1_MINI_THINKING', modeId: 'grok-4-1-mini' },
    'grok-4.1-thinking': { name: 'grok-4-1-thinking-1129', mode: 'MODEL_MODE_GROK_4_1_THINKING', modeId: 'grok-4-1-thinking' },
    'grok-4.20': { name: 'grok-420', mode: 'MODEL_MODE_AUTO', modeId: 'auto' },
    'grok-4.20-auto': { name: 'grok-420', mode: 'MODEL_MODE_AUTO', modeId: 'auto' },
    'grok-4.20-fast': { name: 'grok-420', mode: 'MODEL_MODE_FAST', modeId: 'fast' },
    'grok-4.20-expert': { name: 'grok-420', mode: 'MODEL_MODE_EXPERT', modeId: 'expert' },
    'grok-4.20-heavy': { name: 'grok-420', mode: 'MODEL_MODE_HEAVY', modeId: 'heavy' },
    'grok-imagine-image-2.0': { name: 'imagine-image', mode: 'MODEL_MODE_PRO', modeId: 'expert', isPro: true },
    'grok-imagine-image-pro': { name: 'imagine-image', mode: 'MODEL_MODE_PRO', modeId: 'expert', isPro: true },
    'grok-imagine-image': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'expert', isPro: false },
    'grok-imagine-image-quality': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'expert', isPro: false },
    'grok-imagine-image-lite': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'fast', isPro: false, isLite: true },
    'grok-imagine-image-edit': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'expert', isEdit: true },
    'grok-imagine-1.0-fast': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'fast', isPro: false, isLite: true },
    'grok-imagine-1.0-fast-edit': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'fast', isPro: false },
    'grok-imagine-1.0': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'expert', isPro: false },
    'grok-imagine-1.0-edit': { name: 'imagine-image', mode: 'MODEL_MODE_FAST', modeId: 'expert', isPro: false },
    // 'grok-imagine-1.0-video': { name: 'grok-3', mode: 'MODEL_MODE_FAST', modeId: 'fast' }
};

const MODEL_MAPPING = { ...CORE_MODEL_MAPPING };
Object.keys(CORE_MODEL_MAPPING).forEach(key => {
    if (!key.endsWith('-nsfw')) {
        MODEL_MAPPING[`${key}-nsfw`] = CORE_MODEL_MAPPING[key];
    }
});

const GROK_MODELS = Object.keys(MODEL_MAPPING);

function isGrokNsfwModel(modelId) {
    return typeof modelId === 'string' && modelId.toLowerCase().endsWith('-nsfw');
}

function isGrokProModel(modelId) {
    if (typeof modelId !== 'string') return false;
    const lower = modelId.toLowerCase();
    return lower.includes('2.0') || lower.includes('-pro') || lower.includes('_pro');
}

function normalizeGrokModelId(modelId) {
    if (typeof modelId !== 'string') return modelId;
    return isGrokNsfwModel(modelId) ? modelId.slice(0, -5) : modelId;
}

/** 供 GrokConverter 在上游无 token 字段时用 Claude tokenizer 估算（非 Grok 官方计费） */
function attachGrokUsageEstimatePayload(collected, requestBody) {
    if (!collected || !requestBody) return;
    const promptText = requestBody.message || "";
    const toolsJson = requestBody.tools && Array.isArray(requestBody.tools) && requestBody.tools.length
        ? JSON.stringify(requestBody.tools) : "";
    const includeUsage = requestBody.stream_options?.include_usage === true;
    collected._grokUsageEstimatePayload = { promptText, toolsJson, includeUsage };
}

export class GrokApiService {
    constructor(config) {
        this.config = config;
        this.uuid = config.uuid;
        this.token = config.GROK_COOKIE_TOKEN;
        this.cfClearance = config.GROK_CF_CLEARANCE;
        this.cfBm = config.GROK_CF_BM;
        this.userAgent = config.GROK_USER_AGENT || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
        this.baseUrl = config.GROK_BASE_URL || 'https://grok.com';
        this.chatApi = `${this.baseUrl}/rest/app-chat/conversations/new`;
        this.isInitialized = false;
        this.nsfwSetupDone = false;
        this.converter = ConverterFactory.getConverter(MODEL_PROTOCOL_PREFIX.GROK);
        if (this.converter && this.uuid) this.converter.setUuid(this.uuid);
        this.lastSyncAt = null;
        this.client = new UndiciHttpClient();
    }

    getMaxRequestRetries() {
        const requestMaxRetries = Number.parseInt(this.config.REQUEST_MAX_RETRIES, 10);
        if (Number.isFinite(requestMaxRetries) && requestMaxRetries > 0) {
            return requestMaxRetries;
        }

        return 3;
    }

    async classifyApiError(error, context = 'request') {
        if (isGrokClientAbort(error)) {
            error.isClientAbort = true;
            error.skipErrorCount = true;
            return {
                status: 0,
                errorCode: 'ECONNABORTED',
                errorMessage: error.message || 'Client disconnected prematurely',
                isNetworkError: false,
                isDefinitiveAuthFailure: false,
                isClientAbort: true
            };
        }

        let status = error.response?.status;
        const errorCode = error.code;
        const originalErrorMessage = error.message || '';
        const isNetworkError = isRetryableNetworkError(error);

        // 如果是 WS 错误，尝试从 message 中提取状态码
        if (!status && originalErrorMessage.includes('Unexpected server response:')) {
            const match = originalErrorMessage.match(/Unexpected server response: (\d+)/);
            if (match) status = parseInt(match[1], 10);
        }

        if (!status && (originalErrorMessage.includes('Image rate limit exceeded') || originalErrorMessage.includes('rate_limit_exceeded') || originalErrorMessage.toLowerCase().includes('rate limit'))) {
            status = 429;
            error.status = 429;
            error.statusCode = 429;
            error.code = 429;
            error.isRateLimit = true;
        }

        const isQuota = originalErrorMessage.includes('usage_pool_exhausted') ||
            originalErrorMessage.includes('Usage limit exceeded') ||
            originalErrorMessage.includes('media generation credits') ||
            originalErrorMessage.toLowerCase().includes('used up your media generation') ||
            originalErrorMessage.toLowerCase().includes('out of credits');
        if (isQuota) {
            status = 402;
            error.status = 402;
            error.statusCode = 402;
            error.code = 402;
            error.isQuotaExhausted = true;
            error.shouldSwitchCredential = true;
        }

        if (status) {
            await normalizeProviderErrorMessage(error, { status, context });
        }

        const normalizedMsg = (error.message || originalErrorMessage).toLowerCase();
        const isAuthInvalid = status === 401 ||
            normalizedMsg.includes('unauthenticated:invalid-credentials') ||
            normalizedMsg.includes('failed to look up session id') ||
            normalizedMsg.includes('session expired') ||
            normalizedMsg.includes('invalid credentials');

        if (isAuthInvalid) {
            error.isDefinitiveAuthFailure = true;
            error.shouldSwitchCredential = true;
        } else if (status === 401 || status === 402 || status === 403 || status === 429 || status === 502) {
            error.shouldSwitchCredential = true;
        } else if (isNetworkError) {
            // Network jitter or request timeout should not immediately degrade account health.
            // Let the upper retry layer switch credential without incrementing the provider error count.
            error.shouldSwitchCredential = true;
            error.skipErrorCount = true;
        }

        return { status, errorCode, errorMessage: error.message || originalErrorMessage, isNetworkError, isDefinitiveAuthFailure: !!error.isDefinitiveAuthFailure };
    }

    async setupNsfw() {
        if (this.nsfwSetupDone) return;
        try {
            await this.acceptTos();
            await this.setBirthDate();
            await this.enableNsfwAccount();
            this.nsfwSetupDone = true;
            logger.info(`[Grok NSFW] Account-level NSFW setup completed for ${this.uuid}`);
        } catch (error) {
            logger.warn(`[Grok NSFW] Failed to setup account-level NSFW: ${error.message}`);
        }
    }

    async acceptTos() {
        try { 
            await this._request({ url: `${this.baseUrl}/rest/app-chat/accept-tos` }); 
        } catch (e) { 
            logger.debug(`[Grok TOS] ${e.message}`); 
        }
    }

    async setBirthDate() {
        try { 
            await this._request({ 
                url: `${this.baseUrl}/rest/app-chat/set-birth-date`, 
                data: { "birthDate": "1990-01-01" } 
            }); 
        } catch (e) { 
            logger.debug(`[Grok Birth] ${e.message}`); 
        }
    }

    async enableNsfwAccount() {
        const name = Buffer.from("always_show_nsfw_content");
        const inner = Buffer.concat([Buffer.from([0x0a, name.length]), name]);
        const protobuf = Buffer.concat([Buffer.from([0x0a, 0x02, 0x10, 0x01, 0x12, inner.length]), inner]);
        
        const header = Buffer.alloc(5);
        header.writeUInt8(0, 0);
        header.writeUInt32BE(protobuf.length, 1);
        const payload = Buffer.concat([header, protobuf]);

        const headers = this.buildHeaders();
        headers['content-type'] = 'application/grpc-web+proto';
        headers['x-grpc-web'] = '1';
        headers['x-user-agent'] = 'connect-es/2.1.1';
        headers['referer'] = `${this.baseUrl}/?_s=data`;

        try {
            await this._request({
                url: `${this.baseUrl}/auth_mgmt.AuthManagement/UpdateUserFeatureControls`,
                headers,
                data: payload,
                responseType: 'arraybuffer'
            });
        } catch (e) { throw e; }
    }

    _isPart0(url) {
        return typeof url === 'string' && url.includes('part-0');
    }

    _normalizeImageUrl(url) {
        if (!url || typeof url !== 'string') return url;
        if (url.startsWith('http') || url.startsWith('data:')) return url;
        return `https://assets.grok.com/${url.startsWith('/') ? url.slice(1) : url}`;
    }

    _applySidecar(requestOptions) {
        return configureUndiciTLSSidecar(requestOptions, this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.GROK_WEB);
    }

    /**
     * 获取模型映射
     */
    _hasImageAttachmentInputs(requestBody = {}) {
        if (!requestBody || typeof requestBody !== 'object') return false;
        if (Array.isArray(requestBody._extractedImages) && requestBody._extractedImages.length > 0) return true;
        if (Array.isArray(requestBody.fileAttachments) && requestBody.fileAttachments.length > 0) return true;
        if (Array.isArray(requestBody.imageAttachments) && requestBody.imageAttachments.length > 0) return true;
        if (Array.isArray(requestBody.messages)) {
            for (const msg of requestBody.messages) {
                if (!Array.isArray(msg?.content)) continue;
                if (msg.content.some((part) => part?.type === 'image_url' && part?.image_url?.url)) {
                    return true;
                }
            }
        }
        return false;
    }

    _getModelMapping(modelId) {
        const rawModelId = typeof modelId === 'string' ? modelId : '';
        const normalizedModelId = normalizeGrokModelId(rawModelId);
        return MODEL_MAPPING[normalizedModelId] || MODEL_MAPPING['grok-4.20'] || { name: 'grok-3', modeId: 'auto' };
    }

    /**
     * 统一的 HTTP 请求封装
     */
    async _request(options) {
        const {
            method = 'post',
            url,
            data = {},
            headers = this.buildHeaders(),
            timeout = 15000,
            responseType,
            ...otherOptions
        } = options;

        const reqOptions = { 
            method, 
            url, 
            headers, 
            data, 
            timeout,
            ...otherOptions
        };
        if (responseType) reqOptions.responseType = responseType;
        
        this._applySidecar(reqOptions);

        try {
            return await this.client.request(reqOptions);
        } catch (err) {
            const status = err.response?.status;
            const errMsg = String(err.response?.data?.error || err.response?.data?.message || err.message || '');
            const isAuthOrExpired = status === 401 || (status === 403 && (errMsg.includes('out of date') || errMsg.includes('Reload to continue')));
            if (isAuthOrExpired && !options._isRetry) {
                logger.info(`[Grok] HTTP request to ${url} received ${status} (${errMsg}). Attempting auto-refresh from browser for ${this.config.email || this.uuid}...`);
                try {
                    await this.refreshToken();
                    logger.info(`[Grok] Token refreshed after ${status} in _request. Retrying request...`);
                    // 使用更新后的 headers 重试
                    return await this._request({
                        ...options,
                        headers: this.buildHeaders(),
                        _isRetry: true
                    });
                } catch (refreshErr) {
                    logger.warn(`[Grok] Refresh failed in _request: ${refreshErr.message}`);
                    throw err;
                }
            }
            throw err;
        }
    }

    /**
     * 统一执行内部请求转换钩子
     */
    async _executeInternalRequestHook(payload, converterName) {
        if (!this.config?._monitorRequestId) return;
        try {
            const { getPluginManager } = await import('../../core/plugin-manager.js');
            const pluginManager = getPluginManager();
            if (pluginManager) {
                await pluginManager.executeHook('onInternalRequestConverted', {
                    requestId: this.config._monitorRequestId,
                    internalRequest: payload,
                    converterName
                });
            }
        } catch (e) {
            logger.error(`[Grok] Error calling onInternalRequestConverted hook (${converterName}):`, e.message);
        }
    }

    _extractMessagesAndFiles(requestBody, isVideoModel = false) {
        if (!requestBody.messages || !Array.isArray(requestBody.messages)) return;

        if (Array.isArray(requestBody.tools)) {
            requestBody.tools = sanitizeGrokTools(requestBody.tools);
        }

        let processedMessages = requestBody.messages;
        if (this.converter && requestBody.tools?.length > 0) {
            processedMessages = this.converter.formatToolHistory(requestBody.messages);
        }
        
        let toolPrompt = "";
        let toolOverrides = {};
        if (this.converter && requestBody.tools) {
            toolPrompt = this.converter.buildToolPrompt(requestBody.tools, requestBody.tool_choice);
            toolOverrides = this.converter.buildToolOverrides(requestBody.tools);
        }

        const extracted = [];
        const imageAttachments = [];
        const localFileAttachments = [];

        for (const msg of processedMessages) {
            const role = msg.role || "user";
            const content = msg.content;
            const parts = [];
            if (typeof content === 'string') { if (content.trim()) parts.push(content.trim()); }
            else if (Array.isArray(content)) {
                for (const item of content) {
                    if (item.type === 'text' && item.text?.trim()) parts.push(item.text.trim());
                    else if (item.type === 'image_url' && item.image_url?.url) imageAttachments.push(item.image_url.url);
                    else if (item.type === 'file' && item.file?.file_data) localFileAttachments.push(item.file.file_data);
                }
            }
            if (role === "assistant" && parts.length === 0 && Array.isArray(msg.tool_calls)) {
                for (const call of msg.tool_calls) {
                    const fn = call.function || {};
                    parts.push(`[tool_call] ${fn.name || call.name} ${typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments)}`);
                }
            }
            if (parts.length > 0) extracted.push({ role, text: parts.join("\n") });
        }

        let lastUserIdx = -1;
        for (let i = extracted.length - 1; i >= 0; i--) { if (extracted[i].role === 'user') { lastUserIdx = i; break; } }
        const texts = extracted.map((item, i) => item.role === 'user' ? item.text : `[${item.role}]: ${item.text}`);
        let message = texts.join("\n\n");
        if (toolPrompt) message = `${toolPrompt}\n\n${message}`;
        if (!message.trim() && (imageAttachments.length || localFileAttachments.length)) message = "Refer to the following content:";
        
        requestBody.message = message;
        requestBody._extractedImages = imageAttachments;
        requestBody._extractedFiles = localFileAttachments;
        if (Object.keys(toolOverrides).length > 0 && !requestBody.toolOverrides) {
            requestBody.toolOverrides = toolOverrides;
        }
    }

    async initialize() {
        if (this.isInitialized) return;
        this.isInitialized = true;
        // this.getUsageLimits()
        //     .catch((error) => {
        //         logger.warn('[Grok] Initial usage sync failed:', error.message);
        //     });
    }

    async refreshToken() {
        try {
            logger.info(`[Grok] Triggering refreshToken for ${this.config.email || this.uuid}...`);
            const refreshed = await refreshGrokToken(this.config);
            if (!refreshed || !refreshed.sso) {
                throw new Error(`Failed to extract valid SSO cookie from browser for ${this.config.email || this.uuid}`);
            }

            // 更新实例内存凭据
            this.token = refreshed.sso;
            this.config.GROK_COOKIE_TOKEN = refreshed.sso;
            if (refreshed.cf_clearance) {
                this.cfClearance = refreshed.cf_clearance;
                this.config.GROK_CF_CLEARANCE = refreshed.cf_clearance;
            }
            if (refreshed.email && (!this.config.email || this.config.email === 'user@grok.com' || this.config.email.startsWith('user@'))) {
                this.config.email = refreshed.email;
                if (!this.config.customName || this.config.customName.includes('user@grok.com')) {
                    this.config.customName = `${refreshed.email} (${refreshed.source || 'Web'})`;
                }
            }

            // 同步回号池管理器与持久化配置
            const poolManager = getProviderPoolManager();
            if (poolManager && this.uuid) {
                const poolType = this.config.MODEL_PROVIDER || MODEL_PROVIDER.GROK_WEB;
                const poolItem = poolManager._findProvider(poolType, this.uuid);
                if (poolItem && poolItem.config) {
                    poolItem.config.GROK_COOKIE_TOKEN = refreshed.sso;
                    if (refreshed.cf_clearance) {
                        poolItem.config.GROK_CF_CLEARANCE = refreshed.cf_clearance;
                    }
                    if (refreshed.email && (!poolItem.config.email || poolItem.config.email === 'user@grok.com' || poolItem.config.email.startsWith('user@'))) {
                        poolItem.config.email = refreshed.email;
                        if (!poolItem.config.customName || poolItem.config.customName.includes('user@grok.com')) {
                            poolItem.config.customName = `${refreshed.email} (${refreshed.source || 'Web'})`;
                        }
                    }
                    poolItem.config.isHealthy = true;
                    poolItem.config.needsRefresh = false;
                    poolItem.config.lastRefreshTime = Date.now();
                    poolManager._debouncedSave(poolType);
                }
                poolManager.resetProviderRefreshStatus(poolType, this.uuid);
            }

            logger.info(`[Grok] Successfully refreshed token for ${this.config.email || this.uuid}`);
            return true;
        } catch (error) {
            logger.error('[Grok] Failed to refresh Grok credentials:', error.message);
            throw error;
        }
    }

    /**
     * 从 Grok Web 首页或用户信息接口抓取当前账户邮箱
     */
    async fetchUserProfile() {
        try {
            const response = await this._request({
                url: `${this.baseUrl}/`,
                method: 'GET',
                headers: {
                    ...this.buildHeaders(),
                    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8'
                },
                timeout: 15000
            });
            const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data || '');
            const match = text.match(/"email":"([^"]+@[^"]+)"/);
            if (match && match[1]) {
                const email = match[1];
                this.config.email = email;
                if (!this.config.customName || this.config.customName.startsWith('Imported Token')) {
                    this.config.customName = email;
                }
                return { email };
            }
        } catch (err) {
            logger.debug(`[Grok] Could not extract user profile email: ${err.message}`);
        }
        return null;
    }

    /**
     * 获取使用限制信息（返回 API 原始数据）
     */
    async getUsageLimits() {
        try {
            if (!this.config.email) {
                await this.fetchUserProfile().catch(() => {});
            }
            const response = await this._request({
                url: `${this.baseUrl}/rest/rate-limits`,
                data: { "requestKind": "DEFAULT", "modelName": "fast" },
                timeout: 30000
            });
            
            this.lastSyncAt = Date.now();
            this.config.lastHealthCheckTime = new Date().toISOString();
            
            return response.data;
        } catch (error) {
            throw error;
        }
    }

    isExpiryDateNear() {
        if (!this.lastSyncAt) return true;
        return (Date.now() - this.lastSyncAt) > (this.config.CRON_NEAR_MINUTES || 15) * 60 * 1000;
    }

    genStatsigId() {
        const randomString = (len, alpha = false) => {
            const chars = alpha ? 'abcdefghijklmnopqrstuvwxyz0123456789' : 'abcdefghijklmnopqrstuvwxyz';
            let res = '';
            for (let i = 0; i < len; i++) res += chars[Math.floor(Math.random() * chars.length)];
            return res;
        };
        const msg = Math.random() < 0.5 ? `e:TypeError: Cannot read properties of null (reading 'children['${randomString(5, true)}']')` : `e:TypeError: Cannot read properties of undefined (reading '${randomString(10)}')`;
        return Buffer.from(msg).toString('base64');
    }

    buildHeaders() {
        let ssoToken = this.token || "";
        if (ssoToken.startsWith("sso=")) ssoToken = ssoToken.substring(4);
        const cookie = ssoToken ? [`sso=${ssoToken}`, `sso-rw=${ssoToken}`] : [];
        if (this.cfClearance) cookie.push(`cf_clearance=${this.cfClearance}`);
        if (this.cfBm) cookie.push(`__cf_bm=${this.cfBm}`);

        const statsigId = this.config.GROK_STATSIG_ID || this.genStatsigId();

        return {
            'accept': '*/*',
            'accept-language': 'zh-CN,zh;q=0.9',
            'content-type': 'application/json',
            'cookie': cookie.join('; '),
            'origin': this.baseUrl,
            'priority': 'u=1, i',
            'referer': `${this.baseUrl}/`,
            'sec-ch-ua': '"Chromium";v="143", "Google Chrome";v="143", "Not/A)Brand";v="99"',
            'sec-ch-ua-full-version': '"143.0.7499.110"',
            'sec-ch-ua-full-version-list': '"Chromium";v="143.0.7499.110", "Google Chrome";v="143.0.7499.110", "Not/A)Brand";v="99.0.0.0"',
            'sec-ch-ua-mobile': '?0',
            'sec-ch-ua-platform': '"Windows"',
            'sec-ch-ua-platform-version': '"19.0.0"',
            'sec-fetch-dest': 'empty',
            'sec-fetch-mode': 'cors',
            'sec-fetch-site': 'same-origin',
            'user-agent': this.userAgent,
            'x-statsig-id': statsigId,
            'x-xai-request-id': uuidv4()
        };
    }

    /**
     * 视频生成专属请求头
     */
    buildVideoHeaders() {
        const headers = this.buildHeaders();
        const traceId = uuidv4().replace(/-/g, '');
        const parentId = uuidv4().replace(/-/g, '').substring(0, 16);

        Object.assign(headers, {
            'baggage': `sentry-environment=production,sentry-release=19b21d09e8a9dd440b9caae1bc973b88d50a73a6,sentry-public_key=b311e0f2690c81f25e2c4cf6d4f7ce1c,sentry-trace_id=${traceId},sentry-org_id=4508179396558848,sentry-transaction=%2Fc%2F%3Aslug*%3F,sentry-sampled=false`,
            'referer': `${this.baseUrl}/imagine`,
            'sentry-trace': `${traceId}-${parentId}-0`,
            'traceparent': `00-${traceId}-${parentId}-00`
        });

        return headers;
    }

    _extractPostId(text) {
        if (!text || typeof text !== 'string') return null;
        const match = text.match(/\/post\/([0-9a-fA-F-]{32,36})/) || 
                      text.match(/\/generated\/([0-9a-fA-F-]{32,36})\//) || 
                      text.match(/\/([0-9a-fA-F-]{32,36})\/generated_video/) ||
                      text.match(/\/images\/([0-9a-fA-F-]{32,36})\./); // 提取 imagine-public 图片 ID
        return match ? match[1] : null;
    }

    async createPost(mediaType, mediaUrl = null, prompt = null) {
        const payload = { mediaType };
        if (prompt && prompt.trim()) payload.prompt = prompt;
        if (mediaUrl && mediaUrl.trim()) payload.mediaUrl = mediaUrl;

        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const headers = this.buildHeaders();
            headers['referer'] = `${this.baseUrl}/imagine`;
            try {
                const response = await this._request({
                    url: `${this.baseUrl}/rest/media/post/create`,
                    headers,
                    data: payload,
                    timeout: 30000
                });
                const postId = response.data?.post?.id;
                if (postId) logger.info(`[Grok Post] Media post created: ${postId} (type=${mediaType})`);
                return postId;
            } catch (error) {
                const detail = await getNormalizedErrorResponseText(error);
                const isRetryable = isRetryableNetworkError(error) || detail.includes('utls handshake failed') || detail.includes('socket disconnected') || detail.includes('EOF');
                if (isRetryable && attempt < maxAttempts) {
                    logger.warn(`[Grok Post] Attempt ${attempt}/${maxAttempts} failed with transient network/TLS error (${detail}), retrying in 500ms...`);
                    await new Promise(r => setTimeout(r, 500));
                    continue;
                }
                logger.error(`[Grok Post] Failed to create media post: ${detail}`);
                return null;
            }
        }
        return null;
    }

    async upscaleVideo(videoUrl) {
        if (!videoUrl) return videoUrl;
        const idMatch = videoUrl.match(/\/generated\/([0-9a-fA-F-]{32,36})\//) || videoUrl.match(/\/([0-9a-fA-F-]{32,36})\/generated_video/);
        if (!idMatch) return videoUrl;
        const videoId = idMatch[1];
        
        try {
            const response = await this._request({
                url: `${this.baseUrl}/rest/media/video/upscale`,
                data: { videoId },
                timeout: 30000
            });
            return response.data?.hdMediaUrl || videoUrl;
        } catch (error) { return videoUrl; }
    }

    async createVideoShareLink(postId) {
        logger.info(`[Grok Video Link] Entering createVideoShareLink with postId: ${postId}`);
        if (!postId) return null;
        const payload = {
            "postId": postId,
            "source": "post-page",
            "platform": "web"
        };
        
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const headers = this.buildHeaders();
            headers['referer'] = `${this.baseUrl}/imagine/post/${postId}`;
            try {
                const response = await this._request({
                    url: `${this.baseUrl}/rest/media/post/create-link`,
                    headers,
                    data: payload
                });
                const shareLink = response.data?.shareLink;
                if (shareLink) {
                    // 从 shareLink 中提取 ID (通常与输入的 postId 一致)
                    const idMatch = shareLink.match(/\/post\/([0-9a-fA-F-]{36}|[0-9a-fA-F]{32})/);
                    const resourceId = idMatch ? idMatch[1] : postId;
                    
                    // 构造公开的视频资源地址
                    const resourceUrl = `https://imagine-public.x.ai/imagine-public/share-videos/${resourceId}.mp4?cache=1`;
                    
                    logger.info(`[Grok Video Link] Public resource created for post ${postId}: ${resourceUrl}`);
                    return resourceUrl;
                }
                return null;
            } catch (error) {
                const detail = await getNormalizedErrorResponseText(error);
                const isRetryable = isRetryableNetworkError(error) || detail.includes('utls handshake failed') || detail.includes('socket disconnected') || detail.includes('EOF');
                if (isRetryable && attempt < maxAttempts) {
                    logger.warn(`[Grok Video Link] Attempt ${attempt}/${maxAttempts} failed with transient network/TLS error (${detail}), retrying in 500ms...`);
                    await new Promise(r => setTimeout(r, 500));
                    continue;
                }
                logger.warn(`[Grok Video Link] Failed to create share link for ${postId}: ${detail}`);
                return null;
            }
        }
        return null;
    }

    async buildPayload(modelId, requestBody) {
        if (requestBody && Object.prototype.hasOwnProperty.call(requestBody, 'tools')) {
            delete requestBody.tools;
        }

        const rawModelId = typeof modelId === 'string' ? modelId : '';
        const normalizedModelId = normalizeGrokModelId(rawModelId);
        const mapping = this._getModelMapping(normalizedModelId);
        
        const modelLower = normalizedModelId.toLowerCase();
        const isVideoModel = modelLower.includes('video');
        const isEditModel = modelLower.includes('edit');

        if (isVideoModel) {
            return await this._buildVideoPayload(requestBody);
        }

        // --- 预处理消息和文件 (如果尚未处理) ---
        if (!requestBody._extractedImages && !requestBody._extractedFiles) {
            this._extractMessagesAndFiles(requestBody, isVideoModel);
        }

        let message = requestBody.message || "";
        let toolOverrides = requestBody.toolOverrides || {};
        let fileAttachments = requestBody.fileAttachments || [];
        let responseMetadata = requestBody.responseMetadata || {};

        const isMediaModel = modelLower.includes('imagine') || isVideoModel || isEditModel;
        const isNsfw = isGrokNsfwModel(rawModelId) || requestBody.nsfw === true || requestBody.disableNsfwFilter === true;

        const shouldEnableImage = (modelLower.includes('imagine') || modelLower.includes('edit')) && !modelLower.includes('video') || 
                                 requestBody.enableImageGeneration === true;

        const requestedN = parseInt(requestBody.n || requestBody.imageGenerationCount || (shouldEnableImage ? 1 : 0));
        const imageGenerationCount = Math.min(Math.max(1, requestedN), 2);
        const enableSideBySide = requestBody.enableSideBySide ?? requestBody.enable_side_by_side ?? (requestedN > 1);
        const returnImageBytes = requestBody.response_format === 'b64_json' || requestBody.responseFormat === 'b64_json';

        const finalToolOverrides = {
            "gmailSearch": false,
            "googleCalendarSearch": false,
            "outlookSearch": false,
            "outlookCalendarSearch": false,
            "googleDriveSearch": false,
            // ...toolOverrides
        };

        const payload = {
            "temporary": true,
            "message": message,
            "parentResponseId": requestBody.parentResponseId || undefined,
            "disableSearch": false,
            "enableImageGeneration": shouldEnableImage,
            "imageAttachments": [],
            "returnImageBytes": returnImageBytes,
            "returnRawGrokInXaiRequest": false,
            "fileAttachments": fileAttachments,
            "enableImageStreaming": shouldEnableImage,
            "imageGenerationCount": imageGenerationCount,
            "forceConcise": false,
            "toolOverrides": finalToolOverrides,
            "enableSideBySide": enableSideBySide,
            "responseMetadata": responseMetadata,
            "sendFinalMetadata": true,
            "request_metadata": {},
            "disableTextFollowUps": false,
            "disableMemory": false,
            "forceSideBySide": false,
            "isAsyncChat": false,
            "disableSelfHarmShortCircuit": false,
            "collectionIds": [],
            "disabledConnectorIds": [],
            "linkQuery": false,
            "deviceEnvInfo": { 
                "darkModeEnabled": true, 
                "devicePixelRatio": 1.75, 
                "screenWidth": 2560, 
                "screenHeight": 1440, 
                "viewportWidth": 899, 
                "viewportHeight": 726 
            }
        };

        if (mapping.modeId && mapping.name !== 'grok-3') {
            payload.modeId = mapping.modeId;
            // 对于特定的编辑/媒体模式，如果已经有了 modeId，某些情况下 modelName 可能需要调整或保持一致
        }

        if (isMediaModel && !isVideoModel) {
            payload.enable_nsfw = isNsfw;
            const aspectRatio = requestBody.aspect_ratio || requestBody.aspectRatio;
            if (aspectRatio) {
                payload.aspect_ratio = aspectRatio;
            }
        }

        // 监控钩子
        await this._executeInternalRequestHook(payload, 'grok-buildPayload');

        return payload;
    }

    /**
     * 专门构建视频生成的精简载荷
     */
    async _buildVideoPayload(requestBody) {
        const videoConfig = requestBody.videoGenModelConfig || {};
        const aspectRatio = requestBody.aspect_ratio || requestBody.aspectRatio || videoConfig.aspectRatio || "16:9";
        const videoLength = parseInt(requestBody.video_length || requestBody.videoLength || videoConfig.videoLength || 6);
        const resolutionName = requestBody.resolution_name || requestBody.resolution || videoConfig.resolutionName || "480p";
        const preset = requestBody.preset || requestBody.mode || "custom";
        
        // 1. 提取 Prompt 和参考图片 (通过复用逻辑)
        this._extractMessagesAndFiles(requestBody, true);
        let message = requestBody.message || "";
        let referenceImageUrl = null;
        let parentPostId = videoConfig.parentPostId;

        if (requestBody.messages?.length > 0) {
            const lastMsg = requestBody.messages[requestBody.messages.length - 1];
            if (Array.isArray(lastMsg.content)) {
                const imgPart = lastMsg.content.find(p => p.type === 'image_url');
                if (imgPart) referenceImageUrl = imgPart.image_url.url;
                const textPart = lastMsg.content.find(p => p.type === 'text');
                if (textPart) message = textPart.text;
            }
        }

        // 2. 视频前置准备：创建 Post 以获取 parentPostId
        if (!parentPostId && referenceImageUrl) {
            let mediaUrl = referenceImageUrl;
            if (mediaUrl.startsWith('data:') || !mediaUrl.startsWith('http')) {
                const up = await this.uploadFile(mediaUrl);
                if (up?.fileUri) mediaUrl = `https://assets.grok.com/${up.fileUri}`;
            }
            parentPostId = this._extractPostId(mediaUrl) || await this.createPost("MEDIA_POST_TYPE_VIDEO", mediaUrl);
            referenceImageUrl = mediaUrl;
        } else if (!parentPostId && message) {
            parentPostId = await this.createPost("MEDIA_POST_TYPE_VIDEO", null, message);
        }

        // 3. 处理模式标记
        let modeFlag = "";
        if (!message.includes("--mode=")) {
            if (preset === "fun") modeFlag = "--mode=extremely-crazy";
            else if (preset === "spicy") modeFlag = "--mode=extremely-spicy-or-crazy";
            else if (preset === "custom") modeFlag = "--mode=custom";
            else modeFlag = "--mode=normal";
        }

        if (referenceImageUrl && referenceImageUrl.startsWith('http')) {
            message = `${referenceImageUrl}${modeFlag ? '  ' + modeFlag : ''}`;
        } else {
            message = `${message || "Generate video"}${modeFlag ? ' ' + modeFlag : ''}`;
        }

        // 4. 构建精简载荷
        const payload = {
            "temporary": true,
            "modelName": "grok-3",
            "message": message,
            "toolOverrides": {
                "videoGen": true
            },
            "enableSideBySide": true,
            "responseMetadata": {
                "experiments": [],
                "modelConfigOverride": {
                    "modelMap": {
                        "videoGenModelConfig": {
                            "parentPostId": parentPostId || "",
                            "aspectRatio": aspectRatio,
                            "videoLength": videoLength,
                            "resolutionName": resolutionName
                        }
                    }
                }
            }
        };

        // 5. 监控钩子
        await this._executeInternalRequestHook(payload, 'grok-buildVideoPayload');

        return payload;
    }

    async _generateAndCollect(model, requestBody) {
        const stream = this.generateContentStream(model, requestBody);
        const collected = { 
            message: "", 
            responseId: "", 
            postId: "", 
            llmInfo: {}, 
            rolloutId: "", 
            modelResponse: null, 
            cardAttachment: null,
            cardAttachments: [],
            cardMap: {}, // 存储 cardId -> {title, original} 的映射
            generatedImageUrls: [], // 存储解析出的高清图片链接
            streamingImageGenerationResponse: null, 
            streamingVideoGenerationResponse: null, 
            finalVideoUrl: null, 
            finalThumbnailUrl: null 
        };
        
        // 用于去重的集合
        const seenCardIds = new Set();
        const seenImageUrls = new Set();
        
        try {
            for await (const chunk of stream) {
                const res = chunk.result;
                if (res?.usage && typeof res.usage === 'object') {
                    if (!collected.usage) collected.usage = {};
                    Object.assign(collected.usage, res.usage);
                }
                const resp = res?.response;
                if (!resp) continue;
                if (resp.usage && typeof resp.usage === 'object') {
                    if (!collected.usage) collected.usage = {};
                    Object.assign(collected.usage, resp.usage);
                }

                // 增加原始输出日志以排查多图生成问题
                if (resp.cardAttachment || resp.streamingImageGenerationResponse || resp.modelResponse?.cardAttachmentsJson) {
                    // logger.info(`[Grok Raw Output] Response chunk: ${JSON.stringify(resp)}`);
                }

                if (resp.token && !resp.isThinking && !resp.messageStepId) collected.message += resp.token;
                if (resp.responseId) collected.responseId = resp.responseId;
                if (resp.llmInfo) Object.assign(collected.llmInfo, resp.llmInfo);
                if (resp.rolloutId) collected.rolloutId = resp.rolloutId;
                if (resp._requestBaseUrl) collected._requestBaseUrl = resp._requestBaseUrl;
                if (resp._uuid) collected._uuid = resp._uuid;
                
                if (resp.modelResponse) {
                    const mr = resp.modelResponse;
                    
                    // 提取并记录 Grok 的流错误（例如：图片生成达到限制）
                    const errors = mr.streamErrors || mr.metadata?.stream_errors;
                    if (Array.isArray(errors)) {
                        for (const err of errors) {
                            if (err.message && !collected.message.includes(err.message)) {
                                logger.warn(`[Grok Stream Error] ${err.message}`);
                                collected.message += (collected.message ? "\n" : "") + `[Grok Error] ${err.message}`;
                                if (isQuotaExhaustedError(new Error(err.message))) {
                                    collected.hasQuotaExhausted = true;
                                    collected.lastQuotaErrorMessage = err.message;
                                }
                            }
                        }
                    }

                    if (!collected.modelResponse) {
                        collected.modelResponse = mr;
                    } else {
                        // 合并 modelResponse 中的消息
                        if (mr.message) collected.modelResponse.message = mr.message;
                        if (mr.metadata) {
                            const prev = collected.modelResponse.metadata || {};
                            const next = mr.metadata;
                            const merged = { ...prev, ...next };
                            if (prev.llm_info && next.llm_info && typeof prev.llm_info === 'object' && typeof next.llm_info === 'object') {
                                merged.llm_info = { ...prev.llm_info, ...next.llm_info };
                            }
                            collected.modelResponse.metadata = merged;
                        }
                        // 合并 cardAttachmentsJson (如果存在且未预过滤，但此处通常已由流预处理)
                        if (Array.isArray(mr.cardAttachmentsJson)) {
                            if (!collected.modelResponse.cardAttachmentsJson) collected.modelResponse.cardAttachmentsJson = [];
                            for (const raw of mr.cardAttachmentsJson) {
                                try {
                                    const parsed = JSON.parse(raw);
                                    if (parsed.id && !seenCardIds.has(parsed.id)) {
                                        collected.modelResponse.cardAttachmentsJson.push(raw);
                                        seenCardIds.add(parsed.id);
                                    }
                                } catch(e) { collected.modelResponse.cardAttachmentsJson.push(raw); }
                            }
                        }
                    }

                    // 使用 generateContentStream 预先提取出的图片信息
                    if (Array.isArray(mr.generatedImageUrls)) {
                        for (const url of mr.generatedImageUrls) {
                            if (!seenImageUrls.has(url)) {
                                collected.generatedImageUrls.push(url);
                                seenImageUrls.add(url);
                            }
                        }
                    }
                    if (mr._cardIdMap) {
                        Object.assign(collected.cardMap, mr._cardIdMap);
                    }
                }

                if (resp.cardAttachment) {
                    try {
                        const parsed = typeof resp.cardAttachment.jsonData === 'string' ? JSON.parse(resp.cardAttachment.jsonData) : resp.cardAttachment.jsonData;
                        const id = parsed?.id;
                        
                        collected.cardAttachment = resp.cardAttachment;
                        
                        if (!id || !seenCardIds.has(id)) {
                            collected.cardAttachments.push(resp.cardAttachment);
                            if (id) seenCardIds.add(id);
                        }
                        
                        // resp.cardAttachment 中的图片不再单独提取，避免重复或中间状态干扰 (已在 generateContentStream 中预处理)
                    } catch(e) {
                        collected.cardAttachment = resp.cardAttachment;
                        collected.cardAttachments.push(resp.cardAttachment);
                    }
                }

                if (resp.streamingImageGenerationResponse) {
                    collected.streamingImageGenerationResponse = resp.streamingImageGenerationResponse;
                }
                if (resp.streamingVideoGenerationResponse) {
                    collected.streamingVideoGenerationResponse = resp.streamingVideoGenerationResponse;
                    // 同时检查 videoPostId, postId 和 videoId
                    const videoId = resp.streamingVideoGenerationResponse.videoPostId || 
                                  resp.streamingVideoGenerationResponse.postId || 
                                  resp.streamingVideoGenerationResponse.videoId;
                    if (videoId) collected.postId = videoId;

                    if (resp.streamingVideoGenerationResponse.progress === 100 && resp.streamingVideoGenerationResponse.videoUrl) {
                        collected.finalVideoUrl = resp.streamingVideoGenerationResponse.videoUrl;
                        collected.finalThumbnailUrl = resp.streamingVideoGenerationResponse.thumbnailImageUrl;
                    }
                }
            }
        } catch (error) {
            if (isGrokClientAbort(error)) {
                error.isClientAbort = true;
                error.skipErrorCount = true;
                throw error;
            }
            // 如果已经采集到了图片或视频，则不抛出异常，而是返回已有的结果
            if (collected.cardAttachments.length > 0 || collected.generatedImageUrls.length > 0 || collected.finalVideoUrl) {
                logger.warn(`[Grok] Error during collection, but partial results exist. Returning what we have: ${error.message}`);
                attachGrokUsageEstimatePayload(collected, requestBody);
                return collected;
            }
            throw error;
        }
        attachGrokUsageEstimatePayload(collected, requestBody);
        return collected;
    }

    _mergeCollectedResults(results) {
        if (!results || results.length === 0) return null;
        const collected = results[0];
        if (results.length === 1) return collected;

        const seenCardIds = new Set();
        const seenImageUrls = new Set();

        const track = (res) => {
            if (res.cardAttachments) {
                for (const att of res.cardAttachments) {
                    try {
                        const parsed = typeof att.jsonData === 'string' ? JSON.parse(att.jsonData) : att.jsonData;
                        if (parsed?.id) seenCardIds.add(parsed.id);
                    } catch (e) {}
                }
            }
            if (res.generatedImageUrls) {
                for (const url of res.generatedImageUrls) seenImageUrls.add(url);
            }
        };

        track(collected);

        for (let i = 1; i < results.length; i++) {
            const res = results[i];
            if (res.message) collected.message += "\n" + res.message;
            
            if (res.cardAttachments) {
                for (const att of res.cardAttachments) {
                    try {
                        const parsed = typeof att.jsonData === 'string' ? JSON.parse(att.jsonData) : att.jsonData;
                        const id = parsed?.id;
                        if (!id || !seenCardIds.has(id)) {
                            collected.cardAttachments.push(att);
                            if (id) seenCardIds.add(id);
                        }
                    } catch (e) { collected.cardAttachments.push(att); }
                }
            }
            
            if (res.generatedImageUrls) {
                for (const url of res.generatedImageUrls) {
                    if (!seenImageUrls.has(url)) {
                        collected.generatedImageUrls.push(url);
                        seenImageUrls.add(url);
                    }
                }
            }

            if (res.cardMap) Object.assign(collected.cardMap, res.cardMap);

            if (res.modelResponse?.cardAttachmentsJson) {
                if (!collected.modelResponse) collected.modelResponse = { cardAttachmentsJson: [] };
                if (!collected.modelResponse.cardAttachmentsJson) collected.modelResponse.cardAttachmentsJson = [];
                for (const raw of res.modelResponse.cardAttachmentsJson) {
                    try {
                        const parsed = JSON.parse(raw);
                        const id = parsed?.id;
                        if (!id || !seenCardIds.has(id)) {
                            collected.modelResponse.cardAttachmentsJson.push(raw);
                            if (id) seenCardIds.add(id);
                        }
                    } catch (e) { collected.modelResponse.cardAttachmentsJson.push(raw); }
                }
            }
        }
        return collected;
    }

    async generateContent(model, requestBody) {
        if (requestBody._monitorRequestId) { 
            this.config._monitorRequestId = requestBody._monitorRequestId; 
            delete requestBody._monitorRequestId; 
        }
        
        logger.info(`[Grok] Starting generateContent (unified processing)`);
        
        const n = parseInt(requestBody.n || 1);
        const normalizedModel = normalizeGrokModelId(model);
        const modelLower = normalizedModel.toLowerCase();
        const isImagine = (modelLower.includes('imagine') || modelLower.includes('edit')) && !modelLower.includes('video');
        const isPro = isGrokProModel(normalizedModel);
        const hasImageInputs = this._hasImageAttachmentInputs(requestBody);
        // 识别优先使用 WS 的模型 (仅限纯文生图；携带参考图片的图生图请求必须走 app_chat 上传附件链路)
        const isWSPreferred = isImagine && !hasImageInputs && !modelLower.includes('video') && !modelLower.includes('edit') && !modelLower.includes('lite') && !modelLower.includes('fast');
        
        let wsAttempted = false;
        let collected;
        try {
            // 如果是优先 WS 的模型且未显式跳过，尝试直接走 WS 逻辑
            if (isWSPreferred && !requestBody._skipWs) {
                wsAttempted = true;
                try {
                    if (n <= 2) {
                        return await this._generateAndCollectWS(model, requestBody);
                    } else {
                        logger.info(`[Grok WS] Multi-image request detected (n=${n}), splitting into multiple tasks`);
                        const perCall = 2;
                        const callsNeeded = Math.ceil(n / perCall);
                        const tasks = [];
                        for (let i = 0; i < callsNeeded; i++) {
                            const count = Math.min(perCall, n - i * perCall);
                            const subRequestBody = { ...requestBody, n: count };
                            tasks.push(this._generateAndCollectWS(model, subRequestBody));
                        }
                        const results = await Promise.all(tasks);
                        return this._mergeCollectedResults(results);
                    }
                } catch (wsError) {
                    if (isGrokClientAbort(wsError)) {
                        wsError.isClientAbort = true;
                        wsError.skipErrorCount = true;
                        throw wsError;
                    }
                    await this.classifyApiError(wsError, 'ws');
                    if (wsError.isQuotaExhausted || isQuotaExhaustedError(wsError)) {
                        logger.warn(`[Grok] Initial WS generation failed due to quota exhaustion; escalating to switch credentials: ${wsError.message}`);
                        throw wsError;
                    }
                    logger.warn(`[Grok] Initial WS generation failed, falling back to app_chat once: ${wsError.message}`);
                    // 标记 _skipWs: true 传给后续的 app_chat，防止在流内部及失败时重复进入 WS
                }
            }

            const chatRequestBody = wsAttempted ? { ...requestBody, _skipWs: true } : requestBody;

            if (n <= 2 || !isImagine) {
                // 单次请求处理
                collected = await this._generateAndCollect(model, chatRequestBody);
            } else {
                // 处理 n > 2 的情况，分批并发请求
                logger.info(`[Grok] Multi-image request detected (n=${n}), splitting into multiple tasks`);
                const perCall = 2;
                const callsNeeded = Math.ceil(n / perCall);
                const tasks = [];
                
                for (let i = 0; i < callsNeeded; i++) {
                    const count = Math.min(perCall, n - i * perCall);
                    const subRequestBody = { ...chatRequestBody, n: count };
                    tasks.push(this._generateAndCollect(model, subRequestBody));
                }
                
                const results = await Promise.all(tasks);
                collected = this._mergeCollectedResults(results);
            }
        } catch (error) {
            if (isGrokClientAbort(error)) {
                error.isClientAbort = true;
                error.skipErrorCount = true;
                throw error;
            }
            // 只有此前从未尝试过 WS 的图片请求，才在 app_chat 失败后尝试一次 ws_imagine 兜底（彻底切断 WS 循环）
            if (isImagine && !hasImageInputs && !modelLower.includes('video') && !wsAttempted && !requestBody._skipWs) {
                logger.warn(`[Grok] app_chat image generation failed, trying ws_imagine fallback: ${error.message}`);
                try {
                    return await this._generateAndCollectWS(model, requestBody);
                } catch (wsError) {
                    logger.error(`[Grok] ws_imagine fallback also failed: ${wsError.message}`);
                    throw error; // 抛出原始错误
                }
            }
            throw error;
        }

        if (collected && collected.hasQuotaExhausted && (!collected.cardAttachments || collected.cardAttachments.length === 0) && (!collected.generatedImageUrls || collected.generatedImageUrls.length === 0)) {
            const quotaErr = new Error(collected.lastQuotaErrorMessage || 'Grok media generation quota exhausted');
            quotaErr.status = 402;
            quotaErr.statusCode = 402;
            quotaErr.code = 402;
            quotaErr.isQuotaExhausted = true;
            quotaErr.shouldSwitchCredential = true;
            throw quotaErr;
        }

        logger.info(`[Grok] Finalizing collection. model: ${model}, respId: ${collected.responseId}, videoPostId: ${collected.postId}`);
        
        // 1. 仅针对视频进行 postId 提取和分享链接创建
        const isVideo = !!(collected.finalVideoUrl || collected.streamingVideoGenerationResponse || model.toLowerCase().includes('video'));
        logger.info(`[Grok Decision] isVideo detected: ${isVideo}. (finalUrl: ${!!collected.finalVideoUrl}, streamResp: ${!!collected.streamingVideoGenerationResponse}, modelIncludeVideo: ${model.toLowerCase().includes('video')})`);
        
        if (isVideo && !collected.postId) {
            if (collected.finalVideoUrl) {
                collected.postId = this._extractPostId(collected.finalVideoUrl);
                logger.info(`[Grok Decision] PostId extracted from finalVideoUrl: ${collected.postId}`);
            }
            if (!collected.postId && collected.message) {
                collected.postId = this._extractPostId(collected.message);
                logger.info(`[Grok Decision] PostId extracted from message text: ${collected.postId}`);
            }
        }

        // 2. 仅在确实是视频且有 postId 时，处理视频分享链接 (createVideoShareLink)
        if (isVideo && collected.postId) {
            logger.info(`[Grok Decision] Calling createVideoShareLink...`);
            const shareUrl = await this.createVideoShareLink(collected.postId);
            if (shareUrl) {
                logger.info(`[Grok Video Result] ShareUrl created: ${shareUrl}. Replacing links...`);
                if (collected.finalVideoUrl) collected.finalVideoUrl = shareUrl;
                if (collected.streamingVideoGenerationResponse) collected.streamingVideoGenerationResponse.videoUrl = shareUrl;
                
                if (collected.message) {
                    const grokLinkRegex = /https?:\/\/grok\.com\/imagine\/post\/([0-9a-fA-F-]{32,36})/g;
                    collected.message = collected.message.replace(grokLinkRegex, shareUrl);
                }
            } else {
                logger.warn(`[Grok Video Result] createVideoShareLink returned NULL for ${collected.postId}`);
            }
        } else if (isVideo) {
            logger.warn(`[Grok Video Skip] isVideo is TRUE but NO postId found to create share link.`);
        }

        attachGrokUsageEstimatePayload(collected, requestBody);
        return collected;
    }

    /**
     * WebSocket 方式生成图片 (Fallback / Direct)
     */
    async _generateAndCollectWS(model, requestBody) {
        const n = parseInt(requestBody.n || 1);
        // 提取 prompt
        let prompt = requestBody.message || requestBody.videoGenPrompt;
        if (!prompt && requestBody.messages?.length > 0) {
            const lastMsg = requestBody.messages[requestBody.messages.length - 1];
            prompt = typeof lastMsg.content === 'string' ? lastMsg.content : (lastMsg.content?.find(p => p.type === 'text')?.text || "");
        }
        prompt = prompt || "A beautiful image";

        const aspectRatio = requestBody.aspect_ratio || requestBody.aspectRatio || "1:1";
        const enableNsfw = requestBody.nsfw !== false;
        const isPro = isGrokProModel(model) || requestBody.pro === true || requestBody.enable_pro === true;
        const enableSideBySide = requestBody.enable_side_by_side ?? requestBody.enableSideBySide ?? (n > 1);
        
        logger.info(`[Grok WS] Starting image generation for: ${prompt.substring(0, 50)}... (pro=${isPro}, n=${n}, sideBySide=${enableSideBySide})`);
        
        const wsService = new ImagineWebSocketService(this.config);
        const stream = wsService.stream(this.token, prompt, aspectRatio, n, enableNsfw, isPro, { enableSideBySide });
        
        const collected = { 
            message: "", 
            responseId: `ws-${uuidv4()}`, 
            postId: "", 
            llmInfo: { modelHash: isPro ? "ws-imagine-2.0" : "ws-imagine" }, 
            rolloutId: "", 
            _uuid: this.uuid,
            _requestBaseUrl: this.config.requestBaseUrl,
            modelResponse: { cardAttachmentsJson: [] }, 
            cardAttachments: [] 
        };
        
        let imagesCollected = 0;
        const incompleteImages = new Map(); // 仅用于日志诊断，绝不将 <100% 半成品救回为成品

        const formatBlobDataUri = (blob = '') => {
            if (!blob || typeof blob !== 'string') return '';
            if (blob.startsWith('data:')) return blob;
            const mime = blob.startsWith('/9j/')
                ? 'image/jpeg'
                : (blob.startsWith('UklGR') ? 'image/webp' : 'image/png');
            return `data:${mime};base64,${blob}`;
        };

        const addImgToCollected = async (item) => {
            const imageUrl = item.url || formatBlobDataUri(item.blob);
            
            // 处理 imagine-public 图片：仅在显式声明需要分享链接时才创建媒体发布（Post），避免污染主页及多余等待
            let shareLink = null;
            const shouldCreatePost = requestBody.createShareLink === true || requestBody.shareLink === true;
            if (shouldCreatePost && imageUrl.includes('imagine-public.x.ai')) {
                const postId = await this.createPost('IMAGE', imageUrl, prompt);
                if (postId) {
                    shareLink = await this.createVideoShareLink(postId);
                    collected.postId = postId;
                }
            }
            
            const cardData = {
                id: item.id || item.image_id || item.job_id || uuidv4(),
                image: {
                    original: imageUrl,
                    title: "Generated Image",
                    shareLink: shareLink,
                    blob: item.blob || null
                }
            };
            const jsonStr = JSON.stringify(cardData);
            collected.cardAttachments.push({ jsonData: jsonStr });
            collected.modelResponse.cardAttachmentsJson.push(jsonStr);
            imagesCollected++;
            logger.info(`[Grok WS] Collected image: ${cardData.id} (progress: ${item.percentage_complete}%)`);
        };

        const summarizeWsItemForLog = (rawItem) => {
            if (!rawItem || typeof rawItem !== 'object') return rawItem;
            if (!rawItem.blob && !rawItem.b64_json) return rawItem;
            const clone = { ...rawItem };
            if (typeof clone.blob === 'string') {
                clone.blob = `<base64 len=${clone.blob.length}>`;
            }
            if (typeof clone.b64_json === 'string') {
                clone.b64_json = `<base64 len=${clone.b64_json.length}>`;
            }
            return clone;
        };

        for await (const item of stream) {
            if (item.type === 'error') {
                logger.warn(`[Grok WS Raw] Error item: ${JSON.stringify(summarizeWsItemForLog(item))}`);
            } else if (item.type === 'image' && logger.shouldLog('debug')) {
                logger.debug(`[Grok WS Raw] Image item: ${JSON.stringify(summarizeWsItemForLog(item))}`);
            }

            if (item.type === 'error') {
                const errorMsg = item.err_msg || item.error || 'WebSocket generation failed';
                const isRateLimit = item.err_code === 'rate_limit_exceeded' || String(errorMsg).toLowerCase().includes('rate limit');
                const isQuotaExhausted = item.err_code === 'usage_pool_exhausted' ||
                    String(errorMsg).toLowerCase().includes('usage limit') ||
                    String(errorMsg).toLowerCase().includes('credits') ||
                    String(errorMsg).toLowerCase().includes('quota');
                
                // 绝不将 <100% 扩散中间帧当作成品救回，避免向上游返回模糊半成品并掩盖真实失败
                if (imagesCollected === 0 && incompleteImages.size > 0) {
                    const progresses = Array.from(incompleteImages.values()).map((img) => `${img.percentage_complete ?? 0}%`).join(',');
                    logger.warn(`[Grok WS] Discarding ${incompleteImages.size} incomplete intermediate image(s) (${progresses}) on error: ${errorMsg}`);
                }

                if (imagesCollected > 0) {
                    logger.warn(`[Grok WS] Error after collecting ${imagesCollected} final images: ${errorMsg}. Returning completed results.`);
                    collected.message += (collected.message ? "\n" : "") + `[Grok Error] ${errorMsg}`;
                    break;
                }
                const err = new Error(errorMsg);
                if (isRateLimit) {
                    err.status = 429;
                    err.statusCode = 429;
                    err.code = 429;
                    err.isRateLimit = true;
                    err.shouldSwitchCredential = true;
                } else if (isQuotaExhausted) {
                    err.status = 402;
                    err.statusCode = 402;
                    err.code = 402;
                    err.err_code = item.err_code || 'usage_pool_exhausted';
                    err.isQuotaExhausted = true;
                    err.shouldSwitchCredential = true;
                }
                throw err;
            }

            if (item.type === 'image') {
                // 如果是包含 part-0 的分块图片资源，则直接过滤不处理
                if (this._isPart0(item.url)) continue;

                const imgId = item.id || item.image_id || item.job_id || uuidv4();
                const hasMedia = item.url || item.blob;
                const isFinal = item.percentage_complete === 100 || item.stage === 'final';

                if (hasMedia && isFinal) {
                    incompleteImages.delete(imgId);
                    await addImgToCollected(item);
                    if (imagesCollected >= n) {
                        logger.info(`[Grok WS] Collected requested ${imagesCollected}/${n} image(s). Concluding stream early.`);
                        break;
                    }
                } else if (hasMedia) {
                    incompleteImages.set(imgId, item);
                }
            }
        }
        
        if (imagesCollected === 0 && incompleteImages.size > 0) {
            const progresses = Array.from(incompleteImages.values()).map((img) => `${img.percentage_complete ?? 0}%`).join(',');
            logger.warn(`[Grok WS] Stream ended without final image; discarding ${incompleteImages.size} incomplete intermediate image(s) (${progresses}).`);
        }
        
        if (collected.cardAttachments.length === 0) {
            throw new Error("WebSocket generation returned no final images");
        }

        attachGrokUsageEstimatePayload(collected, requestBody);
        return collected;
    }

    /**
     * WebSocket 方式流式生成图片 (Fallback / Direct)
     */
    async * _generateContentStreamWS(model, requestBody) {
        const n = parseInt(requestBody.n || 1);
        let prompt = requestBody.message || requestBody.videoGenPrompt;
        if (!prompt && requestBody.messages?.length > 0) {
            const lastMsg = requestBody.messages[requestBody.messages.length - 1];
            prompt = typeof lastMsg.content === 'string' ? lastMsg.content : (lastMsg.content?.find(p => p.type === 'text')?.text || "");
        }
        prompt = prompt || "A beautiful image";

        const aspectRatio = requestBody.aspect_ratio || requestBody.aspectRatio || "1:1";
        const enableNsfw = requestBody.nsfw !== false;
        const isPro = isGrokProModel(model) || requestBody.pro === true || requestBody.enable_pro === true;
        const enableSideBySide = requestBody.enable_side_by_side ?? requestBody.enableSideBySide ?? (n > 1);

        logger.info(`[Grok WS Stream] Starting stream image generation for: ${prompt.substring(0, 50)}... (pro=${isPro}, n=${n}, sideBySide=${enableSideBySide})`);

        const wsService = new ImagineWebSocketService(this.config);
        const stream = wsService.stream(this.token, prompt, aspectRatio, n, enableNsfw, isPro, { enableSideBySide });
        
        const responseId = `ws-${uuidv4()}`;

        let imagesYielded = 0;
        for await (const item of stream) {
            // 增加 WS 流式原始输出日志
            if (item.type === 'image' || item.type === 'error') {
                // logger.info(`[Grok WS Stream Raw] Item: ${JSON.stringify(item)}`);
            }

            if (item.type === 'error') {
                const errorMsg = item.err_msg || item.error || 'WebSocket generation failed';
                const isRateLimit = item.err_code === 'rate_limit_exceeded' || String(errorMsg).toLowerCase().includes('rate limit');
                const isQuotaExhausted = item.err_code === 'usage_pool_exhausted' ||
                    String(errorMsg).toLowerCase().includes('usage limit') ||
                    String(errorMsg).toLowerCase().includes('credits') ||
                    String(errorMsg).toLowerCase().includes('quota');
                if (imagesYielded > 0) {
                    logger.warn(`[Grok WS] Error after yielding ${imagesYielded} images: ${errorMsg}. Ending stream gracefully.`);
                    yield {
                        result: {
                            response: {
                                responseId,
                                token: `\n\n[Grok Error] ${errorMsg}`
                            }
                        }
                    };
                    break;
                }
                const err = new Error(errorMsg);
                if (isRateLimit) {
                    err.status = 429;
                    err.statusCode = 429;
                    err.code = 429;
                    err.isRateLimit = true;
                    err.shouldSwitchCredential = true;
                } else if (isQuotaExhausted) {
                    err.status = 402;
                    err.statusCode = 402;
                    err.code = 402;
                    err.err_code = item.err_code || 'usage_pool_exhausted';
                    err.isQuotaExhausted = true;
                    err.shouldSwitchCredential = true;
                }
                throw err;
            }
            if (item.type === 'image') {
                // 如果是包含 part-0 的分块图片资源，则直接过滤不处理
                if (this._isPart0(item.url)) continue;

                yield {
                    result: {
                        response: {
                            responseId,
                            streamingImageGenerationResponse: {
                                imageIndex: 0,
                                progress: item.percentage_complete || (item.stage === 'final' ? 100 : (item.stage === 'medium' ? 50 : 10))
                            }
                        }
                    }
                };
                
                // 只有最终阶段且有媒体数据时，才输出图片
                const hasMedia = item.url || item.blob;
                const isFinal = item.percentage_complete === 100 || item.stage === 'final';
                
                if (hasMedia && isFinal) {
                    // 优先从 url 字段获取链接，如果不存在则使用 blob 降级
                    const imageUrl = item.url || ((item.blob && !item.blob.startsWith('data:')) ? `data:image/png;base64,${item.blob}` : item.blob);
                    
                    // 处理 imagine-public 图片：仅在显式声明需要分享链接时才创建媒体发布（Post），避免污染主页及多余等待
                    let shareLink = null;
                    const shouldCreatePost = requestBody.createShareLink === true || requestBody.shareLink === true;
                    if (shouldCreatePost && imageUrl.includes('imagine-public.x.ai')) {
                        const postId = await this.createPost('IMAGE', imageUrl, prompt);
                        if (postId) {
                            shareLink = await this.createVideoShareLink(postId);
                        }
                    }

                    const cardData = {
                        id: item.id || item.image_id || uuidv4(),
                        image: {
                            original: imageUrl,
                            title: "Generated Image",
                            shareLink: shareLink,
                            blob: item.blob || null
                        }
                    };
                    yield {
                        result: {
                            response: {
                                responseId,
                                cardAttachment: {
                                    jsonData: JSON.stringify(cardData)
                                }
                            }
                        }
                    };
                    imagesYielded++;
                    if (imagesYielded >= n) {
                        logger.info(`[Grok WS Stream] Yielded requested ${imagesYielded}/${n} image(s). Concluding stream early.`);
                        break;
                    }
                }
            }
        }
        const doneResult = { response: { isDone: true, responseId } };
        attachGrokUsageEstimatePayload(doneResult, requestBody);
        yield { result: doneResult };
    }

    async uploadFile(fileInput) {
        let b64 = "", mime = "application/octet-stream";
        if (fileInput.startsWith("data:")) {
            const match = fileInput.match(/^data:([^;]+);base64,(.*)$/);
            if (match) { mime = match[1]; b64 = match[2]; }
        }
        if (!b64) return null;
        
        try {
            const response = await this._request({
                url: `${this.baseUrl}/rest/app-chat/upload-file`,
                data: { fileName: `file.${mime.split("/")[1] || "bin"}`, fileMimeType: mime, content: b64 },
                timeout: 30000
            });
            return response.data;
        } catch (error) { return null; }
    }

    async * generateContentStream(model, requestBody, retryCount = 0) {
        const maxRetries = this.getMaxRequestRetries();
        const baseDelay = this.config.REQUEST_BASE_DELAY || 1000;
        let hasYieldedData = false;

        if (this.converter) {
            if (this.uuid) this.converter.setUuid(this.uuid);
            if (requestBody._requestBaseUrl) this.converter.setRequestBaseUrl(requestBody._requestBaseUrl);
        }

        if (requestBody._monitorRequestId) { this.config._monitorRequestId = requestBody._monitorRequestId; delete requestBody._monitorRequestId; }
        const reqBaseUrl = requestBody._requestBaseUrl;
        if (requestBody._requestBaseUrl) delete requestBody._requestBaseUrl;

        if (this.isExpiryDateNear() && getProviderPoolManager() && this.uuid) {
            getProviderPoolManager().markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.GROK_WEB, { uuid: this.uuid });
        }

        const rawModel = typeof model === 'string' ? model : '';
        const normalizedModel = normalizeGrokModelId(rawModel);
        const modelLower = normalizedModel.toLowerCase();
        const isImagine = (modelLower.includes('imagine') || modelLower.includes('edit')) && !modelLower.includes('video');
        const isPro = isGrokProModel(normalizedModel);
        const isNsfw = isGrokNsfwModel(rawModel) || requestBody.nsfw === true || requestBody.disableNsfwFilter === true;
        if (isNsfw) await this.setupNsfw();

        // 提前提取图片和消息，确保上传逻辑与 WS 分流判断能获取到图片
        this._extractMessagesAndFiles(requestBody, modelLower.includes('video'));
        const hasImageInputs = this._hasImageAttachmentInputs(requestBody);
        // 识别优先使用 WS 的模型 (仅限纯文生图；携带参考图片的图生图请求必须走 app_chat 上传附件链路)
        const isWSPreferred = isImagine && !hasImageInputs && !modelLower.includes('video') && !modelLower.includes('edit') && !modelLower.includes('lite') && !modelLower.includes('fast');

        // 如果是优先 WS 的模型且未显式跳过，直接走 WS 流逻辑
        if (isWSPreferred && retryCount === 0 && !requestBody._skipWs) {
            try {
                yield* this._generateContentStreamWS(model, requestBody);
                return;
            } catch (wsError) {
                if (isGrokClientAbort(wsError)) {
                    wsError.isClientAbort = true;
                    wsError.skipErrorCount = true;
                    throw wsError;
                }
                logger.warn(`[Grok] Initial WS stream failed, falling back to app_chat once: ${wsError.message}`);
                requestBody._skipWs = true;
                // 失败后继续向下执行传统的 app_chat 逻辑
            }
        }

        let fileAttachments = requestBody.fileAttachments || [];
        const toUpload = [...(requestBody._extractedImages || []), ...(requestBody._extractedFiles || [])];
        if (toUpload.length > 0) {
            for (const data of toUpload) {
                const res = await this.uploadFile(data);
                if (res?.fileMetadataId) fileAttachments.push(res.fileMetadataId);
            }
            requestBody.fileAttachments = fileAttachments;
        }

        const payload = await this.buildPayload(model, requestBody);
        
        let url = this.chatApi;
        if (requestBody.conversationId) {
            url = `${this.baseUrl}/rest/app-chat/conversations/${requestBody.conversationId}/responses`;
        }

        const isVideo = modelLower.includes('video');
        const headers = isVideo ? this.buildVideoHeaders() : this.buildHeaders();

        const upstreamAbortSignal = requestContext.get('upstreamAbortSignal') || null;
        if (upstreamAbortSignal?.aborted) {
            const abortErr = new Error('Grok app_chat stream aborted by client disconnect');
            abortErr.code = 'ECONNABORTED';
            abortErr.isClientAbort = true;
            abortErr.skipErrorCount = true;
            throw abortErr;
        }

        const configuredIdleTimeoutMs = Number(this.config.GROK_STREAM_IDLE_TIMEOUT_MS);
        const streamIdleTimeoutMs = Number.isFinite(configuredIdleTimeoutMs) && configuredIdleTimeoutMs > 0
            ? configuredIdleTimeoutMs
            : DEFAULT_GROK_STREAM_IDLE_TIMEOUT_MS;
        const configuredTotalTimeoutMs = Number(this.config.GROK_APP_CHAT_TIMEOUT_MS);
        const appChatTimeoutMs = Number.isFinite(configuredTotalTimeoutMs) && configuredTotalTimeoutMs > 0
            ? configuredTotalTimeoutMs
            : Math.max(DEFAULT_GROK_APP_CHAT_TIMEOUT_MS, streamIdleTimeoutMs);

        const reqAbortController = new AbortController();
        let didTotalTimeout = false;
        let didIdleTimeout = false;
        const onUpstreamAbort = () => {
            if (!reqAbortController.signal.aborted) {
                reqAbortController.abort(upstreamAbortSignal?.reason || new Error('Client disconnected prematurely'));
            }
        };
        if (upstreamAbortSignal) {
            upstreamAbortSignal.addEventListener('abort', onUpstreamAbort, { once: true });
        }
        const totalTimeoutTimer = setTimeout(() => {
            didTotalTimeout = true;
            if (!reqAbortController.signal.aborted) {
                const err = new Error(`Grok app_chat total timeout after ${appChatTimeoutMs}ms`);
                err.code = 'ETIMEDOUT';
                reqAbortController.abort(err);
            }
        }, appChatTimeoutMs);
        totalTimeoutTimer.unref?.();

        try {
            const response = await this._request({
                method: 'post',
                url,
                headers,
                data: payload,
                responseType: 'stream',
                timeout: appChatTimeoutMs,
                signal: reqAbortController.signal,
                maxRedirects: 0
            });
            const fallbackResponseId = uuidv4();
            let lastResponseId = fallbackResponseId;
            let grokStreamUsagePayloadAttached = false;

            const lineStream = iterateStreamLinesWithTimeout(response.data, {
                idleTimeoutMs: streamIdleTimeoutMs,
                signal: upstreamAbortSignal,
                onIdleTimeout: (err) => {
                    didIdleTimeout = true;
                    if (!reqAbortController.signal.aborted) {
                        reqAbortController.abort(err);
                    }
                }
            });

            for await (const line of lineStream) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith(':')) continue;
                let dataStr = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
                if (dataStr === '[DONE]') break;
                try {
                    const json = JSON.parse(dataStr);
                    if (json.result?.response) {
                        if (requestBody && !grokStreamUsagePayloadAttached) {
                            attachGrokUsageEstimatePayload(json.result, requestBody);
                            grokStreamUsagePayloadAttached = true;
                        }
                        const resp = json.result.response;
                        if (!resp.responseId) {
                            resp.responseId = lastResponseId;
                        }
                        resp._requestBaseUrl = reqBaseUrl;
                        resp._uuid = this.uuid;

                        // --- 预处理与中心化过滤 ---
                        
                        // 0. 处理思考内容过滤 (根据指令：不要返回思考内容)
                        if (resp.isThinking || resp.messageStepId) {
                            // 清空 token 以抑制思考输出
                            resp.token = "";
                            // 标记为非思考，防止 converter 产生 <think> 标签或 reasoning_content
                            resp.isThinking = false;
                            delete resp.messageStepId;
                        }
                        
                        // 1. 处理 cardAttachment (根据最新指令，若是图片则不处理)
                        if (resp.cardAttachment) {
                            try {
                                const parsed = typeof resp.cardAttachment.jsonData === 'string' ? JSON.parse(resp.cardAttachment.jsonData) : resp.cardAttachment.jsonData;
                                const url = parsed?.image_chunk?.imageUrl || parsed?.image?.original;
                                if (url) {
                                    // 只要包含图片资源，直接从流中删除该卡片 (指令：resp.cardAttachment 中的图片都不处理)
                                    delete resp.cardAttachment;
                                }
                            } catch (e) {}
                        }

                        // 2. 处理 modelResponse.cardAttachmentsJson (核心图片源)
                        if (Array.isArray(resp.modelResponse?.cardAttachmentsJson)) {
                            const extractedUrls = [];
                            const cardIdMap = {};

                            resp.modelResponse.cardAttachmentsJson = resp.modelResponse.cardAttachmentsJson.filter(raw => {
                                try {
                                    const parsed = JSON.parse(raw);
                                    const url = parsed?.image_chunk?.imageUrl || parsed?.image?.original;
                                    
                                    // 过滤：如果是 part-0 分块资源，直接丢弃
                                    if (this._isPart0(url)) return false;
                                    
                                    // 提取：如果是完成的图片，记录其 URL 和 元数据
                                    if (url && (parsed.image_chunk?.progress === 100 || parsed.image?.original)) {
                                        const fullUrl = this._normalizeImageUrl(url);
                                        extractedUrls.push(fullUrl);
                                        if (parsed.id) {
                                            cardIdMap[parsed.id] = {
                                                title: parsed.image_chunk?.imageTitle || parsed.image?.title || "image",
                                                original: fullUrl
                                            };
                                        }
                                    }
                                    return true;
                                } catch (e) { return true; }
                            });
                            
                            // 将提取出的扁平化数据注入响应块，供后续 converter 和 collector 直接使用，避免二次解析
                            if (extractedUrls.length > 0) {
                                resp.modelResponse.generatedImageUrls = (resp.modelResponse.generatedImageUrls || []).concat(extractedUrls);
                                resp.modelResponse._cardIdMap = cardIdMap; // 内部临时字段
                            }
                        }

                        if (resp.responseId) lastResponseId = resp.responseId;
                        if (resp.streamingImageGenerationResponse) {
                            // 图片生成进度通过流透传，暂无额外处理
                        }
                        if (resp.streamingVideoGenerationResponse) {
                            const vid = resp.streamingVideoGenerationResponse;
                            if (vid.progress === 100 && vid.videoUrl && (requestBody.videoGenModelConfig?.resolutionName === "720p")) {
                                const hdUrl = await this.upscaleVideo(vid.videoUrl);
                                if (hdUrl) vid.videoUrl = hdUrl;
                            }
                        }
                    }
                    hasYieldedData = true;
                    if (process.env.GROK_LOG_LAST_CHUNK === '1' || /^true$/i.test(process.env.GROK_LOG_LAST_CHUNK || '')) {
                        this._grokLastStreamJsonForDebug = json;
                    }
                    yield json;
                } catch (e) {}
            }
            if (upstreamAbortSignal?.aborted) {
                const abortErr = new Error('Grok app_chat stream aborted by client disconnect');
                abortErr.code = 'ECONNABORTED';
                abortErr.isClientAbort = true;
                abortErr.skipErrorCount = true;
                throw abortErr;
            }
            if (didTotalTimeout) {
                const timeoutErr = new Error(`Grok app_chat total timeout after ${appChatTimeoutMs}ms`);
                timeoutErr.code = 'ETIMEDOUT';
                timeoutErr.status = 408;
                timeoutErr.statusCode = 408;
                throw timeoutErr;
            }
            if ((process.env.GROK_LOG_LAST_CHUNK === '1' || /^true$/i.test(process.env.GROK_LOG_LAST_CHUNK || '')) && this._grokLastStreamJsonForDebug) {
                try {
                    const s = JSON.stringify(this._grokLastStreamJsonForDebug);
                    logger.info(`[Grok] Last SSE chunk before synthetic isDone (truncated 4000): ${s.slice(0, 4000)}`);
                } catch (err) {
                    logger.warn(`[Grok] Could not stringify last chunk: ${err.message}`);
                }
                this._grokLastStreamJsonForDebug = null;
            }
            const doneResult = { response: { isDone: true, responseId: lastResponseId, _requestBaseUrl: reqBaseUrl, _uuid: this.uuid } };
            attachGrokUsageEstimatePayload(doneResult, requestBody);
            yield { result: doneResult };
        } catch (error) {
            const actualClientAbort = Boolean(upstreamAbortSignal?.aborted);
            if ((didTotalTimeout || didIdleTimeout) && !actualClientAbort) {
                error.code = 'ETIMEDOUT';
                error.status = 408;
                error.statusCode = 408;
                error.isClientAbort = false;
                error.skipErrorCount = false;
            }
            if (actualClientAbort || error?.isClientAbort) {
                error.isClientAbort = true;
                error.skipErrorCount = true;
                throw error;
            }
            const { status, errorCode, errorMessage, isNetworkError } = await this.classifyApiError(error, 'stream');
            const canRetryInRequest = !hasYieldedData && !didTotalTimeout && !didIdleTimeout && retryCount < maxRetries;

            // 只有此前从未尝试过 WS 的图片生成请求，才在 app_chat 失败后尝试一次 ws_imagine 兜底（严格单向，杜绝循环）
            const isImagineImage = (modelLower.includes('imagine') || modelLower.includes('edit')) && !modelLower.includes('video');
            if (isImagineImage && !hasImageInputs && !hasYieldedData && retryCount === 0 && !requestBody._skipWs) {
                logger.warn(`[Grok] app_chat stream failed, trying ws_imagine fallback: ${error.message}`);
                try {
                    yield* this._generateContentStreamWS(model, requestBody);
                    return;
                } catch (wsError) {
                    if (isGrokClientAbort(wsError)) {
                        wsError.isClientAbort = true;
                        wsError.skipErrorCount = true;
                        throw wsError;
                    }
                    logger.error(`[Grok] ws_imagine fallback also failed: ${wsError.message}`);
                }
            }

            // 处理 401 / 403 SSO 失效：尝试从浏览器原地刷新并重试一次
            const streamErrMsg = String(error.response?.data?.error || error.response?.data?.message || error.message || '');
            const isStreamAuthOrExpired = status === 401 || (status === 403 && (streamErrMsg.includes('out of date') || streamErrMsg.includes('Reload to continue')));
            if (isStreamAuthOrExpired && !hasYieldedData && retryCount === 0) {
                logger.info(`[Grok] Received ${status} (${streamErrMsg}) during stream. Attempting auto-refresh from browser for ${this.config.email || this.uuid}...`);
                try {
                    await this.refreshToken();
                    logger.info(`[Grok] Token refreshed after ${status}. Retrying stream immediately...`);
                    yield* this.generateContentStream(model, requestBody, retryCount + 1);
                    return;
                } catch (refreshErr) {
                    logger.warn(`[Grok] In-flight token refresh failed: ${refreshErr.message}. Triggering pool fallback.`);
                    const poolManager = getProviderPoolManager();
                    if (poolManager && this.uuid) {
                        poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.GROK_WEB, { uuid: this.uuid });
                    }
                    error.shouldSwitchCredential = true;
                    error.credentialMarkedUnhealthy = true;
                    throw error;
                }
            }

            if (status === 429) {
                const retryAfter = getRetryAfterMs(error);
                if (retryAfter !== null) {
                    logger.warn(`[Grok API] Received 429 with Retry-After: ${retryAfter}ms during stream. Throwing to upper layer.`);
                    throw error;
                }
                if (canRetryInRequest) {
                    const delay = baseDelay * Math.pow(2, retryCount);
                    logger.info(`[Grok API] Received 429 (Too Many Requests) during stream. No Retry-After found. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    yield* this.generateContentStream(model, requestBody, retryCount + 1);
                    return;
                }
            }

            if (status >= 500 && status < 600 && canRetryInRequest) {
                const delay = baseDelay * Math.pow(2, retryCount);
                logger.info(`[Grok API] Received ${status} server error during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                yield* this.generateContentStream(model, requestBody, retryCount + 1);
                return;
            }

            if (isNetworkError && canRetryInRequest) {
                const delay = baseDelay * Math.pow(2, retryCount);
                const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                logger.info(`[Grok API] Network error (${errorIdentifier}) during stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                yield* this.generateContentStream(model, requestBody, retryCount + 1);
                return;
            }

            throw error;
        } finally {
            clearTimeout(totalTimeoutTimer);
            if (upstreamAbortSignal) {
                try { upstreamAbortSignal.removeEventListener('abort', onUpstreamAbort); } catch {}
            }
        }
    }

    async listModels() {
        return { data: GROK_MODELS.map(id => ({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "xai", display_name: id.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') })) };
    }
}
