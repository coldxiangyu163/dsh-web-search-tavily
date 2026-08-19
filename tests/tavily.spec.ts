import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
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

function streamResponse(chunks: string[], cancel?: (reason: unknown) => void): Response {
  const encoder = new TextEncoder()
  const source: UnderlyingDefaultSource<Uint8Array> = {
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
    ...(cancel === undefined ? {} : { cancel }),
  }
  return new Response(new ReadableStream<Uint8Array>(source))
}

function rejectingStreamResponse(error: unknown, init?: ResponseInit): Response {
  return new Response(new ReadableStream<Uint8Array>({
    pull() {
      return Promise.reject(error)
    },
  }), init)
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

let loaderContext: Context | undefined
let loaderRoot: string | undefined
const servers: Server[] = []

beforeEach(() => {
  vi.stubEnv('TAVILY_API_KEY', '')
})

afterEach(async () => {
  await loaderContext?.fiber.dispose()
  loaderContext = undefined
  if (loaderRoot !== undefined) await rm(loaderRoot, { recursive: true, force: true })
  loaderRoot = undefined
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => error === undefined ? resolve() : reject(error))
  })))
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

  it('does not expose credentials embedded in a malformed keyless endpoint', () => {
    expect.assertions(4)
    const raw = 'https://user:tvly-secret@['
    try {
      resolveBaseURL(raw, false)
    } catch (error: unknown) {
      const message = (error as Error).message
      expect(message).toBe('Tavily baseURL is invalid')
      expect(message).not.toContain(raw)
      expect(message).not.toContain('tvly-secret')
      expect(message).not.toContain('user')
    }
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

  it('maps network, timeout, invalid JSON, wrong shape, and an empty body', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new TypeError('offline'))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('Tavily search request failed: TypeError: offline')

    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new DOMException('timeout', 'TimeoutError'))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('Tavily search timed out after 10000ms')

    vi.stubGlobal('fetch', vi.fn(async () => new Response('not-json')))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('unprocessable response body')

    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ results: {} })))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('response.results must be an array')

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null)))
    await expect(provider().search({ query: 'q' })).rejects.toThrow('unprocessable response body')
  })

  it('rejects a real redirect without contacting its target', async () => {
    let targetRequests = 0
    const server = createServer((request, response) => {
      if (request.url === '/target') {
        targetRequests += 1
        response.end(JSON.stringify({ results: [] }))
        return
      }
      response.writeHead(302, { location: '/target' })
      response.end()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    servers.push(server)
    const address = server.address() as AddressInfo

    await expect(provider({
      apiKey: 'credential',
      baseURL: `http://127.0.0.1:${String(address.port)}`,
    }).search({ query: 'q' })).rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
    expect(targetRequests).toBe(0)
  })

  it('enforces the response byte bound while streaming and cancels oversized bodies', async () => {
    const valid = '{"results":[]}'
    const exact = valid + ' '.repeat(TAVILY_MAX_RESPONSE_BYTES - valid.length)
    vi.stubGlobal('fetch', vi.fn(async () => streamResponse([
      exact.slice(0, TAVILY_MAX_RESPONSE_BYTES / 2),
      exact.slice(TAVILY_MAX_RESPONSE_BYTES / 2),
    ])))
    await expect(provider().search({ query: 'q' })).resolves.toEqual({ sources: [], truncated: false })

    const cancel = vi.fn()
    const bytes = new TextEncoder().encode(exact + ' ')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
      },
      cancel,
    }))))
    await expect(provider().search({ query: 'q' })).rejects.toThrow(/response exceeds/)
    expect(cancel).toHaveBeenCalledOnce()

    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
      headers: { 'content-length': String(TAVILY_MAX_RESPONSE_BYTES + 1) },
    })))
    await expect(provider().search({ query: 'q' })).rejects.toThrow(/response exceeds/)

    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, {
      headers: { 'content-length': String(TAVILY_MAX_RESPONSE_BYTES + 1) },
    })))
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
    const abort = new DOMException('aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(abort)))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))

    vi.stubGlobal('fetch', vi.fn(async () => rejectingStreamResponse(abort)))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))

    vi.stubGlobal('fetch', vi.fn(async () => rejectingStreamResponse(abort, { status: 500 })))
    await expect(provider().search({ query: 'q' }))
      .rejects.toThrow(expect.objectContaining({ code: 'WEB_ABORTED' }))
  })

  it('cancels a pending response body when the provider times out', async () => {
    const cancel = vi.fn(() => {
      throw new Error('underlying cancellation failed')
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start() {},
      cancel,
    }))))

    await expect(provider({ timeoutMs: 5 }).search({ query: 'q' }))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR', message: 'Tavily search timed out after 5ms' })
    expect(cancel).toHaveBeenCalledOnce()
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
  it('boots omitted bundle defaults through the real Loader in keyless mode', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)
    loaderRoot = await mkdtemp(join(tmpdir(), 'dsh-tavily-loader-'))
    const configPath = join(loaderRoot, 'cordis.yml')
    await writeFile(configPath, [
      '- id: web',
      "  name: 'test-web'",
      '  config:',
      '    searchProvider: tavily',
      '- id: tavily',
      "  name: '@coldxiangyu163/dsh-web-search-tavily'",
      '',
    ].join('\n'))

    const ctx = new Context()
    loaderContext = ctx
    ctx.baseUrl = pathToFileURL(loaderRoot).href + '/'
    await ctx.plugin(Loader)
    ctx.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['test-web', WebRuntime],
      ['@coldxiangyu163/dsh-web-search-tavily', plugin],
    ])
    ctx.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof ctx.loader.internal>
    await ctx.loader.create({
      name: 'cordis:include',
      config: { path: pathToFileURL(configPath).href },
    })
    await ctx.loader.await()

    await expect(ctx.web.search({ query: 'loader-defaults' }))
      .resolves.toEqual({ sources: [], truncated: false })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.tavily.com/search')
    expect(init.headers).toMatchObject({ 'x-tavily-access-mode': 'keyless' })
    expect(JSON.parse(init.body as string)).toMatchObject({
      search_depth: 'basic',
      max_results: 5,
      chunks_per_source: 3,
    })
  })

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

  it('treats the credentials seam as authoritative over the launch environment', async () => {
    vi.stubEnv('TAVILY_API_KEY', 'environment-key')
    const fetchMock = vi.fn(async () => jsonResponse({ results: [] }))
    vi.stubGlobal('fetch', fetchMock)

    const configured = new Context()
    await configured.plugin(WebRuntime, { searchProvider: 'tavily' })
    await configured.plugin(MemoryCredentials, 'credential-key')
    await configured.plugin(plugin, { apiKeyEnv: 'TAVILY_API_KEY' })
    await configured.web.search({ query: 'configured' })

    const missing = new Context()
    await missing.plugin(WebRuntime, { searchProvider: 'tavily' })
    await missing.plugin(MemoryCredentials)
    await missing.plugin(plugin, { apiKeyEnv: 'TAVILY_API_KEY' })
    await missing.web.search({ query: 'missing' })

    const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit]>
    expect((calls[0]![1].headers as Record<string, string>).authorization).toBe('Bearer credential-key')
    expect((calls[1]![1].headers as Record<string, string>)['x-tavily-access-mode']).toBe('keyless')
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
