import {
    handleModelListRequest,
    handleModelDetailRequest,
    handleContentGenerationRequest,
    API_ACTIONS,
    ENDPOINT_TYPE,
    getRequestBody,
    getRateLimitCooldownRecoveryTime,
    getQuotaCooldownRecoveryTime,
    isQuotaExhaustedError,
    isRateLimitError,
    calculateRetryDelay,
    getProtocolPrefix,
    MODEL_PROTOCOL_PREFIX
} from '../utils/common.js';
import { getProviderPoolManager, getApiServiceWithFallback } from './service-manager.js';
import logger from '../utils/logger.js';
import busboy from 'busboy';
import { SUPPORTED_IMAGE_MODELS } from '../utils/constants.js';
import { convertData } from '../convert/convert.js';

const IMAGE_GEN_MAX_N = 4;
const VALID_RESPONSE_FORMATS = new Set(['b64_json', 'url']);

function aspectRatioFromImageSize(size = '') {
    const match = /^(\d+)\s*x\s*(\d+)$/i.exec(String(size || '').trim());
    if (!match) return '';
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return '';
    if (width === height) return '1:1';
    const ratio = width / height;
    if (ratio >= 1.65) return '16:9';
    if (ratio > 1.15) return '3:2';
    if (ratio <= 0.62) return '9:16';
    if (ratio < 0.85) return '2:3';
    return '1:1';
}

/**
 * Handle API authentication and routing
 * @param {string} method - The HTTP method
 * @param {string} path - The request path
 * @param {http.IncomingMessage} req - The HTTP request object
 * @param {http.ServerResponse} res - The HTTP response object
 * @param {Object} currentConfig - The current configuration object
 * @param {Object} apiService - The API service instance
 * @param {Object} providerPoolManager - The provider pool manager instance
 * @param {string} promptLogFilename - The prompt log filename
 * @returns {Promise<boolean>} - True if the request was handled by API
 */
export async function handleAPIRequests(method, path, req, res, currentConfig, apiService, providerPoolManager, promptLogFilename) {


    // Route model list requests
    if (method === 'GET') {
        if (path === '/v1/models' || path === '/api/v1/models') {
            await handleModelListRequest(req, res, apiService, ENDPOINT_TYPE.OPENAI_MODEL_LIST, currentConfig, providerPoolManager, currentConfig.uuid);
            return true;
        }
        if (path.startsWith('/v1/models/') || path.startsWith('/api/v1/models/')) {
            await handleModelDetailRequest(req, res, path, currentConfig, providerPoolManager);
            return true;
        }
        if (path === '/v1beta/models') {
            await handleModelListRequest(req, res, apiService, ENDPOINT_TYPE.GEMINI_MODEL_LIST, currentConfig, providerPoolManager, currentConfig.uuid);
            return true;
        }
    }

    // Route image generation/editing requests
    if (method === 'POST' && path === '/v1/images/generations') {
        await handleImageGenerationRequest(req, res, currentConfig, providerPoolManager);
        return true;
    }
    if (method === 'POST' && path === '/v1/images/edits') {
        await handleImageEditsRequest(req, res, currentConfig, providerPoolManager);
        return true;
    }

    // Route content generation requests
    if (method === 'POST') {
        if (path === '/v1/chat/completions') {
            await handleContentGenerationRequest(req, res, apiService, ENDPOINT_TYPE.OPENAI_CHAT, currentConfig, promptLogFilename, providerPoolManager, currentConfig.uuid, path);
            return true;
        }
        if (path === '/v1/responses') {
            await handleContentGenerationRequest(req, res, apiService, ENDPOINT_TYPE.OPENAI_RESPONSES, currentConfig, promptLogFilename, providerPoolManager, currentConfig.uuid, path);
            return true;
        }
        const geminiUrlPattern = new RegExp(`/v1beta/models/(.+?):(${API_ACTIONS.GENERATE_CONTENT}|${API_ACTIONS.STREAM_GENERATE_CONTENT})`);
        if (geminiUrlPattern.test(path)) {
            await handleContentGenerationRequest(req, res, apiService, ENDPOINT_TYPE.GEMINI_CONTENT, currentConfig, promptLogFilename, providerPoolManager, currentConfig.uuid, path);
            return true;
        }
        if (path === '/v1/messages') {
            await handleContentGenerationRequest(req, res, apiService, ENDPOINT_TYPE.CLAUDE_MESSAGE, currentConfig, promptLogFilename, providerPoolManager, currentConfig.uuid, path);
            return true;
        }
    }

    return false;
}

/**
 * Initialize API management features
 * @param {Object} services - The initialized services
 * @returns {Function} - The heartbeat and token refresh function
 */
export function initializeAPIManagement(services) {
    const providerPoolManager = getProviderPoolManager();
    return async function heartbeatAndRefreshToken() {
        logger.debug(`[Heartbeat] Server is running. Current time: ${new Date().toLocaleString()}`);
        // 号池模式优先按凭据实际过期时间精准巡检刷新，避免未过期节点无意义排队与冷过期阻塞
        if (providerPoolManager && typeof providerPoolManager.checkAndRefreshExpiringNodes === 'function') {
            try {
                await providerPoolManager.checkAndRefreshExpiringNodes();
            } catch (error) {
                logger.error(`[Token Refresh Error] Pool expiring check failed: ${error.message}`);
            }
        }
        for (const providerKey in services) {
            const serviceAdapter = services[providerKey];
            // 号池节点已由 checkAndRefreshExpiringNodes 按实际过期时间管理，仅对非号池单实例执行兜底刷新
            if (serviceAdapter.config?.uuid && providerPoolManager) {
                continue;
            }
            try {
                if (typeof serviceAdapter.refreshToken === 'function') {
                    await serviceAdapter.refreshToken();
                }
            } catch (error) {
                logger.error(`[Token Refresh Error] Failed to refresh token for ${providerKey}: ${error.message}`);
            }
        }
    };
}

/**
 * Handle POST /v1/images/generations - OpenAI 标准生图接口
 */
async function handleImageGenerationRequest(req, res, currentConfig, providerPoolManager, retryContext = null) {
    const IMAGE_GEN_MAX_N = 4;
    const VALID_RESPONSE_FORMATS = new Set(['b64_json', 'url']);

    const CONFIG = retryContext?.CONFIG ?? currentConfig;
    const maxRetries = retryContext?.maxRetries ?? (CONFIG.IMAGE_GEN_MAX_RETRIES !== undefined ? Math.max(0, parseInt(CONFIG.IMAGE_GEN_MAX_RETRIES)) : 1);
    const currentRetry = retryContext?.currentRetry ?? 0;
    let slotProviderType = null;
    let slotUuid = null;
    let prevExcludeUuids = Array.isArray(retryContext?.excludeUuids) ? retryContext.excludeUuids : [];
    let model, prompt, n, response_format, size, codexRequestBody, virtualOpenAIRequest;

    try {
        if (retryContext?.parsedBody) {
            ({model, prompt, n, response_format, size, virtualOpenAIRequest} = retryContext.parsedBody);
            codexRequestBody = virtualOpenAIRequest;
        } else {
            const body = await getRequestBody(req, { maxBytes: CONFIG.REQUEST_BODY_MAX_BYTES });
            model = body.model || 'gpt-image-2';
            response_format = body.response_format || 'b64_json';
            size = body.size;
            // cap n：至少 1，最多 IMAGE_GEN_MAX_N，非数字降级为 1
            n = Math.min(Math.max(1, parseInt(body.n) || 1), IMAGE_GEN_MAX_N);
            prompt = body.prompt;

            if (!SUPPORTED_IMAGE_MODELS.has(model)) {
                res.writeHead(400, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({error: {message: `model '${model}' is not supported; supported image models: ${[...SUPPORTED_IMAGE_MODELS].join(', ')}`, type: 'invalid_request_error'}}));
                return;
            }

            if (!prompt) {
                res.writeHead(400, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({error: {message: 'prompt is required', type: 'invalid_request_error'}}));
                return;
            }

            if (!VALID_RESPONSE_FORMATS.has(response_format)) {
                res.writeHead(400, {'Content-Type': 'application/json'});
                res.end(JSON.stringify({
                    error: {
                        message: `response_format must be 'b64_json' or 'url'`,
                        type: 'invalid_request_error'
                    }
                }));
                return;
            }

            const aspectRatio = body.aspect_ratio || body.aspectRatio || body.extra_body?.aspect_ratio || aspectRatioFromImageSize(size);

            const quality = body.quality;
            const resolution = body.resolution;

            // 构造虚拟 OpenAI 对话请求，参考对话接口实现自动转换
            virtualOpenAIRequest = {
                model,
                messages: [{ role: 'user', content: prompt }],
                n,
                size,
                quality,
                resolution,
                response_format,
                aspect_ratio: aspectRatio,
                aspectRatio: aspectRatio,
                _imageSize: size, // 兼容 Codex 内部使用的字段
                _quality: quality,
                _aspectRatio: aspectRatio,
                _resolution: resolution,
                _monitorRequestId: currentConfig._monitorRequestId // 注入监控 ID
            };

            // 预留变量，在获取到 service 确认协议后再转换
            codexRequestBody = virtualOpenAIRequest;
        }

        // 从号池获取服务实例
        const shouldUsePool = !!(providerPoolManager && CONFIG.providerPools);
        prevExcludeUuids = Array.isArray(retryContext?.excludeUuids) ? retryContext.excludeUuids : [];
        const result = await getApiServiceWithFallback(CONFIG, model, {
            acquireSlot: shouldUsePool,
            excludeUuids: prevExcludeUuids,
            strictExclude: retryContext?.strictExclude === true
        });
        const service = result.service;

        if (!service) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'No service available for image generation', type: 'server_error' } }));
            return;
        }

        // 记录 slot 信息
        if (shouldUsePool && result.uuid) {
            slotProviderType = result.actualProviderType || CONFIG.MODEL_PROVIDER;
            slotUuid = result.uuid;
        }
        
        const finalProviderProtocol = getProtocolPrefix(slotProviderType || CONFIG.MODEL_PROVIDER);
        const fromProvider = MODEL_PROTOCOL_PREFIX.OPENAI;
        const toProvider = slotProviderType || CONFIG.MODEL_PROVIDER;

        // 执行自动转换：OpenAI -> 目标协议
        const fromProtocol = MODEL_PROTOCOL_PREFIX.OPENAI;
        if (fromProtocol !== finalProviderProtocol) {
            logger.info(`[Image Generation] Converting request from ${fromProtocol} to ${finalProviderProtocol}`);
            codexRequestBody = convertData(codexRequestBody, 'request', fromProvider, toProvider, model, currentConfig._monitorRequestId);
            
            // 保持以 _ 开头的内部属性
            Object.keys(virtualOpenAIRequest).forEach(key => {
                if (key.startsWith('_') && codexRequestBody[key] === undefined) {
                    codexRequestBody[key] = virtualOpenAIRequest[key];
                }
            });
        }

        if (!codexRequestBody._requestBaseUrl) {
            codexRequestBody._requestBaseUrl = currentConfig.requestBaseUrl || (req ? `${req.socket?.encrypted ? 'https' : 'http'}://${req.headers?.host || `127.0.0.1:${currentConfig.SERVER_PORT || 3005}`}` : '');
        }

        logger.info(`[Image Generation] model=${model}, protocol=${finalProviderProtocol}, n=${n}, response_format=${response_format}${size ? `, size=${size}` : ''}`);

        // 串行发起 n 张图请求，每张独立占用一次上游调用，与号池 slot 计数对应
        const data = [];
        const responses = [];
        for (let i = 0; i < n; i++) {
            const response = await service.generateContent(model, {...codexRequestBody});
            responses.push(response);
            const extracted = extractImagesFromServiceResponse(response, finalProviderProtocol, response_format, currentConfig);
            data.push(...extracted);
        }

        if (data.length === 0) {
            // 检查是否有拒绝消息
            const rejection = extractRejectionMessage(responses, finalProviderProtocol);
            const isQuotaOrLimit = isQuotaExhaustedError({ message: rejection }) ||
                isRateLimitError({ message: rejection }) ||
                responses.some(r => r?.hasQuotaExhausted || (r?.message && isQuotaExhaustedError(new Error(r.message))));

            const isPolicyRejection = isDefinitiveContentPolicyRejection(rejection);

            // 如果并非明确的内容合规拒绝，或者由于额度耗尽导致，抛出异常进入号池换号重试逻辑
            if (isQuotaOrLimit || !isPolicyRejection) {
                const failMessage = isQuotaOrLimit
                    ? `Image generation quota exhausted: ${rejection || 'media credits used up'}`
                    : (rejection ? `Image generation failed: ${rejection}` : 'Image generation failed: no image in response');
                const err = new Error(failMessage);
                if (isQuotaOrLimit) {
                    err.status = 402;
                    err.statusCode = 402;
                    err.code = 402;
                    err.isQuotaExhausted = true;
                }
                err.shouldSwitchCredential = true;
                throw err;
            }

            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `Image generation rejected: ${rejection}`, type: 'invalid_request_error' } }));
            return;
        }

        const clientResponse = { created: Math.floor(Date.now() / 1000), data };

        // 监控钩子：内容生成后与一元响应
        if (currentConfig._monitorRequestId) {
            try {
                const { getPluginManager } = await import('../core/plugin-manager.js');
                const pluginManager = getPluginManager();
                if (pluginManager) {
                    await pluginManager.executeHook('onContentGenerated', {
                        ...currentConfig,
                        originalRequestBody: { model, prompt, n, size, response_format },
                        processedRequestBody: codexRequestBody,
                        fromProvider,
                        toProvider,
                        model,
                        isStream: false
                    });

                    await pluginManager.executeHook('onUnaryResponse', {
                        nativeResponse: responses.length === 1 ? responses[0] : responses,
                        clientResponse,
                        fromProvider,
                        toProvider,
                        model,
                        requestId: currentConfig._monitorRequestId
                    });
                }
            } catch (e) {
                logger.error('[Image Generation] Hook error:', e.message);
            }
        }
        // 生图请求成功完成，统计使用次数，错误次数重置为0
        if (providerPoolManager && slotUuid) {
            const customNameDisplay = CONFIG.customName ? `, ${CONFIG.customName}` : '';
            logger.debug(`[Provider Pool] Increasing usage count for ${slotProviderType} (${slotUuid}${customNameDisplay}) after successful image generation`);
            providerPoolManager.markProviderHealthy(slotProviderType, {
                uuid: slotUuid
            });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientResponse));
    } catch (error) {
        if (error?.isClientAbort) {
            logger.info('[Image Generation] Client disconnected prematurely, skipping provider penalty and retry');
            return;
        }
        logger.error('[Image Generation] Error:', error.message);

        const shouldSwitchCredential = error.shouldSwitchCredential === true;
        let credentialMarkedUnhealthy = error.credentialMarkedUnhealthy === true;

        if (providerPoolManager && slotUuid) {
            const rateLimitRecoveryTime = getRateLimitCooldownRecoveryTime(error, CONFIG);
            const quotaRecoveryTime = getQuotaCooldownRecoveryTime(error, CONFIG);
            if (rateLimitRecoveryTime) {
                logger.info(`[Provider Pool] Applying 429 cooldown for ${slotProviderType} (${slotUuid}) until ${rateLimitRecoveryTime.toISOString()}`);
                providerPoolManager.markProviderUnhealthyWithRecoveryTime(slotProviderType, {uuid: slotUuid}, '429 Rate limit exceeded - cooling down', rateLimitRecoveryTime);
                credentialMarkedUnhealthy = true;
            } else if (quotaRecoveryTime) {
                logger.info(`[Provider Pool] Applying 402 quota cooldown for ${slotProviderType} (${slotUuid}) until ${quotaRecoveryTime.toISOString()}`);
                providerPoolManager.markProviderUnhealthyWithRecoveryTime(slotProviderType, {uuid: slotUuid}, error.message || '402 Payment Required - quota cooldown', quotaRecoveryTime);
                credentialMarkedUnhealthy = true;
            } else if (!credentialMarkedUnhealthy && !error.skipErrorCount) {
                const isGrokAuthFailure = slotProviderType === 'grok-web' && (
                    error.response?.status === 401 ||
                    error.isDefinitiveAuthFailure === true ||
                    (error.response?.status === 403 && (
                        String(error.message || '').toLowerCase().includes('out of date') ||
                        String(error.message || '').toLowerCase().includes('reload to continue')
                    ))
                );
                const isGrokSessionFailure = slotProviderType === 'grok-web' && error.response?.status === 403 && !isGrokAuthFailure;
                if (isGrokAuthFailure) {
                    logger.warn(`[Provider Pool] Grok auth failure for ${slotProviderType} (${slotUuid}). Marking as needsRefresh: ${error.message}`);
                    providerPoolManager.markProviderNeedRefresh(slotProviderType, {uuid: slotUuid});
                    credentialMarkedUnhealthy = true;
                } else if (isGrokSessionFailure) {
                    logger.warn(`[Provider Pool] Grok session failure (403) for ${slotProviderType} (${slotUuid}). Marking as unhealthy: ${error.message}`);
                    providerPoolManager.markProviderUnhealthyImmediately(slotProviderType, {uuid: slotUuid}, error.message);
                    credentialMarkedUnhealthy = true;
                } else if (error.isDefinitiveAuthFailure === true || error.response?.status === 401 || error.status === 401) {
                    logger.warn(`[Provider Pool] Definitive auth failure for ${slotProviderType} (${slotUuid}). Marking as unhealthy immediately: ${error.message}`);
                    providerPoolManager.markProviderUnhealthyImmediately(slotProviderType, {uuid: slotUuid}, error.message);
                    credentialMarkedUnhealthy = true;
                } else if (error.response?.status !== 400 && error.response?.status !== 404 && error.status !== 400 && error.status !== 404) {
                    logger.info(`[Provider Pool] Marking ${slotProviderType} as unhealthy due to image generation error (status: ${error.response?.status || error.status || 'unknown'})`);
                    providerPoolManager.markProviderUnhealthy(slotProviderType, {uuid: slotUuid}, error.message);
                    credentialMarkedUnhealthy = true;
                }
            }
        }

        if (shouldSwitchCredential && !credentialMarkedUnhealthy) {
            credentialMarkedUnhealthy = true;
        }

        if (credentialMarkedUnhealthy && currentRetry < maxRetries && providerPoolManager && CONFIG) {
            const currentExcludeUuids = slotUuid ? [...new Set([...prevExcludeUuids, slotUuid])] : prevExcludeUuids;
            const isDefinitiveFail = error.isDefinitiveAuthFailure === true || error.response?.status === 401 || error.status === 401;
            const hasAlternative = typeof providerPoolManager.hasHealthyAlternative === 'function'
                ? providerPoolManager.hasHealthyAlternative(slotProviderType || CONFIG.MODEL_PROVIDER, currentExcludeUuids)
                : true;

            if (isDefinitiveFail && !hasAlternative) {
                logger.warn(`[Image Generation Retry] Skipping retry: no alternative healthy credential available for ${slotProviderType || CONFIG.MODEL_PROVIDER} after definitive auth failure.`);
            } else {
                const retryDelay = calculateRetryDelay(currentRetry, 1000, 8000);
                logger.info(`[Image Generation Retry] Credential marked unhealthy. Waiting ${retryDelay}ms before retry ${currentRetry + 1}/${maxRetries} with different credential...`);
                await new Promise(resolve => setTimeout(resolve, retryDelay));

                try {
                    return await handleImageGenerationRequest(req, res, CONFIG, providerPoolManager, {
                        ...retryContext,
                        CONFIG,
                        currentRetry: currentRetry + 1,
                        maxRetries,
                        excludeUuids: currentExcludeUuids,
                        strictExclude: isDefinitiveFail,
                        parsedBody: {model, n, response_format, size, virtualOpenAIRequest}
                    });
                } catch (retryError) {
                    logger.error('[Image Generation Retry] Failed to get alternative service:', retryError.message);
                }
            }
        }

        if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: error.message, type: 'server_error' } }));
        }
    } finally {
        // 确保并发槽在请求结束后归还（与 handleStreamRequest/handleUnaryRequest 保持一致）
        if (providerPoolManager && slotProviderType && slotUuid) {
            providerPoolManager.releaseSlot(slotProviderType, slotUuid);
        }
    }
}

/**
 * 判断文本是否属于明确的内容合规/安全策略拒绝（例如违规、涉黄、暴恐等）
 * 排除 Grok 卡片输出标签和配额/额度错误
 */
function isDefinitiveContentPolicyRejection(text) {
    if (!text || typeof text !== 'string') return false;
    const lower = text.toLowerCase();
    if (lower.includes('<grok:render') || lower.includes('generated_image_card')) {
        return false;
    }
    if (lower.includes('credit') || lower.includes('quota') || lower.includes('usage limit') || lower.includes('too many requests')) {
        return false;
    }
    const policyKeywords = [
        'safety policy',
        'content policy',
        'content guidelines',
        'violates our',
        'violate our',
        'against our policy',
        'safety guidelines',
        'nsfw',
        'inappropriate',
        'cannot generate images of',
        'unable to generate images of',
        'i cannot create images',
        'i am unable to create images',
    ];
    return policyKeywords.some(kw => lower.includes(kw));
}

/**
 * Extract assistant rejection text from different provider responses.
 * Returns the text if a policy/safety rejection message is found, otherwise null.
 */
function extractRejectionMessage(responses, providerProtocol) {
    for (const response of responses) {
        // Codex/OpenAI Responses style
        if (providerProtocol === MODEL_PROTOCOL_PREFIX.CODEX || providerProtocol === MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES) {
            const output = response?.response?.output || response?.output || [];
            for (const item of output) {
                if (item.type === 'message' && item.role === 'assistant') {
                    const textPart = (item.content || []).find(c => c.type === 'output_text' && c.text);
                    if (textPart?.text) return textPart.text;
                }
            }
        }
        
        // Grok style
        if (providerProtocol === MODEL_PROTOCOL_PREFIX.GROK) {
            if (response.lastQuotaErrorMessage) return response.lastQuotaErrorMessage;
            const msg = response.message || response.modelResponse?.message || '';
            if (msg.includes('[Grok Error]')) {
                const match = msg.match(/\[Grok Error\]\s*([^\n]+)/);
                if (match) return match[1];
            }
            if (msg.includes('<grok:render') || msg.includes('generated_image_card')) {
                // Grok 输出了生图卡片，但底层媒体未产出图片，非合规拒绝
                return null;
            }
            if (msg) return msg;
        }
        
        // Gemini style
        if (providerProtocol === MODEL_PROTOCOL_PREFIX.GEMINI) {
            const candidates = response?.response?.candidates || response?.candidates || [];
            for (const cand of candidates) {
                const parts = cand.content?.parts || [];
                for (const part of parts) {
                    if (part.text) return part.text;
                }
            }
        }

        // ChatGPT Web style
        if (providerProtocol === MODEL_PROTOCOL_PREFIX.CHATGPT) {
            if (response?.error?.message) return response.error.message;
            if (response?.message) return response.message;
        }
    }
    return null;
}

/**
 * Parse multipart/form-data from a raw http.IncomingMessage via busboy.
 * Returns { fields: {key: string}, files: {key: file|file[]}, fileEntries: [{name, file}] }
 * File buffers are collected in memory; mask field is accepted but ignored.
 */
function parseMultipartForm(req) {
    return new Promise((resolve, reject) => {
        const contentType = req.headers['content-type'] || '';
        if (!contentType.includes('multipart/form-data')) {
            return reject(new Error('Content-Type must be multipart/form-data'));
        }

        const bb = busboy({ headers: req.headers, limits: { fileSize: 20 * 1024 * 1024 } }); // 20MB cap
        const fields = {};
        const files = {};
        const fileEntries = [];

        let settled = false;
        const rejectOnce = (err) => {
            if (!settled) {
                settled = true;
                reject(err);
            }
        };
        const resolveOnce = (val) => {
            if (!settled) {
                settled = true;
                resolve(val);
            }
        };

        bb.on('field', (name, value) => { fields[name] = value; });

        bb.on('file', (name, stream, info) => {
            const chunks = [];
            const fileEntry = { name, file: null };
            fileEntries.push(fileEntry);
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => {
                const file = { buffer: Buffer.concat(chunks), mimetype: info.mimeType };
                fileEntry.file = file;
                if (!files[name]) {
                    files[name] = file;
                } else if (Array.isArray(files[name])) {
                    files[name].push(file);
                } else {
                    files[name] = [files[name], file];
                }
            });
            stream.on('error', rejectOnce);
        });

        bb.on('close', () => resolveOnce({fields, files, fileEntries}));
        bb.on('error', rejectOnce);

        // 客户端提前断连时 req 不会触发 'end'，需要主动拒绝，否则 Promise 永远挂起
        req.on('aborted', () => rejectOnce(new Error('Request aborted by client')));
        req.on('close', () => {
            if (!req.complete) {
                rejectOnce(new Error('Request connection closed before body was fully received'));
            }
        });

        req.pipe(bb);
    });
}

function getMultipartFiles(form, fieldNames) {
    const acceptedNames = new Set(fieldNames);

    if (Array.isArray(form.fileEntries)) {
        return form.fileEntries
            .filter(entry => acceptedNames.has(entry.name) && entry.file)
            .map(entry => entry.file);
    }

    const collected = [];
    for (const name of fieldNames) {
        const value = form.files?.[name];
        if (Array.isArray(value)) {
            collected.push(...value);
        } else if (value) {
            collected.push(value);
        }
    }
    return collected;
}

/**
 * Handle POST /v1/images/edits - OpenAI 标准改图接口
 * Accepts multipart/form-data: image (required), prompt (required),
 * mask (ignored), model, n, size, response_format
 */
async function handleImageEditsRequest(req, res, currentConfig, providerPoolManager) {
    let slotProviderType = null;
    let slotUuid = null;

    try {
        const form = await parseMultipartForm(req);
        const { fields, files } = form;

        const model = fields.model || 'gpt-image-2';
        const prompt = fields.prompt;
        const response_format = fields.response_format || 'b64_json';
        const size = fields.size;
        const n = Math.min(Math.max(1, parseInt(fields.n) || 1), IMAGE_GEN_MAX_N);

        // Support both image and image[] field names, preserving repeated file inputs.
        const imageFiles = getMultipartFiles(form, ['image', 'image[]']);

        logger.info(`[Image Edits] Received request: model=${model}, n=${n}, response_format=${response_format}, hasPrompt=${!!prompt}, imageCount=${imageFiles.length}${size ? `, size=${size}` : ''}, fields=${JSON.stringify(Object.keys(fields))}, fileKeys=${JSON.stringify(Object.keys(files))}`);

        if (!SUPPORTED_IMAGE_MODELS.has(model)) {
            logger.warn(`[Image Edits] Unsupported model: ${model}`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `model '${model}' is not supported; supported image models: ${[...SUPPORTED_IMAGE_MODELS].join(', ')}`, type: 'invalid_request_error' } }));
            return;
        }

        if (!prompt) {
            logger.warn(`[Image Edits] Missing required field: prompt`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'prompt is required', type: 'invalid_request_error' } }));
            return;
        }

        if (imageFiles.length === 0) {
            logger.warn(`[Image Edits] Missing required field: image (received file keys: ${JSON.stringify(Object.keys(files))})`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'image is required', type: 'invalid_request_error' } }));
            return;
        }

        if (!VALID_RESPONSE_FORMATS.has(response_format)) {
            logger.warn(`[Image Edits] Invalid response_format: ${response_format}`);
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `response_format must be 'b64_json' or 'url'`, type: 'invalid_request_error' } }));
            return;
        }

        const imageParts = imageFiles.map(({buffer, mimetype}) => ({
            type: 'image_url',
            image_url: {
                url: `data:${mimetype || 'image/png'};base64,${buffer.toString('base64')}`
            }
        }));
        const totalImageBytes = imageFiles.reduce((total, file) => total + file.buffer.length, 0);

        const aspectRatio = fields.aspect_ratio || fields.aspectRatio || aspectRatioFromImageSize(size);

        // 构造虚拟 OpenAI 对话请求，参考对话接口实现自动转换
        const virtualOpenAIRequest = {
            model,
            messages: [{
                role: 'user',
                content: [
                    { type: 'text', text: prompt },
                    ...imageParts
                ]
            }],
            n,
            size,
            response_format,
            aspect_ratio: aspectRatio || undefined,
            aspectRatio: aspectRatio || undefined,
            _imageSize: size,
            _aspectRatio: aspectRatio || undefined,
            _monitorRequestId: currentConfig._monitorRequestId // 注入监控 ID
        };

        const shouldUsePool = !!(providerPoolManager && currentConfig.providerPools);
        const result = await getApiServiceWithFallback(currentConfig, model, { acquireSlot: shouldUsePool });
        const service = result.service;

        if (!service) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'No service available for image editing', type: 'server_error' } }));
            return;
        }

        if (shouldUsePool && result.uuid) {
            slotProviderType = result.actualProviderType || currentConfig.MODEL_PROVIDER;
            slotUuid = result.uuid;
        }

        const finalProviderProtocol = getProtocolPrefix(slotProviderType || currentConfig.MODEL_PROVIDER);
        const fromProvider = MODEL_PROTOCOL_PREFIX.OPENAI;
        const toProvider = slotProviderType || currentConfig.MODEL_PROVIDER;

        // 执行自动转换：OpenAI -> 目标协议
        let codexRequestBody = virtualOpenAIRequest;
        const fromProtocol = MODEL_PROTOCOL_PREFIX.OPENAI;
        if (fromProtocol !== finalProviderProtocol) {
            logger.info(`[Image Edits] Converting request from ${fromProtocol} to ${finalProviderProtocol}`);
            codexRequestBody = convertData(codexRequestBody, 'request', fromProtocol, toProvider, model, currentConfig._monitorRequestId);
            
            // 保持以 _ 开头的内部属性
            Object.keys(virtualOpenAIRequest).forEach(key => {
                if (key.startsWith('_') && codexRequestBody[key] === undefined) {
                    codexRequestBody[key] = virtualOpenAIRequest[key];
                }
            });
        }

        logger.info(`[Image Edits] model=${model}, protocol=${finalProviderProtocol}, n=${n}, response_format=${response_format}, imageCount=${imageFiles.length}, totalImageSize=${Math.round(totalImageBytes / 1024)}KB${size ? `, size=${size}` : ''}`);

        const imageRequests = Array.from({ length: n }, () =>
            service.generateContent(model, { ...codexRequestBody })
        );
        const responses = await Promise.all(imageRequests);
        const data = [];

        for (let i = 0; i < responses.length; i++) {
            const extracted = extractImagesFromServiceResponse(responses[i], finalProviderProtocol, response_format);
            data.push(...extracted);
        }

        if (data.length === 0) {
            // 检查是否有拒绝消息
            const rejection = extractRejectionMessage(responses, finalProviderProtocol);
            const isQuotaOrLimit = isQuotaExhaustedError({ message: rejection }) ||
                isRateLimitError({ message: rejection }) ||
                responses.some(r => r?.hasQuotaExhausted || (r?.message && isQuotaExhaustedError(new Error(r.message))));

            const isPolicyRejection = isDefinitiveContentPolicyRejection(rejection);

            if (isQuotaOrLimit || !isPolicyRejection) {
                const failMessage = isQuotaOrLimit
                    ? `Image editing quota exhausted: ${rejection || 'media credits used up'}`
                    : (rejection ? `Image editing failed: ${rejection}` : 'Image editing failed: no image in response');
                const err = new Error(failMessage);
                if (isQuotaOrLimit) {
                    err.status = 402;
                    err.statusCode = 402;
                    err.code = 402;
                    err.isQuotaExhausted = true;
                }
                err.shouldSwitchCredential = true;
                throw err;
            }

            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: `Image editing rejected: ${rejection}`, type: 'invalid_request_error' } }));
            return;
        }

        const clientResponse = { created: Math.floor(Date.now() / 1000), data };

        // 监控钩子
        if (currentConfig._monitorRequestId) {
            try {
                const { getPluginManager } = await import('../core/plugin-manager.js');
                const pluginManager = getPluginManager();
                if (pluginManager) {
                    await pluginManager.executeHook('onContentGenerated', {
                        ...currentConfig,
                        originalRequestBody: { model, prompt, n, size, response_format },
                        processedRequestBody: codexRequestBody,
                        fromProvider,
                        toProvider,
                        model,
                        isStream: false
                    });

                    await pluginManager.executeHook('onUnaryResponse', {
                        nativeResponse: responses.length === 1 ? responses[0] : responses,
                        clientResponse,
                        fromProvider,
                        toProvider,
                        model,
                        requestId: currentConfig._monitorRequestId
                    });
                }
            } catch (e) {
                logger.error('[Image Edits] Hook error:', e.message);
            }
        }
        // 图像编辑请求成功完成，统计使用次数，错误次数重置为0
        if (providerPoolManager && slotUuid) {
            const customNameDisplay = currentConfig.customName ? `, ${currentConfig.customName}` : '';
            logger.info(`[Provider Pool] Increasing usage count for ${slotProviderType} (${slotUuid}${customNameDisplay}) after successful image editing`);
            providerPoolManager.markProviderHealthy(slotProviderType, {
                uuid: slotUuid
            });
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(clientResponse));
    } catch (error) {
        if (error?.isClientAbort) {
            logger.info('[Image Edits] Client disconnected prematurely, skipping provider penalty');
            return;
        }
        logger.error('[Image Edits] Error:', error.message);
        if (!res.writableEnded) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: error.message, type: 'server_error' } }));
        }
    } finally {
        if (providerPoolManager && slotProviderType && slotUuid) {
            providerPoolManager.releaseSlot(slotProviderType, slotUuid);
        }
    }
}

/**
 * Extract image data from a service's generateContent response.
 * Handles different provider output formats.
 */
function extractImagesFromServiceResponse(response, providerProtocol, responseFormat, currentConfig = null) {
    const data = [];
    
    if (providerProtocol === MODEL_PROTOCOL_PREFIX.CODEX || providerProtocol === MODEL_PROTOCOL_PREFIX.OPENAI_RESPONSES) {
        const output = response?.response?.output || response?.output || [];
        for (const item of output) {
            if (item.type === 'image_generation_call' && item.result) {
                const dataItem = responseFormat === 'url'
                    ? { url: `data:image/${item.output_format || 'png'};base64,${item.result}` }
                    : { b64_json: item.result };
                if (item.revised_prompt) dataItem.revised_prompt = item.revised_prompt;
                data.push(dataItem);
            }
        }
    } else if (providerProtocol === MODEL_PROTOCOL_PREFIX.GROK) {
        // Grok returns collected object with generatedImageUrls or cardAttachments
        const uuid = response._uuid;
        const requestBaseUrl = response._requestBaseUrl || (currentConfig ? `http://127.0.0.1:${currentConfig.SERVER_PORT || 3005}` : 'http://127.0.0.1:3005');
        const formatGrokImageUrl = (rawUrl) => {
            if (!rawUrl || typeof rawUrl !== 'string') return rawUrl;
            if (rawUrl.startsWith('data:') || !uuid) return rawUrl;
            if (rawUrl.includes('assets.grok.com') || rawUrl.includes('imagine-public.x.ai') || rawUrl.includes('grok.com')) {
                const proxyPath = `/api/grok/assets?url=${encodeURIComponent(rawUrl)}&uuid=${encodeURIComponent(uuid)}`;
                return requestBaseUrl ? `${requestBaseUrl}${proxyPath}` : proxyPath;
            }
            return rawUrl;
        };

        const imageUrls = response.generatedImageUrls || [];
        for (const url of imageUrls) {
            const finalUrl = formatGrokImageUrl(url);
            if (responseFormat === 'url') {
                data.push({ url: finalUrl });
            } else if (url.startsWith('data:image/')) {
                const b64 = url.split(',')[1];
                data.push({ b64_json: b64 });
            } else {
                data.push({ url: finalUrl });
            }
        }
        // Also check cardAttachments for images
        const cards = response.cardAttachments || [];
        for (const card of cards) {
            try {
                const jsonData = typeof card.jsonData === 'string' ? JSON.parse(card.jsonData) : card.jsonData;
                const imgUrl = jsonData?.image?.original;
                const rawBlob = jsonData?.image?.blob;
                if (imgUrl || rawBlob) {
                    const finalUrl = formatGrokImageUrl(imgUrl);
                    if (responseFormat === 'b64_json') {
                        if (rawBlob) {
                            const cleanB64 = rawBlob.startsWith('data:') ? rawBlob.split(',')[1] : rawBlob;
                            data.push({ b64_json: cleanB64 });
                        } else if (imgUrl && imgUrl.startsWith('data:image/')) {
                            const b64 = imgUrl.split(',')[1];
                            data.push({ b64_json: b64 });
                        } else if (finalUrl) {
                            data.push({ url: finalUrl });
                        }
                    } else if (responseFormat === 'url') {
                        data.push({ url: finalUrl });
                    } else if (imgUrl && imgUrl.startsWith('data:image/')) {
                        const b64 = imgUrl.split(',')[1];
                        data.push({ b64_json: b64 });
                    } else if (rawBlob) {
                        const cleanB64 = rawBlob.startsWith('data:') ? rawBlob.split(',')[1] : rawBlob;
                        data.push({ b64_json: cleanB64 });
                    } else if (finalUrl) {
                        data.push({ url: finalUrl });
                    }
                }
            } catch (e) {}
        }
    } else if (providerProtocol === MODEL_PROTOCOL_PREFIX.GEMINI) {
        // Gemini/Antigravity returns candidates with parts containing inlineData (images)
        const candidates = response?.response?.candidates || response?.candidates || [];
        for (const cand of candidates) {
            const parts = cand.content?.parts || [];
            for (const part of parts) {
                if (part.inlineData) {
                    const dataItem = responseFormat === 'url'
                        ? { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` }
                        : { b64_json: part.inlineData.data };
                    data.push(dataItem);
                }
            }
        }
    } else if (providerProtocol === MODEL_PROTOCOL_PREFIX.CHATGPT || Array.isArray(response?.data)) {
        if (Array.isArray(response?.data)) {
            for (const item of response.data) {
                if (item?.b64_json || item?.url) {
                    data.push(item);
                }
            }
        }
    }
    
    return data;
}

