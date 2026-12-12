import { readFileSync } from 'node:fs'
import { OverpassClient, type OverpassClientOptions } from '../../src/enrich/index.js'

// Replays recorded Overpass answers. The fake fetch looks the query up by its exact text, so a
// change to a query builder shows up as a missing recording instead of silently passing.

export interface Recording {
  query: string
  status: number
  body: unknown
}

export function loadRecordings(path: string): Recording[] {
  return (JSON.parse(readFileSync(path, 'utf8')) as { recordings: Recording[] }).recordings
}

export interface ReplayFetch {
  fetch: typeof fetch
  calls: Array<{ query: string, headers: Headers, method: string | undefined }>
}

export function replayFetch(recordings: readonly Recording[]): ReplayFetch {
  const calls: ReplayFetch['calls'] = []
  const fetchFn: typeof fetch = async (_input, init) => {
    const query = new URLSearchParams(String(init?.body)).get('data') ?? ''
    calls.push({ query, headers: new Headers(init?.headers), method: init?.method })
    const hit = recordings.find(r => r.query === query)
    if (!hit) throw new Error(`no recorded Overpass answer for query: ${query.slice(0, 160)}`)
    const text = typeof hit.body === 'string' ? hit.body : JSON.stringify(hit.body)
    return new Response(text, { status: hit.status })
  }
  return { fetch: fetchFn, calls }
}

/** A JSON answer the way Overpass sends it. */
export function overpassJson(elements: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ version: 0.6, generator: 'test', elements, ...extra })
}

/** A client with no pauses, for tests. */
export function testClient(options: Partial<OverpassClientOptions> & { fetch: typeof fetch }): OverpassClient {
  return new OverpassClient({
    enabled: true,
    url: 'https://overpass.test/api/interpreter',
    minIntervalMs: 0,
    sleep: async () => {},
    ...options
  })
}
