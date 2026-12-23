import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { initLogger } from '../../src/providers/provider-logger.js';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webSearchTool, loadToolsConfig, saveToolsConfig, DEFAULT_TOOLS_CONFIG } from '../../src/tools/index.js';

const KEY = 'synthetic-context-secret';
const originalFetch = globalThis.fetch;
const originalEnvironment = { ...process.env };
let server: Server;
let origin: string;
let status = 200;
let delay = 0;
let payload: unknown;
let calls: { origin: string; path: string; auth: string | undefined; body: any }[];
const context = (key: unknown = KEY) => ({ workspaceRoot: tmpdir(), config: { webSearch: { contextDevApiKey: key } }, log: () => {} });

beforeAll(async () => {
    server = createServer(async (req, res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        calls.push({ origin: req.headers['x-fixture-origin'] as string, path: req.url!, auth: req.headers.authorization, body: body.startsWith('{') ? JSON.parse(body) : body });
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        res.writeHead(req.url === '/sink' ? 200 : status, { 'content-type': 'application/json', ...(status === 302 && req.url !== '/sink' ? { location: '/sink' } : {}) });
        res.end(JSON.stringify(payload));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });
afterEach(() => { globalThis.fetch = originalFetch; process.env = { ...originalEnvironment }; initLogger({ enabled: false }); });
function fixture() {
    delete process.env.TOOLPACK_TAVILY_API_KEY;
    delete process.env.TOOLPACK_BRAVE_API_KEY;
    delete process.env.TOOLPACK_SDK_LOG_ENABLED;
    delete process.env.TOOLPACK_SDK_LOG_FILE;
    delete process.env.TOOLPACK_SDK_LOG_LEVEL;
    calls = [];
    status = 200; delay = 0;
    payload = { results: [{ title: 'Public fixture', url: 'https://example.com/page', description: 'Description', highlights: ['Query highlight'] }] };
    globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        expect(['https://api.context.dev', 'https://api.tavily.com', 'https://api.search.brave.com', 'https://lite.duckduckgo.com']).toContain(url.origin);
        return originalFetch(origin + url.pathname + url.search, { ...init, headers: { ...init?.headers, 'x-fixture-origin': url.origin } });
    };
}

describe('Context native web.search HTTP integration', () => {
    it('uses the native request contract and Highlights', async () => {
        fixture();
        expect(JSON.parse(await webSearchTool.execute({ query: 'public fixture', max_results: 2 }, context()))).toEqual([{ title: 'Public fixture', link: 'https://example.com/page', snippet: 'Query highlight' }]);
        expect(calls).toEqual([{ origin: 'https://api.context.dev', path: '/v1/search', auth: `Bearer ${KEY}`, body: { query: 'public fixture', index: { id: 'web', highlights: {} }, limit: 2 } }]);
    });
    it.each([undefined, [], [''], ['  ']])('uses description for absent or blank Highlights %j', async highlights => {
        fixture();
        payload = { results: [{ title: 'Fixture', url: 'https://example.com', description: 'Description', ...(highlights === undefined ? {} : { highlights }) }] };
        expect(JSON.parse(await webSearchTool.execute({ query: 'fixture' }, context()))[0].snippet).toBe('Description');
    });
    it('returns an empty result without unrelated fallback', async () => {
        fixture(); payload = { results: [] };
        expect(JSON.parse(await webSearchTool.execute({ query: 'fixture' }, context()))).toEqual([]);
        expect(calls).toHaveLength(1);
    });
    it.each([302, 401, 429, 500])('contains provider failure %i without raw errors or unrelated fallback', async code => {
        fixture(); status = code; payload = { error: KEY };
        await expect(webSearchTool.execute({ query: 'fixture' }, context())).rejects.toThrow('Context search failed');
        expect(calls).toHaveLength(1);
    });
    it('honors its deadline before response headers', async () => {
        fixture(); delay = 50;
        await expect(webSearchTool.execute({ query: 'fixture', timeout: 10 }, context())).rejects.toThrow('Context search failed');
        expect(calls).toHaveLength(1);
    });
    it.each([{}, { results: null }, { results: [null] }, { results: [{ title: 'x', url: 'javascript:bad' }] }])('rejects malformed provider shape %j', async data => {
        fixture(); payload = data;
        await expect(webSearchTool.execute({ query: 'fixture' }, context())).rejects.toThrow('Context search failed');
        expect(calls).toHaveLength(1);
    });
    it.each([false, 7, {}, '${MISSING}', '${{ env.MISSING }}'])('rejects invalid configured credentials before network %j', async key => {
        fixture();
        await expect(webSearchTool.execute({ query: 'fixture' }, context(key))).rejects.toThrow('Context search key');
        expect(calls).toHaveLength(0);
    });
    it.each(['', '   ', null])('keeps disabled credentials out of Context requests %j', async key => {
        fixture();
        await webSearchTool.execute({ query: 'fixture' }, context(key));
        expect(calls.every(call => call.origin !== 'https://api.context.dev')).toBe(true);
    });
    it.each([0, 101, 1.5])('validates Context count and caps its backend maximum %j', async max_results => {
        fixture();
        if (max_results === 101) {
            await webSearchTool.execute({ query: 'fixture', max_results }, context());
            expect(calls).toHaveLength(1);
            expect(calls[0].body.limit).toBe(100);
        } else {
            await expect(webSearchTool.execute({ query: 'fixture', max_results }, context())).rejects.toThrow('Context search count');
            expect(calls).toHaveLength(0);
        }
    });
    it('preserves Tavily precedence and never sends Context key there', async () => {
        fixture(); payload = { results: [{ title: 'Tavily', url: 'https://example.com', content: 'Tavily excerpt' }] };
        const ctx = context(); Object.assign(ctx.config.webSearch, { tavilyApiKey: 'synthetic-tavily' });
        const result = JSON.parse(await webSearchTool.execute({ query: 'fixture' }, ctx));
        expect(result[0].snippet).toBe('Tavily excerpt');
        expect(calls[0].origin).toBe('https://api.tavily.com');
        expect(calls[0].body.api_key).toBe('synthetic-tavily');
        expect(JSON.stringify(calls)).not.toContain(KEY);
    });
    it('keeps independently saved credentials through native save/reload', async () => {
        fixture();
        const dir = mkdtempSync(join(tmpdir(), 'context-native-'));
        try {
            saveToolsConfig({ ...DEFAULT_TOOLS_CONFIG, additionalConfigurations: { webSearch: { contextDevApiKey: KEY, braveApiKey: '' }, sibling: { contextDevApiKey: 'different-synthetic-key' } } }, dir);
            const before = readFileSync(join(dir, 'toolpack.config.json'), 'utf8');
            const logPath = join(dir, 'debug.log');
            initLogger({ enabled: true, level: 'debug', filePath: logPath });
            const config = loadToolsConfig(dir);
            expect(readFileSync(logPath, 'utf8')).not.toContain(KEY);
            expect(readFileSync(logPath, 'utf8')).not.toContain('different-synthetic-key');
            expect(config.additionalConfigurations?.sibling.contextDevApiKey).toBe('different-synthetic-key');
            expect(JSON.parse(await webSearchTool.execute({ query: 'fixture' }, { ...context(), config: config.additionalConfigurations! }))[0].snippet).toBe('Query highlight');
            expect(calls[0].auth).toBe(`Bearer ${KEY}`);
            expect(readFileSync(join(dir, 'toolpack.config.json'), 'utf8')).toBe(before);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});
