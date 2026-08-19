import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import type {} from '@deepseek-ai/dsh-web'
import z from '@deepseek-ai/schemastery'
import {
  resolveBaseURL,
  TavilySearchProvider,
  TAVILY_DEFAULT_CHUNKS_PER_SOURCE,
  TAVILY_DEFAULT_NUM_RESULTS,
  TAVILY_DEFAULT_SEARCH_DEPTH,
  TAVILY_DEFAULT_TIMEOUT_MS,
} from './provider.js'

export {
  mapTavilyResponse,
  mapTavilyResult,
  resolveBaseURL,
  TavilySearchProvider,
  TAVILY_DEFAULT_BASE_URL,
  TAVILY_DEFAULT_CHUNKS_PER_SOURCE,
  TAVILY_DEFAULT_NUM_RESULTS,
  TAVILY_DEFAULT_SEARCH_DEPTH,
  TAVILY_DEFAULT_TIMEOUT_MS,
  TAVILY_MAX_RESPONSE_BYTES,
  TAVILY_PROVIDER_ID,
  withTimeout,
} from './provider.js'
export type { TavilySearchProviderOptions } from './provider.js'
export { parseTavilyResponse, tavilyErrorDetail } from './wire.js'
export type { TavilyResult, TavilySearchResponse } from './types.js'

export const name = 'web-search-tavily'
export const inject = ['web']
export const DEFAULT_API_KEY_ENV = 'TAVILY_API_KEY'

export interface Config {
  apiKey?: string
  apiKeyEnv?: string
  baseURL?: string
  allowCustomBaseURL?: boolean
  searchDepth?: 'basic' | 'advanced'
  numResults?: number
  chunksPerSource?: number
  timeoutMs?: number
}

export const Config: z<Config> = z.object({
  apiKey: z.string().role('secret'),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV),
  baseURL: z.string(),
  allowCustomBaseURL: z.boolean().default(false),
  searchDepth: z.union(['basic', 'advanced'] as const).default(TAVILY_DEFAULT_SEARCH_DEPTH),
  numResults: z.number().step(1).min(1).max(20).default(TAVILY_DEFAULT_NUM_RESULTS),
  chunksPerSource: z.number().step(1).min(1).max(3).default(TAVILY_DEFAULT_CHUNKS_PER_SOURCE),
  timeoutMs: z.number().step(1).min(1).default(TAVILY_DEFAULT_TIMEOUT_MS),
})

export function apply(ctx: Context, config: Config): void {
  const apiKeyEnv = credentialRef(config.apiKeyEnv ?? DEFAULT_API_KEY_ENV)
  const literalApiKey = config.apiKey?.trim()
  const baseURL = resolveBaseURL(config.baseURL, config.allowCustomBaseURL === true)

  ctx.web.registerSearchProvider(new TavilySearchProvider(() => ({
    ...(literalApiKey === undefined || literalApiKey.length === 0 ? {} : { apiKey: literalApiKey }),
    resolveApiKey: async () => {
      const credentials = ctx.get('credentials')
      if (credentials !== undefined) return (await credentials.resolve(apiKeyEnv))?.value
      const ambient = launchEnvironmentOf(ctx).get(apiKeyEnv)
      return ambient?.value
    },
    baseURL,
    searchDepth: config.searchDepth ?? TAVILY_DEFAULT_SEARCH_DEPTH,
    numResults: config.numResults ?? TAVILY_DEFAULT_NUM_RESULTS,
    chunksPerSource: config.chunksPerSource ?? TAVILY_DEFAULT_CHUNKS_PER_SOURCE,
    timeoutMs: config.timeoutMs ?? TAVILY_DEFAULT_TIMEOUT_MS,
  })))
}
