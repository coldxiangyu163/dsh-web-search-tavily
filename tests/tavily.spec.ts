import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import CredentialProvider from '@deepseek-ai/dsh-credentials'
import type {
  CredentialInfo,
  CredentialRef,
  ResolvedCredential,
} from '@deepseek-ai/dsh-credentials'
import WebRuntime from '@deepseek-ai/dsh-web'
import * as plugin from '../src/index.js'
import {
  mapTavilyResponse,
  mapTavilyResult,
  parseTavilyResponse,
  resolveBaseURL,
  TavilySearchProvider,
  tavilyErrorDetail,
  TAVILY_MAX_RESPONSE_BYTES,
} from '../src/index.js'
import type { TavilySearchProviderOptions } from '../src/index.js'

const defaultOptions = {
  baseURL: 'https://api.tavily.test',
  searchDepth: 'basic' as const,
  numResults: 5,
  chunksPerSource: 3,
  timeoutMs: 10_000,
}

function provider(overrides: Partial<TavilySearchProviderOptions> = {}): TavilySearchProvider {
  return new TavilySearchProvider(() => ({ ...options(), ...overrides }))
}

function options() {
  return { ...defaultOptions }
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  })
}

class MemoryCredentials extends CredentialProvider {
  constructor(ctx: Context, private readonly value?: string) {
    super(ctx)
  }

  override resolve(_ref: CredentialRef): Promise<ResolvedCredential | undefined> {
    return Promise.resolve(this.value === undefined ? undefined : { value: this.value, source: 'memory' })
  }

  override describe(_ref: CredentialRef): Promise<CredentialInfo> {
    return Promise.resolve({ configured: this.value !== undefined, writable: false })
  }

  override set(_ref: CredentialRef, _value: string): Promise<void> {
    return Promise.reject(new Error('read-only'))
  }

  override unset(_ref: CredentialRef): Promise<void> {
    return Promise.reject(new Error('read-only'))
  }
}

beforeEach(() => {
  vi.stubEnv('TAVILY_API_KEY', '')
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('strict Tavily wire parsing', () => {
  it('validates and maps ranked sources while ignoring generated answers', () => {
    const parsed = parseTavilyResponse({
      answer: 'must stay outside model context',
      results: [
        {
          url: 'https://a.test/path',
          title: ' A ',
          content: ' first ',
          score: 0.9,
          published_date: ' 2026-01-01 ',
          unknown: true,
        },
        { url: 'http://b.test', title: null, content: null, score: null, published_date: null },
        { url: 'https://c.test' },
      ],
    })
    expect(mapTavilyResponse(parsed)).toEqual({
      sources: [
        { url: 'https://a.test/path', title: 'A', snippet: 'first', publishedAt: '2026-01-01' },
        { url: 'http://b.test' },
        { url: 'https://c.test' },
      ],
      truncated: false,
    })
    expect(mapTavilyResult({ url: 'https://blank.test', title: '', content: ' ', published_date: '' }))
      .toEqual({ url: 'https://blank.test' })
  })

  it.each([
    [null, 'response must be an object'],
    [[], 'response must be an object'],
    [{}, 'response.results must be an array'],
    [{ results: {} }, 'response.results must be an array'],
    [{ results: [null] }, 'results[0] must be an object'],
    [{ results: [{}] }, 'results[0].url must be a non-empty string'],
    [{ results: [{ url: 42 }] }, 'results[0].url must be a non-empty string'],
    [{ results: [{ url: 'relative' }] }, 'results[0].url must be an absolute HTTP(S) URL'],
    [{ results: [{ url: 'javascript:alert(1)' }] }, 'results[0].url must be an absolute HTTP(S) URL'],
    [{ results: [{ url: 'https://a.test', title: 1 }] }, 'results[0].title must be a string or null'],
    [{ results: [{ url: 'https://a.test', content: [] }] }, 'results[0].content must be a string or null'],
    [{ results: [{ url: 'https://a.test', published_date: false }] }, 'results[0].published_date must be a string or null'],
    [{ results: [{ url: 'https://a.test', score: 'high' }] }, 'results[0].score must be a finite number or null'],
    [{ results: [{ url: 'https://a.test', score: Number.NaN }] }, 'results[0].score must be a finite number or null'],
  ])('rejects malformed payload %#', (body, message) => {
    expect(() => parseTavilyResponse(body)).toThrow(message)
  })

  it.each([
    [{ detail: 'detail' }, 'detail'],
    [{ detail: { error: 'detail error' } }, 'detail error'],
    [{ detail: { message: 'detail message' } }, 'detail message'],
    [{ error: 'error' }, 'error'],
    [{ error: { message: 'error message' } }, 'error message'],
    [{ message: 'message' }, 'message'],
    [{ detail: {}, error: {}, message: 1 }, undefined],
    [null, undefined],
    [[], undefined],
  ])('extracts safe error detail from %j', (body, detail) => {
    expect(tavilyErrorDetail(body)).toBe(detail)
  })
})

describe('base URL policy', () => {
  it('normalizes the official endpoint and trusted custom HTTPS endpoints', () => {
    expect(resolveBaseURL(undefined, false)).toBe('https://api.tavily.com')
    expect(resolveBaseURL('https://api.tavily.com:443/', false)).toBe('https://api.tavily.com')
    expect(resolveBaseURL('https://proxy.test/v1///', true)).toBe('https://proxy.test/v1')
  })

  it.each([
    ['not a URL', false, 'Tavily baseURL is invalid'],
    ['https://user:pass@api.tavily.com', true, 'must not contain credentials'],
    ['https://api.tavily.com?q=1', true, 'must not contain credentials'],
    ['https://api.tavily.com/#x', true, 'must not contain credentials'],
    ['https://proxy.test', false, 'custom Tavily baseURL'],
    ['http://proxy.test', true, 'must use HTTPS'],
  ])('rejects unsafe endpoint %s', (url, allow, message) => {
    expect(() => resolveBaseURL(url, allow)).toThrow(message)
  })
})

describe('provider requests', () => {
  it('sends a bounded keyless request and preserves Tavily order', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      results: [
        { url: 'https://a.test', title: 'A', content: 'one', score: 0.9 },
        { url: 'https://b.test', title: 'B', content: 'two', score: 0.1 },
      ],
    }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(provider().search({ query: 'agents', maxResults: 2 })).resolves.toMatchObject({
      sources: [{ url: 'https://a.test' }, { url: 'https://b.test' }],
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.tavily.test/search')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.headers).toMatchObject({
      'x-tavily-access-mode': 'keyless',
      accept: 'application/json',
      'content-type': 'application/json',
    })
    expect((init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(JSON.parse(init.body as string)).toEqual({
      query: 'agents',
      search_depth: 'basic',
      max_results: 2,
      chunks_per_source: 3,
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    })
  })

  it('prefers a literal key and otherwise resolves one per search', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const resolveApiKey = vi.fn(async () => 'rotated')

    await provider({ apiKey: ' literal ', resolveApiKey }).search({ query: 'literal' })
    expect(resolveApiKey).not.toHaveBeenCalled()
    const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit]>
    const first = calls[0]!
    expect((first[1].headers as Record<string, string>).authorization).toBe('Bearer literal')

    await provider({ apiKey: ' ', resolveApiKey }).search({ query: 'resolved' })
    expect(resolveApiKey).toHaveBeenCalledOnce()
    const second = calls[1]!
    expect((second[1].headers as Record<string, string>).authorization).toBe('Bearer rotated')
    expect(JSON.parse(second[1].body as string).max_results).toBe(5)
  })
})

describe('provider failures and cancellation', () => {
  it.each([
    [{ error: 'top' }, 'top'],
    [{ error: { message: 'nested' } }, 'nested'],
    [{ detail: 'detail' }, 'detail'],
    [{}, 'Tavily API error (HTTP 401)'],
  ])('maps HTTP error detail from %j', async (body, message) => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body, { status: 401 })))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_ERROR', message }))
  })

  it('falls back to HTTP status for malformed error bodies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json', { status: 502 })))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('Tavily API error (HTTP 502)')
  })

  it('maps network, redirect, invalid JSON, wrong shape, and oversized bodies', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('Tavily search request failed: TypeError: offline')

    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new DOMException('timeout', 'TimeoutError'))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('Tavily search timed out after 10000ms')

    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('redirect mode is set to error'))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow(/redirect mode is set to error/)

    vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json')))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('unprocessable response body')

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: {} })))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('response.results must be an array')

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      headers: { 'content-length': String(TAVILY_MAX_RESPONSE_BYTES + 1) },
    })))
    await expect(provider().search({ query: 'q' })).rejects.toThrow(/response exceeds/)

    vi.stubGlobal('fetch', vi.fn(async () => new Response(`"${'x'.repeat(TAVILY_MAX_RESPONSE_BYTES)}"`)))
    await expect(provider().search({ query: 'q' })).rejects.toThrow(/response exceeds/)
  })

  it('maps credential resolution failures and cancellation', async () => {
    await expect(provider({ resolveApiKey: async () => { throw new Error('vault down') } }).search({ query: 'q' }))
      .rejects.toThrow('Tavily search credential resolution failed: Error: vault down')

    const controller = new AbortController()
    controller.abort(new Error('caller stopped'))
    await expect(provider().search({ query: 'q' }, controller.signal))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED', message: 'Tavily search aborted' }))
  })

  it('preserves aborts from fetch and both response-body paths', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new DOMException('aborted', 'AbortError'))))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: new Headers(),
      text: () => Promise.reject(new DOMException('aborted', 'AbortError')),
    }) as Response))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 500,
      headers: new Headers(),
      text: () => Promise.reject(new DOMException('aborted', 'AbortError')),
    }) as Response))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('enforces a provider timeout during fetch and credential resolution', async () => {
    vi.stubGlobal('fetch', vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    })))
    await expect(provider({ timeoutMs: 5 }).search({ query: 'q' }))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: 'Tavily search timed out after 5ms' })

    await expect(provider({
      timeoutMs: 5,
      resolveApiKey: () => new Promise(() => {}),
    }).search({ query: 'q' }))
      .rejects.toThrow(/timed out/)
  })
})

describe('Cordis plugin composition', () => {
  it('registers and disposes against the rc.7 web seam in keyless mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: [] })))
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { searchProvider: 'tavily' })
    const fiber = await ctx.plugin(plugin, {})
    await expect(ctx.web.search({ query: 'q' })).resolves.toEqual({ sources: [], truncated: false })
    expect('default' in plugin).toBe(false)
    await fiber.dispose()
    await expect(ctx.web.search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
  })

  it('uses the credentials seam before the launch environment', async () => {
    vi.stubEnv('TAVILY_API_KEY', 'environment-key')
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { searchProvider: 'tavily' })
    await ctx.plugin(MemoryCredentials, 'credential-key')
    await ctx.plugin(plugin, { apiKeyEnv: 'TAVILY_API_KEY' })
    await ctx.web.search({ query: 'q' })
    const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit]>
    const first = calls[0]!
    expect((first[1].headers as Record<string, string>).authorization).toBe('Bearer credential-key')
  })

  it('covers direct default, blank, and literal plugin configuration', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)

    const keyless = new Context()
    await keyless.plugin(WebRuntime, { searchProvider: 'tavily' })
    plugin.apply(keyless, {})
    await keyless.web.search({ query: 'default' })

    const blank = new Context()
    await blank.plugin(WebRuntime, { searchProvider: 'tavily' })
    await blank.plugin(MemoryCredentials)
    plugin.apply(blank, { apiKey: '  ' })
    await blank.web.search({ query: 'blank' })

    const literal = new Context()
    await literal.plugin(WebRuntime, { searchProvider: 'tavily' })
    plugin.apply(literal, { apiKey: ' direct ' })
    await literal.web.search({ query: 'literal' })

    const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit]>
    expect((calls[0]![1].headers as Record<string, string>)['x-tavily-access-mode']).toBe('keyless')
    expect((calls[1]![1].headers as Record<string, string>)['x-tavily-access-mode']).toBe('keyless')
    expect((calls[2]![1].headers as Record<string, string>).authorization).toBe('Bearer direct')
  })

  it('falls back to the launch environment and threads config', async () => {
    vi.stubEnv('CUSTOM_TAVILY_KEY', 'environment-key')
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    await ctx.plugin(WebRuntime, { searchProvider: 'tavily' })
    await ctx.plugin(plugin, {
      apiKeyEnv: 'CUSTOM_TAVILY_KEY',
      baseURL: 'https://proxy.test/v1',
      allowCustomBaseURL: true,
      searchDepth: 'advanced',
      numResults: 7,
      chunksPerSource: 2,
      timeoutMs: 2_000,
    })
    await ctx.web.search({ query: 'q' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://proxy.test/v1/search')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer environment-key')
    expect(JSON.parse(init.body as string)).toMatchObject({
      search_depth: 'advanced',
      max_results: 7,
      chunks_per_source: 2,
    })
  })
})
