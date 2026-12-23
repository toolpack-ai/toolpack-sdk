import * as cheerio from 'cheerio';
import { ToolDefinition, ToolContext } from '../../../types.js';
import { name, displayName, description, parameters, category } from './schema.js';
import { logDebug, logError, logWarn } from '../../../../providers/provider-logger.js';

const SEARCH_URL = 'https://lite.duckduckgo.com/lite/';
const USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0 Mobile/15E148 Safari/604.1';

interface SearchResult {
    title: string;
    link: string;
    snippet: string;
}

function parseDuckDuckGoLite(html: string, maxResults: number): SearchResult[] {
    logDebug('[web.search] Parsing DuckDuckGo Lite response');
    const $ = cheerio.load(html);
    const results: SearchResult[] = [];

    const links = $('a.result-link');
    links.each((_i, element) => {
        if (results.length >= maxResults) return;

        const a = $(element);
        const title = a.text().trim();
        const link = a.attr('href');

        let snippet = a.siblings('.result-snippet').text().trim();
        if (!snippet) {
            const parentText = a.parent().text();
            snippet = parentText.replace(title, '').trim();
        }

        if (title && link) {
            results.push({
                title,
                link,
                snippet: snippet.slice(0, 200),
            });
        }
    });
    return results;
}

// Map freshness string to numeric days for Tavily API
function mapFreshnessToDays(freshness?: string): number | undefined {
    if (!freshness) return undefined;
    switch (freshness) {
        case 'day': return 1;
        case 'week': return 7;
        case 'month': return 31;
        case 'year': return 365;
        default: return undefined;
    }
}

// Map freshness to Brave API format
function mapFreshnessToBrave(freshness?: string): string {
    if (!freshness) return '';
    switch (freshness) {
        case 'day': return 'pd';
        case 'week': return 'pw';
        case 'month': return 'pm';
        case 'year': return 'py';
        default: return '';
    }
}

async function searchContext(args: Record<string, any>, apiKey: unknown, ctx?: ToolContext): Promise<string> {
    if (typeof apiKey !== 'string' || apiKey.includes('${')) {
        throw new Error('Context search key must be a resolved string');
    }
    const requestedLimit = args.max_results ?? 5;
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
        throw new Error('Context search count must be an integer between 1 and 100');
    }
    const limit = Math.min(requestedLimit, 100);
    const controller = new AbortController();
    const abortFromParent = () => controller.abort(ctx?.signal?.reason);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const requestedTimeout = Number(args.timeout);
        const timeoutMs = Number.isInteger(requestedTimeout) && requestedTimeout > 0 && requestedTimeout <= 2147483647
            ? requestedTimeout : 30000;
        timer = setTimeout(() => controller.abort(), timeoutMs);
        if (ctx?.signal?.aborted) abortFromParent();
        else ctx?.signal?.addEventListener('abort', abortFromParent, { once: true });
        const response = await fetch('https://api.context.dev/v1/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey.trim()}` },
            body: JSON.stringify({ query: args.query, index: { id: 'web', highlights: {} }, limit }),
            redirect: 'error',
            signal: controller.signal,
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error('Context search failed');
        }
        const data = await response.json() as any;
        if (!Array.isArray(data?.results)) throw new Error('Context search failed');
        const results: SearchResult[] = data.results.slice(0, limit).map((result: any) => {
            if (typeof result?.title !== 'string' || typeof result.url !== 'string' ||
                (result.description != null && typeof result.description !== 'string') ||
                (result.highlights != null && (!Array.isArray(result.highlights) || result.highlights.some((text: unknown) => typeof text !== 'string')))) {
                throw new Error('Context search failed');
            }
            const url = new URL(result.url);
            if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Context search failed');
            return {
                title: result.title,
                link: result.url,
                snippet: result.highlights?.join('\n').trim() || result.description || '',
            };
        });
        return JSON.stringify(results, null, 2);
    } catch {
        throw new Error('Context search failed');
    } finally {
        clearTimeout(timer);
        ctx?.signal?.removeEventListener('abort', abortFromParent);
    }
}

async function execute(args: Record<string, any>, ctx?: ToolContext): Promise<string> {
    const query = args.query as string;
    const maxResults = (args.max_results || 5) as number;
    const includeAnswer = (args.include_answer || false) as boolean;
    const freshness = args.freshness as string | undefined;
    logDebug(`[web.search] execute query="${query}" max_results=${maxResults} includeAnswer=${includeAnswer} freshness=${freshness ?? 'none'}`);
    const timeoutMsg = `Request timed out after ${args.timeout || 30000}ms`;

    const getSignal = () => {
        const controller = new AbortController();
        const abortTimeout = setTimeout(() => controller.abort(), (args.timeout || 30000) as number);
        return { signal: controller.signal, clear: () => clearTimeout(abortTimeout) };
    };

    if (!query) {
        throw new Error('query is required');
    }

    // ctx.config is additionalConfigurations from the effective toolsConfig.
    // Fall back to env vars so the tool still works when invoked without ctx.
    const tavilyApiKey = (ctx?.config?.webSearch?.tavilyApiKey as string | undefined) ?? process.env.TOOLPACK_TAVILY_API_KEY;
    const braveApiKey = (ctx?.config?.webSearch?.braveApiKey as string | undefined) ?? process.env.TOOLPACK_BRAVE_API_KEY;

    if (tavilyApiKey) {
        logDebug(`[web.search] using Tavily API`);
        try {
            const { signal, clear } = getSignal();
            const freshnessInDays = mapFreshnessToDays(freshness);
            const tavilyRequest = {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    api_key: tavilyApiKey,
                    query: query,
                    max_results: maxResults,
                    include_answer: includeAnswer,
                    ...(freshnessInDays && { days: freshnessInDays }),
                }),
                signal,
            };
            logDebug(`[web.search] Tavily request=${JSON.stringify(tavilyRequest)}`);
            const response = await fetch('https://api.tavily.com/search', tavilyRequest).finally(clear);

            if (response.ok) {
                const data = await response.json() as any;
                if (data.results && data.results.length > 0) {
                    const results: SearchResult[] = data.results.map((r: any) => ({
                        title: r.title,
                        link: r.url,
                        snippet: r.content,
                    }));
                    
                    // If answer is included, return structured response with answer + results
                    if (includeAnswer && data.answer) {
                        return JSON.stringify({
                            answer: data.answer,
                            results
                        }, null, 2);
                    }
                    
                    return JSON.stringify(results, null, 2);
                }
            } else {
                logError(`[web.search] Tavily search failed with status ${response.status}`);
            }
        } catch (e) {
            logError(`[web.search] Tavily search failed, falling back: ${e}`);
        }
    }

    if (braveApiKey) {
        try {
            const { signal, clear } = getSignal();
            
            // If answer is requested, use 2-step Brave Summarizer flow
            if (includeAnswer) {
                // Map freshness to Brave format
                const braveFormat = mapFreshnessToBrave(freshness);
                const freshnessParam = braveFormat ? `&freshness=${braveFormat}` : '';
                
                // Step 1: Get web search results with summary flag
                const searchResponse = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(maxResults, 20)}&summary=1${freshnessParam}`, {
                    headers: {
                        'Accept': 'application/json',
                        'Accept-Encoding': 'gzip',
                        'X-Subscription-Token': braveApiKey,
                    },
                    signal,
                }).finally(clear);

                if (searchResponse.ok) {
                    const searchData = await searchResponse.json() as any;
                    const summaryKey = searchData.summarizer?.key;
                    
                    if (summaryKey && searchData.web?.results) {
                        // Step 2: Fetch the summary using the key
                        const { signal: signal2, clear: clear2 } = getSignal();
                        const summaryResponse = await fetch(`https://api.search.brave.com/res/v1/summarizer/search?key=${summaryKey}`, {
                            headers: {
                                'Accept': 'application/json',
                                'X-Subscription-Token': braveApiKey,
                            },
                            signal: signal2,
                        }).finally(clear2);

                        if (summaryResponse.ok) {
                            const summaryData = await summaryResponse.json() as any;
                            const results: SearchResult[] = searchData.web.results.slice(0, maxResults).map((r: any) => ({
                                title: r.title,
                                link: r.url,
                                snippet: r.description,
                            }));
                            
                            // Extract answer from summary
                            const answer = summaryData.summary?.map((s: any) => s.data).join('\n') || summaryData.title;
                            
                            return JSON.stringify({
                                answer,
                                results
                            }, null, 2);
                        }
                    }
                    
                    // Fallback: return results without summary if summary failed
                    if (searchData.web?.results) {
                        const results: SearchResult[] = searchData.web.results.slice(0, maxResults).map((r: any) => ({
                            title: r.title,
                            link: r.url,
                            snippet: r.description,
                        }));
                        return JSON.stringify(results, null, 2);
                    }
                }
            } else {
                // Map freshness to Brave format
                const braveFormat = mapFreshnessToBrave(freshness);
                const freshnessParam = braveFormat ? `&freshness=${braveFormat}` : '';
                
                // Standard search without answer
                const response = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(maxResults, 20)}${freshnessParam}`, {
                    headers: {
                        'Accept': 'application/json',
                        'Accept-Encoding': 'gzip',
                        'X-Subscription-Token': braveApiKey,
                    },
                    signal,
                }).finally(clear);

                if (response.ok) {
                    const data = await response.json() as any;
                    if (data.web?.results && data.web.results.length > 0) {
                        const results: SearchResult[] = data.web.results.slice(0, maxResults).map((r: any) => ({
                            title: r.title,
                            link: r.url,
                            snippet: r.description,
                        }));
                        return JSON.stringify(results, null, 2);
                    }
                }
            }
        } catch (e) {
            logWarn(`[web.search] Brave search failed, falling back: ${e}`);
        }
    }

    const contextApiKey = ctx?.config?.webSearch?.contextDevApiKey;
    if (contextApiKey != null && (typeof contextApiKey !== 'string' || contextApiKey.trim())) {
        return searchContext(args, contextApiKey, ctx);
    }

    // 3. Final Fallback to DuckDuckGo Lite HTTP

    const { signal, clear } = getSignal();
    let response;
    try {
        response = await fetch(SEARCH_URL, {
            method: 'POST',
            headers: {
                'User-Agent': USER_AGENT,
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': 'https://lite.duckduckgo.com',
                'Referer': 'https://lite.duckduckgo.com/',
            },
            body: new URLSearchParams({ q: query }).toString(),
            signal,
        });
    } catch (e: any) {
        if (e.name === 'AbortError') throw new Error(timeoutMsg);
        throw e;
    } finally {
        clear();
    }

    if (response.ok) {
        const html = await response.text();
        const results = parseDuckDuckGoLite(html, maxResults);

        if (results.length > 0) {
            return JSON.stringify(results, null, 2);
        }
    }

    // Graceful Error when all providers fail
    return JSON.stringify({
        error: 'search_unavailable',
        message: `Search failed to find results for "${query}" across all providers.`,
        suggestion: 'Please configure a search provider API key (tavilyApiKey or braveApiKey) in toolpack.config.json under tools.additionalConfigurations.webSearch.',
    });
}

export const webSearchTool: ToolDefinition = {
    name,
    displayName,
    description,
    parameters,
    category,
    execute,
};
