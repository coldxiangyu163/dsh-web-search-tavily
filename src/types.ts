export interface TavilySearchResponse {
  results: TavilyResult[]
}

export interface TavilyResult {
  url: string
  title?: string | null
  content?: string | null
  score?: number | null
  published_date?: string | null
}

export interface TavilySearchRequestBody {
  query: string
  search_depth: 'basic' | 'advanced'
  max_results: number
  chunks_per_source: number
  include_answer: false
  include_raw_content: false
  include_images: false
}
