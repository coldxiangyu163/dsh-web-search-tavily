import type { TavilyResult, TavilySearchResponse } from './types.js'

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${path} must be an object`)
  }
  return value as Record<string, unknown>
}

function optionalString(value: unknown, path: string): string | null | undefined {
  if (value === undefined || value === null) return value
  if (typeof value !== 'string') throw new TypeError(`${path} must be a string or null`)
  return value
}

function parseResult(value: unknown, index: number): TavilyResult {
  const path = `results[${index}]`
  const item = record(value, path)
  if (typeof item.url !== 'string' || item.url.length === 0) {
    throw new TypeError(`${path}.url must be a non-empty string`)
  }
  let url: URL
  try {
    url = new URL(item.url)
  } catch {
    throw new TypeError(`${path}.url must be an absolute HTTP(S) URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`${path}.url must be an absolute HTTP(S) URL`)
  }

  const title = optionalString(item.title, `${path}.title`)
  const content = optionalString(item.content, `${path}.content`)
  const publishedDate = optionalString(item.published_date, `${path}.published_date`)
  if (item.score !== undefined && item.score !== null
    && (typeof item.score !== 'number' || !Number.isFinite(item.score))) {
    throw new TypeError(`${path}.score must be a finite number or null`)
  }

  return {
    url: item.url,
    ...(title === undefined ? {} : { title }),
    ...(content === undefined ? {} : { content }),
    ...(item.score === undefined ? {} : { score: item.score as number | null }),
    ...(publishedDate === undefined ? {} : { published_date: publishedDate }),
  }
}

/** Validate Tavily's untrusted success payload before it reaches the web seam. */
export function parseTavilyResponse(value: unknown): TavilySearchResponse {
  const body = record(value, 'response')
  if (!Array.isArray(body.results)) throw new TypeError('response.results must be an array')
  return { results: body.results.map(parseResult) }
}

/** Extract a safe provider detail from Tavily's varying error envelopes. */
export function tavilyErrorDetail(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  if (typeof body.detail === 'string') return body.detail
  if (body.detail !== null && typeof body.detail === 'object' && !Array.isArray(body.detail)) {
    const detail = body.detail as Record<string, unknown>
    if (typeof detail.error === 'string') return detail.error
    if (typeof detail.message === 'string') return detail.message
  }
  if (typeof body.error === 'string') return body.error
  if (body.error !== null && typeof body.error === 'object' && !Array.isArray(body.error)) {
    const error = body.error as Record<string, unknown>
    if (typeof error.message === 'string') return error.message
  }
  return typeof body.message === 'string' ? body.message : undefined
}
