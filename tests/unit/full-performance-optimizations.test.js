import { describe, it, expect, jest, beforeAll, afterAll } from '@jest/globals';
import http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EventEmitter } from 'events';
import { UndiciHttpClient } from '../../src/utils/undici-client.js';
import { ProviderPoolManager } from '../../src/providers/provider-pool-manager.js';
import { isPermanentCodexRefreshError } from '../../src/auth/codex-oauth.js';
import { PluginManager, PLUGIN_TYPE } from '../../src/core/plugin-manager.js';
import { getRequestBody } from '../../src/utils/common.js';
import { ChatGPTWebService } from '../../src/providers/chatgpt/chatgpt-web-core.js';

describe('Historical-Data-Driven Full Performance Optimizations', () => {
    describe('1. UndiciHttpClient.streamRequest TTFB vs Active Stream Duration', () => {
        let server;
        let serverUrl;

        beforeAll((done) => {
            server = http.createServer((req, res) => {
                if (req.url === '/long-active-stream') {
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream',
                        'Cache-Control': 'no-cache',
                    });
                    res.write('data: chunk-1\n\n');
                    setTimeout(() => {
                        res.write('data: chunk-2\n\n');
                        setTimeout(() => {
                            res.write('data: chunk-3\n\n');
                            res.end();
                        }, 120);
                    }, 120);
                } else if (req.url === '/slow-headers') {
                    setTimeout(() => {
                        if (!res.writableEnded) {
                            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                            res.end('data: late\n\n');
                        }
                    }, 350);
                } else {
                    res.writeHead(404);
                    res.end();
                }
            });
            server.listen(0, '127.0.0.1', () => {
                serverUrl = `http://127.0.0.1:${server.address().port}`;
                done();
            });
        });

        afterAll((done) => {
            server.close(done);
        });

        it('should NOT kill an active stream whose total duration exceeds TTFB timeout', async () => {
            const client = new UndiciHttpClient({ baseURL: serverUrl });
            const lines = [];
            // TTFB timeout is 100ms, total stream duration is ~240ms, idle timeout is 500ms
            for await (const line of client.stream('/long-active-stream', null, {
                method: 'GET',
                timeout: 100,
                idleTimeout: 500,
            })) {
                if (line.trim()) lines.push(line.trim());
            }
            expect(lines).toEqual(['data: chunk-1', 'data: chunk-2', 'data: chunk-3']);
        });

        it('should still time out if response headers exceed TTFB timeout', async () => {
            const client = new UndiciHttpClient({ baseURL: serverUrl });
            await expect(
                client.streamRequest('/slow-headers', {
                    method: 'GET',
                    timeout: 80,
                })
            ).rejects.toMatchObject({
                code: 'ETIMEDOUT',
                status: 408,
            });
        });
    });

    describe('2. ProviderPoolManager Refresh Cooldown & Write Coalescing', () => {
        it('should NOT let markProviderHealthy overwrite lastRefreshTime and block near-expiry refresh', () => {
            const manager = new ProviderPoolManager({
                'claude-kiro-oauth': [
                    { uuid: 'kiro-1', customName: 'Kiro-1', isHealthy: true, isDisabled: false }
                ]
            }, {
                saveDebounceTime: 60000,
                selectionSaveDebounceTime: 60000,
                statsSaveMaxWaitTime: 120000,
            });

            const enqueueSpy = jest.spyOn(manager, '_enqueueRefresh').mockImplementation(() => {});
            manager.markProviderHealthy('claude-kiro-oauth', { uuid: 'kiro-1' });
            manager.markProviderNeedRefresh('claude-kiro-oauth', { uuid: 'kiro-1' });

            expect(enqueueSpy).toHaveBeenCalledTimes(1);
            expect(manager._findProvider('claude-kiro-oauth', 'kiro-1').config.needsRefresh).toBe(true);
            clearTimeout(manager.saveTimer);
        });

        it('should coalesce routine usage saves to slow window and snap to fast window on urgent state change', () => {
            const manager = new ProviderPoolManager({
                'openai-codex-oauth': [
                    { uuid: 'codex-1', customName: 'Codex-1', isHealthy: true, isDisabled: false }
                ]
            }, {
                globalConfig: { PROVIDER_POOLS_FILE_PATH: path.join(os.tmpdir(), 'agy-coalesce-test.json') },
                saveDebounceTime: 1000,
                saveMaxWaitTime: 5000,
                selectionSaveDebounceTime: 30000,
                statsSaveMaxWaitTime: 60000,
            });
            // Clear initial startup save timer
            clearTimeout(manager.saveTimer);
            manager.saveTimer = null;
            manager.saveDeadline = 0;
            manager.firstPendingAt = 0;
            manager.hasUrgentPendingSave = false;
            manager.pendingSaves.clear();

            const beforeStats = Date.now();
            manager.markProviderHealthy('openai-codex-oauth', { uuid: 'codex-1' });
            expect(manager.hasUrgentPendingSave).toBe(false);
            expect(manager.saveDeadline - beforeStats).toBeGreaterThanOrEqual(25000);

            const beforeUrgent = Date.now();
            manager.markProviderUnhealthyImmediately('openai-codex-oauth', { uuid: 'codex-1' }, '401 revoked');
            expect(manager.hasUrgentPendingSave).toBe(true);
            expect(manager.saveDeadline - beforeUrgent).toBeLessThanOrEqual(2000);
            clearTimeout(manager.saveTimer);
        });

        it('should parse Codex `expired` field and skip definitively failed unhealthy nodes', async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-exp-'));
            const freshFile = path.join(tmpDir, 'fresh.json');
            const nearFile = path.join(tmpDir, 'near.json');
            const deadFile = path.join(tmpDir, 'dead.json');

            fs.writeFileSync(freshFile, JSON.stringify({ expired: new Date(Date.now() + 2 * 3600 * 1000).toISOString() }));
            fs.writeFileSync(nearFile, JSON.stringify({ expired: new Date(Date.now() + 5 * 60 * 1000).toISOString() }));
            fs.writeFileSync(deadFile, JSON.stringify({ expired: new Date(Date.now() - 60 * 1000).toISOString() }));

            try {
                const manager = new ProviderPoolManager({
                    'openai-codex-oauth': [
                        { uuid: 'fresh-1', CODEX_OAUTH_CREDS_FILE_PATH: freshFile, isHealthy: true, isDisabled: false },
                        { uuid: 'near-1', CODEX_OAUTH_CREDS_FILE_PATH: nearFile, isHealthy: true, isDisabled: false },
                        {
                            uuid: 'dead-1',
                            CODEX_OAUTH_CREDS_FILE_PATH: deadFile,
                            isHealthy: false,
                            isDisabled: false,
                            lastErrorMessage: 'Refresh failed (definitive failure): Your refresh token has already been used'
                        }
                    ]
                }, {
                    globalConfig: { CRON_NEAR_MINUTES: 15 },
                    saveDebounceTime: 60000,
                });

                const enqueueSpy = jest.spyOn(manager, '_enqueueRefresh').mockImplementation(() => {});
                await manager.checkAndRefreshExpiringNodes();

                expect(enqueueSpy).toHaveBeenCalledTimes(1);
                expect(enqueueSpy.mock.calls[0][1].uuid).toBe('near-1');
                clearTimeout(manager.saveTimer);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        });

        it('should honor strictExclude and report hasHealthyAlternative accurately for single-node pools', async () => {
            const manager = new ProviderPoolManager({
                'chatgpt-web': [
                    { uuid: 'only-node', isHealthy: true, isDisabled: false }
                ]
            }, { saveDebounceTime: 60000 });

            expect(manager.hasHealthyAlternative('chatgpt-web', ['only-node'])).toBe(false);
            const strictPick = await manager.selectProvider('chatgpt-web', null, {
                excludeUuids: ['only-node'],
                strictExclude: true
            });
            expect(strictPick).toBeNull();
            clearTimeout(manager.saveTimer);
        });
    });

    describe('3. Permanent Codex Refresh Error Detection', () => {
        it('should identify permanent OAuth refresh failures and ignore transient network errors', () => {
            expect(isPermanentCodexRefreshError(new Error('Failed to refresh tokens: Your refresh token has already been used'))).toBe(true);
            expect(isPermanentCodexRefreshError(new Error('Invalid refresh token.'))).toBe(true);
            expect(isPermanentCodexRefreshError({ status: 400, message: 'Bad Request' })).toBe(true);
            expect(isPermanentCodexRefreshError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(false);
            expect(isPermanentCodexRefreshError({ status: 503, message: 'Service Unavailable' })).toBe(false);
        });
    });

    describe('4. PluginManager Hot-Path Cache & Invalidation', () => {
        it('should cache sorted plugin lists and invalidate immediately on state mutations', async () => {
            const pm = new PluginManager();
            pm.saveConfig = jest.fn().mockResolvedValue();
            const p1 = { name: 'p-auth', type: PLUGIN_TYPE.AUTH, _priority: 10, authenticate: async () => ({ authorized: true }), _enabled: true };
            const p2 = { name: 'p-mid', type: PLUGIN_TYPE.MIDDLEWARE, _priority: 20, middleware: async () => ({ handled: false }), staticPaths: ['test.html'], _enabled: true };
            pm.register(p1);
            pm.register(p2);

            const first = pm.getEnabledPlugins();
            const second = pm.getEnabledPlugins();
            expect(first).toBe(second);
            expect(pm.isPluginStaticPath('/test.html')).toBe(true);
            expect(pm.isPluginStaticPath('/other.html')).toBe(false);

            await pm.setPluginEnabled('p-mid', false);
            const afterDisable = pm.getEnabledPlugins();
            expect(afterDisable).not.toBe(first);
            expect(afterDisable.map(p => p.name)).toEqual(['p-auth']);
        });
    });

    describe('5. getRequestBody Multi-Byte UTF-8 Boundary Safety', () => {
        it('should decode multi-byte Chinese characters split across TCP chunks without corruption', async () => {
            const req = new EventEmitter();
            req.headers = {};
            const payloadBuf = Buffer.from(JSON.stringify({ prompt: '全量性能优化测试🚀' }), 'utf8');
            // Find byte index inside a 3-byte Chinese character
            const splitAt = payloadBuf.indexOf(0xe5) + 1;

            const bodyPromise = getRequestBody(req);
            req.emit('data', payloadBuf.subarray(0, splitAt));
            req.emit('data', payloadBuf.subarray(splitAt));
            req.emit('end');

            const parsed = await bodyPromise;
            expect(parsed).toEqual({ prompt: '全量性能优化测试🚀' });
        });
    });

    describe('6. ChatGPTWebService Singleflight Deduplication', () => {
        it('should deduplicate concurrent bootstrap() calls into a single upstream request', async () => {
            const svc = new ChatGPTWebService({ uuid: 'cg-1', access_token: '' });
            let calls = 0;
            svc._request = jest.fn(async () => {
                calls++;
                await new Promise(r => setTimeout(r, 30));
                return { data: '<html></html>' };
            });

            await Promise.all([svc.bootstrap(), svc.bootstrap(), svc.bootstrap(), svc.bootstrap()]);
            expect(calls).toBe(1);
            expect(svc.hasBootstrapped).toBe(true);
        });
    });
});
