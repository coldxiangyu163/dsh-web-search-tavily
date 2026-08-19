import { WebError } from '@deepseek-ai/dsh-web'
import type {
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from '@deepseek-ai/dsh-web'
import type { TavilyResult, TavilySearchRequestBody, TavilySearchResponse } from './types.js'
import { parseTavilyResponse, tavilyErrorDetail } from './wire.js'

export const TAVILY_PROVIDER_ID = 'tavily'
export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com'
export const TAVILY_DEFAULT_SEARCH_DEPTH = 'basic' as const
export const TAVILY_DEFAULT_NUM_RESULTS = 5
export const TAVILY_DEFAULT_CHUNKS_PER_SOURCE = 3
export const TAVILY_DEFAULT_TIMEOUT_MS = 30_000
export const TAVILY_MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const USER_AGENT = '@coldxiangyu163/dsh-web-search-tavily/0.1.0'

export interface TavilySearchProviderOptions {
  apiKey?: string
  resolveApiKey?: () => Promise<string | undefined>
  baseURL: string
  searchDepth: 'basic' | 'advanced'
  numResults: number
  chunksPerSource: number
  timeoutMs: number
}

function nonBlank(value: string | null | undefined): string | undefined {
  const normalized = value?.trim()
  return normalized === undefined || normalized.length === 0 ? undefined : normalized
}

export function mapTavilyResult(result: TavilyResult): WebSearchSource {
  const title = nonBlank(result.title)
  const snippet = nonBlank(result.content)
  const publishedAt = nonBlank(result.published_date)
  return {
    url: result.url,
    ...(title === undefined ? {} : { title }),
    ...(snippet === undefined ? {} : { snippet }),
    ...(publishedAt === undefined ? {} : { publishedAt }),
  }
}

export function mapTavilyResponse(response: TavilySearchResponse): WebSearchResult {
  return {
    sources: response.results.map(mapTavilyResult),
    truncated: false,
  }
}

export function resolveBaseURL(baseURL: string | undefined, allowCustom: boolean): string {
  const raw = baseURL ?? TAVILY_DEFAULT_BASE_URL
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new WebError(`Tavily baseURL is invalid: ${JSON.stringify(raw)}`, 'WEB_PROVIDER_ERROR')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new WebError('Tavily baseURL must not contain credentials, query, or fragment', 'WEB_PROVIDER_ERROR')
  }
  const canonical = parsed.href.replace(/\/+$/u, '')
  if (canonical === TAVILY_DEFAULT_BASE_URL) return canonical
  if (!allowCustom) {
    throw new WebError(
      `custom Tavily baseURL ${JSON.stringify(canonical)} is disabled; set allowCustomBaseURL: true to trust it`,
      'WEB_PROVIDER_ERROR',
    )
  }
  if (parsed.protocol !== 'https:') {
    throw new WebError('custom Tavily baseURL must use HTTPS', 'WEB_PROVIDER_ERROR')
  }
  return canonical
}

export function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function responseSizeError(): RangeError {
  return new RangeError(`response exceeds ${TAVILY_MAX_RESPONSE_BYTES} bytes`)
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>, reason: unknown): void {
  void reader.cancel(reason).catch(() => undefined)
}

async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length')
  if (length !== null && /^\d+$/u.test(length) && Number(length) > TAVILY_MAX_RESPONSE_BYTES) {
    const error = responseSizeError()
    if (response.body !== null) cancelReader(response.body.getReader(), error)
    throw error
  }

  if (response.body === null) return JSON.parse('') as unknown
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let canRelease = true
  try {
    while (true) {
      let next: ReadableStreamReadResult<Uint8Array>
      try {
        next = await abortable(reader.read(), signal)
      } catch (error: unknown) {
        if (signal.aborted) {
          canRelease = false
          cancelReader(reader, signal.reason)
        }
        throw error
      }
      if (next.done) break
      total += next.value.byteLength
      if (total > TAVILY_MAX_RESPONSE_BYTES) {
        const error = responseSizeError()
        canRelease = false
        cancelReader(reader, error)
        throw error
      }
      chunks.push(next.value)
    }
  } finally {
    if (canRelease) reader.releaseLock()
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown
}

function timeoutError(timeoutMs: number, cause: unknown): WebError {
  return new WebError(
    `Tavily search timed out after ${timeoutMs}ms`,
    'WEB_PROVIDER_ERROR',
    { cause },
  )
}

function abortError(signal: AbortSignal | undefined, cause: unknown): WebError {
  return new WebError(
    'Tavily search aborted',
    'WEB_ABORTED',
    { cause: signal?.aborted === true ? signal.reason : cause },
  )
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TimeoutError'
}

function mappedInterruption(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  operationSignal: AbortSignal,
  timeoutMs: number,
): WebError | undefined {
  if (callerSignal?.aborted === true) return abortError(callerSignal, error)
  if (operationSignal.aborted && isTimeoutError(operationSignal.reason)) {
    return timeoutError(timeoutMs, operationSignal.reason)
  }
  if (isTimeoutError(error)) return timeoutError(timeoutMs, error)
  if (isAbortError(error)) return abortError(callerSignal, error)
  return undefined
}

export class TavilySearchProvider implements WebSearchProvider {
  readonly id = TAVILY_PROVIDER_ID

  constructor(private readonly options: () => TavilySearchProviderOptions) {}

  available(): boolean {
    return true
  }

  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const options = this.options()
    const operationSignal = withTimeout(signal, options.timeoutMs)
    let apiKey: string | undefined
    try {
      apiKey = nonBlank(options.apiKey)
        ?? nonBlank(await abortable(options.resolveApiKey?.() ?? Promise.resolve(undefined), operationSignal))
    } catch (error: unknown) {
      const interruption = mappedInterruption(error, signal, operationSignal, options.timeoutMs)
      if (interruption !== undefined) throw interruption
      throw new WebError(
        `Tavily search credential resolution failed: ${String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      ...(apiKey === undefined
        ? { 'x-tavily-access-mode': 'keyless' }
        : { authorization: `Bearer ${apiKey}` }),
    }
    const body: TavilySearchRequestBody = {
      query: request.query,
      search_depth: options.searchDepth,
      max_results: request.maxResults ?? options.numResults,
      chunks_per_source: options.chunksPerSource,
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    }

    let response: Response
    try {
      response = await fetch(`${options.baseURL}/search`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(body),
        signal: operationSignal,
      })
    } catch (error: unknown) {
      const interruption = mappedInterruption(error, signal, operationSignal, options.timeoutMs)
      if (interruption !== undefined) throw interruption
      throw new WebError(
        `Tavily search request failed: ${String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    }

    if (!response.ok) {
      let message = `Tavily API error (HTTP ${response.status})`
      try {
        const detail = tavilyErrorDetail(await responseJson(response, operationSignal))
        if (detail !== undefined && detail.length > 0) message = detail
      } catch (error: unknown) {
        const interruption = mappedInterruption(error, signal, operationSignal, options.timeoutMs)
        if (interruption !== undefined) throw interruption
      }
      throw new WebError(message, 'WEB_PROVIDER_ERROR')
    }

    try {
      const payload = parseTavilyResponse(await responseJson(response, operationSignal))
      return mapTavilyResponse(payload)
    } catch (error: unknown) {
      const interruption = mappedInterruption(error, signal, operationSignal, options.timeoutMs)
      if (interruption !== undefined) throw interruption
      throw new WebError(
        `Tavily returned an unprocessable response body: ${String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    }
  }
}
