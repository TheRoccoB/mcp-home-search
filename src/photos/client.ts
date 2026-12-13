// Home photos from a web image search.
//
// HOSTS: this module contacts exactly two hosts: google.serper.dev (one Google Images search per
// home) and Google's own thumbnail host (encrypted-tbn<N>.gstatic.com, Google's copy of a result's
// image). It never fetches a result's `imageUrl` or `link`, and follows no redirect to another
// host, so it never calls a listing site's servers (the repo rule on Zillow, Redfin and
// Realtor.com holds because the full-size image and the page are never requested).
//
// Every search goes through the ledger and its caps (rolling day, all time) before it is sent, and
// one search_homes call starts at most `perSearch` new lookups in total. Lookups are started only by
// search_homes: it waits a short time budget for them, and the rest of its list carries on in the
// background (4 at a time across all searches, each home once). A home still queued or running
// when the result is sent is reported as pending, so the result names its image URL and the widget
// asks again until it is stored. The image route only serves what is stored here and never starts one.
import type { Config } from '../config.js'
import type { Listing } from '../core/index.js'
import type { Storage } from '../storage/index.js'
import { PhotoLedger, type PhotoBudget } from './ledger.js'
import { SerperResponseSchema, addressKey, passingResults, thumbnailUrl, type AddressKey } from './match.js'

export const SERPER_IMAGES_URL = 'https://google.serper.dev/images'
export const PHOTO_CAPTION = 'Photo from web search'
/** A "none" row (the search worked, nothing passed the check) is not retried for this long. */
export const NONE_RETRY_MS = 30 * 24 * 60 * 60 * 1000
/** A home whose last lookup failed (or never finished) is not looked up again for this long. */
export const ERROR_RETRY_MS = 24 * 60 * 60 * 1000
/** Most lookups waiting in the background queue at once, across all searches. */
export const MAX_QUEUED = 200
export const MAX_THUMBNAIL_BYTES = 300 * 1024
export const THUMBNAIL_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

export interface StoredPhoto {
  contentType: string
  bytes: Uint8Array
  source: string | null
}

/** What the rest of the server sees of home photos. */
export interface PhotoService {
  /** True when a photo is stored for this listing. Reads only. */
  hasPhoto(id: string): boolean
  /** The stored photo, or null. Reads only: never starts a lookup. */
  photo(id: string): StoredPhoto | null
  /**
   * True while a lookup for this listing is queued or running, so its photo may be stored soon.
   * Reads only. A search result is sent after a short wait, before the background lookups finish;
   * this lets it name the image route for those homes, and the widget asks again until it loads.
   */
  pending(id: string): boolean
  /**
   * Queues lookups for listings with nothing stored yet (up to the per-search limit) and waits for
   * them up to the time budget. The rest carry on in the background. Never throws.
   */
  prepare(listings: readonly PhotoListing[]): Promise<void>
}

export type PhotoListing = Pick<Listing, 'id' | 'formattedAddress'>

export interface HomePhotosOptions {
  config: Config['photos']
  storage: Storage
  /** Injected in tests; defaults to the global fetch. */
  fetch?: typeof fetch
  now?: () => Date
  /** How long one search_homes call waits for lookups in total (ms). */
  budgetMs?: number
  /** Lookups running at once. */
  concurrency?: number
  searchTimeoutMs?: number
  thumbnailTimeoutMs?: number
}

interface QueuedLookup {
  listing: PhotoListing
  key: AddressKey
  /** Settles when this lookup has finished or was dropped. */
  done: Promise<void>
  resolve: () => void
}

type Download =
  | { kind: 'ok', contentType: string, bytes: Uint8Array }
  | { kind: 'refused', reason: string }
  | { kind: 'failed', reason: string, httpStatus?: number }

function magicMatches(type: string, b: Uint8Array): boolean {
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
  if (type === 'image/png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
  if (type === 'image/webp') {
    const ascii = (from: number, to: number) => String.fromCharCode(...b.slice(from, to))
    return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP'
  }
  return false
}

export class HomePhotos implements PhotoService {
  readonly ledger: PhotoLedger
  private readonly config: Config['photos']
  private readonly storage: Storage
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly budgetMs: number
  private readonly concurrency: number
  private readonly searchTimeoutMs: number
  private readonly thumbnailTimeoutMs: number
  /** Lookups running now, by listing id, so two searches never look up the same home twice. */
  private readonly inFlight = new Map<string, Promise<void>>()
  /** Lookups waiting their turn, shared by every search (newest search first). */
  private readonly queue: QueuedLookup[] = []
  private readonly queued = new Set<string>()
  private running = 0
  private closed = false
  private readonly abort = new AbortController()

  constructor(options: HomePhotosOptions) {
    this.config = options.config
    this.storage = options.storage
    this.ledger = new PhotoLedger(options.storage, options.config)
    this.fetchImpl = options.fetch ?? ((...args) => globalThis.fetch(...args))
    this.now = options.now ?? (() => new Date())
    this.budgetMs = options.budgetMs ?? 2500
    this.concurrency = Math.max(1, options.concurrency ?? 4)
    this.searchTimeoutMs = options.searchTimeoutMs ?? 10_000
    this.thumbnailTimeoutMs = options.thumbnailTimeoutMs ?? 5000
  }

  budget(): PhotoBudget {
    return this.ledger.status(this.now())
  }

  hasPhoto(id: string): boolean {
    return this.storage.db.prepare('SELECT 1 FROM home_photos WHERE listing_id = ? AND status = \'found\'').get(id) !== undefined
  }

  photo(id: string): StoredPhoto | null {
    const row = this.storage.db.prepare(`SELECT content_type, bytes, source FROM home_photos
      WHERE listing_id = ? AND status = 'found'`).get(id) as { content_type: string | null, bytes: Uint8Array | null, source: string | null } | undefined
    if (!row?.content_type || !row.bytes) return null
    return { contentType: row.content_type, bytes: row.bytes, source: row.source }
  }

  pending(id: string): boolean {
    return this.inFlight.has(id) || this.queued.has(id)
  }

  /** Resolves when no lookup is queued or running (for tests and shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0 || this.queue.length > 0) {
      await Promise.allSettled([...this.inFlight.values(), ...this.queue.map(q => q.done)])
    }
  }

  /**
   * Stops for shutdown: drops every queued lookup, aborts the ones running, and starts no more.
   * Call before the storage closes. A lookup cut short keeps its "pending" ledger row, which counts
   * against the caps and holds the home back for a day, like a failed lookup.
   */
  close(): void {
    this.closed = true
    for (const q of this.queue.splice(0)) q.resolve()
    this.queued.clear()
    this.abort.abort()
  }

  /** Whether a stored row, or a recent failed or unfinished request, means no lookup now. Fails closed. */
  private settled(id: string, nowMs: number): boolean {
    const row = this.storage.db.prepare('SELECT status, fetched_ms FROM home_photos WHERE listing_id = ?')
      .get(id) as { status: string, fetched_ms: number } | undefined
    if (row && (row.status === 'found' || nowMs - Number(row.fetched_ms) < NONE_RETRY_MS)) return true
    // A failed lookup stores no photo row; its ledger row holds the home back for a day, so a broken
    // key or a home whose thumbnail keeps failing is not paid for again on every search.
    return this.storage.db.prepare(`SELECT 1 FROM photo_requests WHERE listing_id = ?
      AND outcome IN ('error', 'pending') AND requested_ms > ? LIMIT 1`).get(id, nowMs - ERROR_RETRY_MS) !== undefined
  }

  async prepare(listings: readonly PhotoListing[]): Promise<void> {
    try {
      if (!this.config.enabled || !this.config.apiKey || this.closed) return
      const limit = Math.max(0, Math.floor(this.config.perSearch))
      const nowMs = this.now().getTime()
      const fresh: QueuedLookup[] = []
      const waits: Promise<void>[] = []
      const seen = new Set<string>()
      for (const listing of listings) {
        if (fresh.length >= limit) break
        if (seen.has(listing.id)) continue
        seen.add(listing.id)
        // Already queued or running for another search: wait for that one, never start a second.
        const running = this.inFlight.get(listing.id) ?? this.queue.find(q => q.listing.id === listing.id)?.done
        if (running) {
          waits.push(running)
          continue
        }
        if (this.settled(listing.id, nowMs)) continue
        const key = addressKey(listing.formattedAddress)
        if (!key) continue
        let resolve!: () => void
        const done = new Promise<void>((r) => {
          resolve = r
        })
        fresh.push({ listing, key, done, resolve })
        waits.push(done)
      }
      if (fresh.length > 0) {
        // The newest search goes first, so the homes it is about to show are looked up while it
        // waits; older searches' leftovers carry on after it. The queue is bounded: the oldest
        // leftovers are dropped (they are looked up again on a later search).
        this.queue.unshift(...fresh)
        for (const q of fresh) this.queued.add(q.listing.id)
        for (const dropped of this.queue.splice(MAX_QUEUED)) {
          this.queued.delete(dropped.listing.id)
          dropped.resolve()
        }
        this.pump()
      }
      if (waits.length === 0) return

      // Wait at most the time budget; whatever is left keeps going in the background.
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, this.budgetMs)
        timer.unref()
      })
      await Promise.race([Promise.allSettled(waits), timeout])
      clearTimeout(timer)
    } catch (error) {
      console.error('[photos] lookup setup failed', error instanceof Error ? error.name : 'error')
    }
  }

  /** Starts queued lookups while fewer than `concurrency` are running. Never throws. */
  private pump(): void {
    try {
      while (!this.closed && this.running < this.concurrency && this.queue.length > 0) {
        const next = this.queue.shift()!
        this.queued.delete(next.listing.id)
        this.running++
        void this.start(next.listing, next.key).finally(() => {
          this.running--
          next.resolve()
          this.pump()
        })
      }
    } catch (error) {
      console.error('[photos] lookup queue failed', error instanceof Error ? error.name : 'error')
    }
  }

  /** One lookup, de-duplicated by listing id. The returned promise never rejects. */
  private start(listing: PhotoListing, key: AddressKey): Promise<void> {
    const existing = this.inFlight.get(listing.id)
    if (existing) return existing
    // Checked again here, not only when the queue was built: another search may have finished this
    // home since then, and a second lookup would be a second paid search. Fails closed.
    try {
      if (this.closed || this.settled(listing.id, this.now().getTime())) return Promise.resolve()
    } catch {
      return Promise.resolve()
    }
    const p = this.lookup(listing, key)
      .catch(() => undefined)
      .finally(() => this.inFlight.delete(listing.id))
    this.inFlight.set(listing.id, p)
    return p
  }

  private store(id: string, found: { contentType: string, bytes: Uint8Array, source: string | null } | null, now: Date): void {
    this.storage.db.prepare(`INSERT OR REPLACE INTO home_photos
      (listing_id, status, content_type, bytes, source, fetched_at, fetched_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, found ? 'found' : 'none', found?.contentType ?? null, found?.bytes ?? null, found?.source?.slice(0, 200) ?? null, now.toISOString(), now.getTime())
  }

  private async lookup(listing: PhotoListing, key: AddressKey): Promise<void> {
    const now = this.now()
    const ledgerId = this.ledger.reserve(now, listing.id)
    if (ledgerId === null) return
    try {
      const response = await this.fetchImpl(SERPER_IMAGES_URL, {
        method: 'POST',
        headers: { 'X-API-KEY': this.config.apiKey!, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: listing.formattedAddress, num: 10, gl: 'us', hl: 'en' }),
        redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(this.searchTimeoutMs), this.abort.signal])
      })
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined)
        this.ledger.settle(ledgerId, 'error', { httpStatus: response.status, note: 'search answered non-200' })
        return
      }
      const parsed = SerperResponseSchema.safeParse(await response.json())
      if (!parsed.success) {
        this.ledger.settle(ledgerId, 'error', { httpStatus: 200, note: 'search response in an unexpected shape' })
        return
      }
      for (const result of passingResults(parsed.data.images ?? [], key)) {
        const download = await this.download(thumbnailUrl(result.thumbnailUrl)!)
        if (download.kind === 'ok') {
          this.store(listing.id, { contentType: download.contentType, bytes: download.bytes, source: result.source ?? null }, this.now())
          this.ledger.settle(ledgerId, 'found', { httpStatus: 200 })
          return
        }
        if (download.kind === 'failed') {
          // A network error or non-200 thumbnail: store nothing, so a later search tries again.
          this.ledger.settle(ledgerId, 'error', { httpStatus: 200, note: `thumbnail: ${download.reason}` })
          return
        }
        // Refused (wrong type, too big, redirected off the host): try the next passing result.
      }
      this.store(listing.id, null, this.now())
      this.ledger.settle(ledgerId, 'none', { httpStatus: 200 })
    } catch (error) {
      // Only the error's type: a message could echo a request header.
      this.ledger.settle(ledgerId, 'error', { note: error instanceof Error ? error.name : 'error' })
    }
  }

  /** Downloads one thumbnail from Google's thumbnail host, refusing anything else. */
  private async download(start: URL): Promise<Download> {
    const signal = AbortSignal.any([AbortSignal.timeout(this.thumbnailTimeoutMs), this.abort.signal])
    let url = start
    try {
      for (let hop = 0; hop < 3; hop++) {
        // The same check as the first URL (https, the thumbnail host, no port or userinfo) on every hop.
        if (!thumbnailUrl(url.href) || url.hostname !== start.hostname) {
          return { kind: 'refused', reason: 'redirect to another host' }
        }
        const res = await this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: { Accept: THUMBNAIL_TYPES.join(', ') },
          redirect: 'manual',
          signal
        })
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel().catch(() => undefined)
          const location = res.headers.get('location')
          if (!location) return { kind: 'failed', reason: `redirect without a location (${res.status})`, httpStatus: res.status }
          url = new URL(location, url)
          continue
        }
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => undefined)
          return { kind: 'failed', reason: `answered ${res.status}`, httpStatus: res.status }
        }
        const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
        if (!(THUMBNAIL_TYPES as readonly string[]).includes(type)) {
          await res.body?.cancel().catch(() => undefined)
          return { kind: 'refused', reason: 'not a jpeg, png or webp image' }
        }
        const length = Number(res.headers.get('content-length') ?? '0')
        if (length > MAX_THUMBNAIL_BYTES) {
          await res.body?.cancel().catch(() => undefined)
          return { kind: 'refused', reason: 'too large' }
        }
        const bytes = await readCapped(res, MAX_THUMBNAIL_BYTES)
        if (!bytes) return { kind: 'refused', reason: 'too large' }
        if (!magicMatches(type, bytes)) return { kind: 'refused', reason: 'content does not match its type' }
        return { kind: 'ok', contentType: type, bytes }
      }
      return { kind: 'failed', reason: 'too many redirects' }
    } catch (error) {
      return { kind: 'failed', reason: error instanceof Error ? error.name : 'error' }
    }
  }
}

/** The body, or null as soon as it passes `max` bytes. */
async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.byteLength
  }
  return out
}
