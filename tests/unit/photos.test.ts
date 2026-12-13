// Home photos: the address check, the Serper and thumbnail requests (only to the two allowed
// hosts), the caps, what is stored, the image route, and how search_homes behaves around lookups.
// Every request goes to an injected fetch; the addresses are made up.
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig, type Config } from '../../src/config.js'
import type { SearchHomesInput } from '../../src/core/index.js'
import { HOME_PHOTO_PATH } from '../../src/images.js'
import {
  HomePhotos,
  MAX_THUMBNAIL_BYTES,
  NONE_RETRY_MS,
  SERPER_IMAGES_URL,
  addressKey,
  formatPhotoUsage,
  passesCheck,
  photoBudget,
  passingResults,
  type PhotoListing,
  type SerperImage
} from '../../src/photos/index.js'
import { loadFixtures } from '../../src/rentcast/index.js'
import { getHomeDetails, liveServices, searchHomes, type SearchWidgetMeta } from '../../src/search/index.js'
import { createApp } from '../../src/server.js'
import { Storage } from '../../src/storage/index.js'

const ADDRESS = '4821 Quillfeather Ln, Example City, ST 00000'
const KEY = addressKey(ADDRESS)!
const THUMB = 'https://encrypted-tbn1.gstatic.com/images?q=tbn:example'
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(2000).fill(7)])

function result(over: Partial<SerperImage> = {}): SerperImage {
  return {
    title: '4821 Quillfeather Ln, Example City - home for sale',
    imageUrl: 'https://listing-site.example.com/full.jpg',
    link: 'https://listing-site.example.com/homes/4821-Quillfeather-Ln',
    thumbnailUrl: THUMB,
    thumbnailWidth: 300,
    thumbnailHeight: 200,
    source: 'Example Listings',
    domain: 'listing-site.example.com',
    position: 1,
    ...over
  }
}

const photoConfig = (over: Partial<Config['photos']> = {}): Config['photos'] =>
  ({ enabled: true, apiKey: 'test-key-not-real', dailyCap: 100, totalCap: 2000, perSearch: 12, ...over })

interface Stub {
  fetch: typeof fetch
  calls: { url: string, init: RequestInit | undefined }[]
}

/** A fetch that answers Serper with `images` and the thumbnail host with `thumb`; anything else throws. */
function stub(images: unknown[] | (() => Response | Promise<Response>), thumb: () => Response = () => jpeg()): Stub {
  const calls: Stub['calls'] = []
  const f: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init })
    if (url === SERPER_IMAGES_URL) {
      if (typeof images === 'function') return images()
      return new Response(JSON.stringify({ images, credits: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (new URL(url).hostname.endsWith('.gstatic.com')) return thumb()
    throw new Error(`unexpected request to ${url}`)
  }
  return { fetch: f, calls }
}

function jpeg(bytes: Uint8Array = JPEG, headers: Record<string, string> = {}): Response {
  return new Response(bytes, { status: 200, headers: { 'content-type': 'image/jpeg', ...headers } })
}

function make(s: Stub, over: Partial<Config['photos']> = {}, now = () => new Date('2026-06-01T12:00:00Z')) {
  const storage = Storage.openInMemory()
  return { storage, photos: new HomePhotos({ config: photoConfig(over), storage, fetch: s.fetch, now, budgetMs: 1000 }) }
}

const home = (id: string, formattedAddress: string | undefined = ADDRESS): PhotoListing => ({ id, formattedAddress })

function hosts(s: Stub): string[] {
  return [...new Set(s.calls.map(c => new URL(c.url).hostname))].sort()
}

describe('the address check', () => {
  it('takes the house number and the first street word of 3+ letters or digits', () => {
    expect(addressKey('12 N Elmwood Ave, Anytown, ST 00000')).toMatchObject({ houseNumber: '12', streetWord: 'elmwood' })
    expect(addressKey('907 1st Ave, Anytown, ST 00000')).toMatchObject({ houseNumber: '907', streetWord: '1st' })
    expect(addressKey('Lot 4 Ridge Rd, Anytown, ST 00000')).toBeNull()
    expect(addressKey('12 N E, Anytown')).toBeNull()
    expect(addressKey(undefined)).toBeNull()
  })

  it('keys a spelled-out directional on the street name, and on the directional only when it is the name', () => {
    expect(addressKey('10 North Main St, Anytown, ST 00000')).toMatchObject({ houseNumber: '10', streetWord: 'main' })
    expect(addressKey('10 W 45th St, Anytown, ST 00000')).toMatchObject({ houseNumber: '10', streetWord: '45th' })
    expect(addressKey('100 North St, Anytown, ST 00000')).toMatchObject({ houseNumber: '100', streetWord: 'north' })
    // A different street on the same side of town is not this home.
    const key = addressKey('10 North Main St, Anytown, ST 00000')!
    expect(passesCheck(result({ title: '10 North Oak St, Anytown', link: 'https://listing-site.example.com/10-North-Oak-St' }), key)).toBe(false)
  })

  it('reads the street type in one spelling, after the street word, ignoring units', () => {
    expect(addressKey('12 Elmwood Ct, Anytown, ST 00000')).toEqual({ houseNumber: '12', streetWord: 'elmwood', streetType: 'ct', between: [] })
    expect(addressKey('12 Elmwood Court Unit 4, Anytown, ST 00000')?.streetType).toBe('ct')
    expect(addressKey('6426 Benvenue Ave, Apt 4, Anytown, ST 00000')?.streetType).toBe('ave')
    expect(addressKey('100 Court St, Anytown, ST 00000')).toMatchObject({ streetWord: 'court', streetType: 'st' })
    expect(addressKey('12 Martin Luther King Jr Blvd, Anytown, ST 00000')).toMatchObject({ streetWord: 'martin', streetType: 'blvd', between: ['luther', 'king', 'jr'] })
    expect(addressKey('12 Elmwood, Anytown, ST 00000')?.streetType).toBeUndefined()
  })

  it('rejects a result on the same street name with a different street type', () => {
    const at = (address: string, title: string, link = 'https://listing-site.example.com/x') =>
      passesCheck(result({ title, link }), addressKey(address)!)
    expect(at('12 Elmwood Ct, Anytown, ST 00000', '12 Elmwood Ave, Anytown - home for sale')).toBe(false)
    expect(at('12 Elmwood Ct, Anytown, ST 00000', 'Home for sale', 'https://listing-site.example.com/12-Elmwood-Ave-Anytown')).toBe(false)
    expect(at('12 Elmwood Ct, Anytown, ST 00000', '12 Elmwood Avenue')).toBe(false)
    expect(at('12 N Elmwood Rd, Anytown, ST 00000', '12 N Elmwood Dr NW')).toBe(false)
    expect(at('12 Martin Luther King Jr Blvd, Anytown, ST 00000', '12 Martin Luther King Jr Way')).toBe(false)
    expect(at('100 Court St, Anytown, ST 00000', '100 Court Pl, Anytown')).toBe(false)
  })

  it('does not reject over spelling, units, directionals or a missing type', () => {
    const at = (address: string, title: string, link = 'https://listing-site.example.com/x') =>
      passesCheck(result({ title, link }), addressKey(address)!)
    expect(at('12 Elmwood Ct, Anytown, ST 00000', '12 Elmwood Court, Anytown')).toBe(true)
    expect(at('12 Elmwood Ave, Apt 4, Anytown, ST 00000', '12 Elmwood Ave #4, Anytown')).toBe(true)
    expect(at('12 Elmwood Ave Unit 4, Anytown, ST 00000', '12 Elmwood Avenue Apt 4')).toBe(true)
    expect(at('12 N Elmwood Ave, Anytown, ST 00000', '12 North Elmwood Ave')).toBe(true)
    expect(at('12 Elmwood Ave NW, Anytown, ST 00000', '12 Elmwood Ave Northwest')).toBe(true)
    expect(at('12 Elmwood Pkwy, Anytown, ST 00000', 'Home', 'https://listing-site.example.com/12-Elmwood-Parkway_Anytown')).toBe(true)
    expect(at('12 Martin Luther King Jr Blvd, Anytown, ST 00000', '12 Martin Luther King Boulevard')).toBe(true)
    expect(at('12 Elmwood Ct, Anytown, ST 00000', '12 Elmwood, Anytown')).toBe(true) // the result names no type
    expect(at('12 Elmwood, Anytown, ST 00000', '12 Elmwood Ave, Anytown')).toBe(true) // the address names none
    expect(at('100 Court St, Anytown, ST 00000', '100 Court Street')).toBe(true)
    expect(at('15 Circle Dr, Anytown, ST 00000', '15 Circle Drive')).toBe(true)
  })

  it('reads percent-escaped spaces in a link as separators', () => {
    expect(passesCheck(result({ title: 'Home for sale', link: 'https://listing-site.example.com/4821%20Quillfeather%20Ln' }), KEY)).toBe(true)
  })

  it('accepts a landscape gstatic thumbnail whose title or link names the address', () => {
    expect(passesCheck(result(), KEY)).toBe(true)
    expect(passesCheck(result({ title: 'Home for sale' }), KEY)).toBe(true) // the link names it
    expect(passesCheck(result({ link: 'https://listing-site.example.com/x' }), KEY)).toBe(true) // the title does
    expect(passesCheck(result({ thumbnailUrl: 'https://encrypted-tbn0.gstatic.com/images?q=1' }), KEY)).toBe(true)
  })

  it('rejects the wrong street, the wrong number, portrait, small and non-gstatic thumbnails', () => {
    const other = { title: '4821 Marblewood Ln', link: 'https://listing-site.example.com/4821-Marblewood-Ln' }
    expect(passesCheck(result(other), KEY)).toBe(false)
    expect(passesCheck(result({ title: '14821 Quillfeather Ln', link: 'https://listing-site.example.com/14821-Quillfeather-Ln' }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailWidth: 180, thumbnailHeight: 260 }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailWidth: 199, thumbnailHeight: 120 }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailWidth: 250, thumbnailHeight: 250 }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailUrl: 'https://images.example.com/thumb.jpg' }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailUrl: 'http://encrypted-tbn1.gstatic.com/images?q=1' }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailUrl: 'https://encrypted-tbn1.gstatic.com.example.com/x' }), KEY)).toBe(false)
    expect(passesCheck(result({ thumbnailUrl: 'https://lh3.gstatic.com/x' }), KEY)).toBe(false)
  })

  it('looks only at the top 3 results', () => {
    const bad = result({ title: 'Somewhere else', link: 'https://listing-site.example.com/elsewhere' })
    expect(passingResults([bad, bad, bad, result()], KEY)).toEqual([])
    expect(passingResults([bad, 'junk', result()], KEY)).toHaveLength(1)
  })
})

describe('one lookup', () => {
  it('searches Serper, downloads only the gstatic thumbnail and stores it', async () => {
    const s = stub([result()])
    const { photos } = make(s)
    await photos.prepare([home('h1')])
    expect(hosts(s)).toEqual(['encrypted-tbn1.gstatic.com', 'google.serper.dev'])
    expect(s.calls.map(c => c.url)).toEqual([SERPER_IMAGES_URL, THUMB])
    const search = s.calls[0]!.init!
    expect(search.method).toBe('POST')
    expect((search.headers as Record<string, string>)['X-API-KEY']).toBe('test-key-not-real')
    expect(JSON.parse(String(search.body))).toEqual({ q: ADDRESS, num: 10, gl: 'us', hl: 'en' })
    // Never the full-size image or the result's page.
    expect(s.calls.some(c => c.url.includes('listing-site.example.com'))).toBe(false)
    expect(photos.hasPhoto('h1')).toBe(true)
    expect(photos.photo('h1')).toEqual({ contentType: 'image/jpeg', bytes: JPEG, source: 'Example Listings' })
    expect(photos.budget().total.used).toBe(1)
  })

  it('stores "none" when nothing passes, and does not search again for 30 days', async () => {
    const s = stub([result({ title: 'x', link: 'https://listing-site.example.com/x' })])
    let now = new Date('2026-06-01T12:00:00Z')
    const { photos } = make(s, {}, () => now)
    await photos.prepare([home('h1')])
    expect(s.calls).toHaveLength(1)
    expect(photos.hasPhoto('h1')).toBe(false)
    now = new Date(now.getTime() + NONE_RETRY_MS - 60_000)
    await photos.prepare([home('h1')])
    expect(s.calls).toHaveLength(1)
    now = new Date(now.getTime() + 120_000)
    await photos.prepare([home('h1')])
    expect(s.calls).toHaveLength(2)
  })

  it('never searches again for a home that has a photo', async () => {
    const s = stub([result()])
    const { photos } = make(s)
    await photos.prepare([home('h1')])
    await photos.prepare([home('h1')])
    expect(s.calls.filter(c => c.url === SERPER_IMAGES_URL)).toHaveLength(1)
  })

  it('refuses wrong-type, oversized and off-host thumbnails, and stores "none"', async () => {
    const cases: (() => Response)[] = [
      () => new Response('<svg/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }),
      () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }),
      () => jpeg(JPEG, { 'content-length': String(MAX_THUMBNAIL_BYTES + 1) }),
      () => jpeg(new Uint8Array(MAX_THUMBNAIL_BYTES + 10).fill(0xff)), // no length header: cut off while reading
      () => jpeg(new Uint8Array([1, 2, 3, 4])), // says jpeg, is not
      () => new Response(null, { status: 302, headers: { location: 'https://listing-site.example.com/full.jpg' } })
    ]
    for (const thumb of cases) {
      const s = stub([result()], thumb)
      const { photos, storage } = make(s)
      await photos.prepare([home('h1')])
      expect(photos.hasPhoto('h1')).toBe(false)
      expect(storage.db.prepare('SELECT status FROM home_photos').all()).toEqual([{ status: 'none' }])
      expect(hosts(s)).toEqual(['encrypted-tbn1.gstatic.com', 'google.serper.dev'])
    }
  })

  it('refuses a redirect to the same host with a port or userinfo, without requesting it', async () => {
    for (const location of ['https://encrypted-tbn1.gstatic.com:8443/images?q=1', 'https://user@encrypted-tbn1.gstatic.com/images?q=1']) {
      const s = stub([result()], () => new Response(null, { status: 302, headers: { location } }))
      const { photos } = make(s)
      await photos.prepare([home('h1')])
      expect(photos.hasPhoto('h1')).toBe(false)
      expect(s.calls.map(c => c.url)).toEqual([SERPER_IMAGES_URL, THUMB])
    }
  })

  it('does not search again for a home another search finished while this one waited its turn', async () => {
    // Search A queues h0..h4 (4 at a time, so h4 waits); search B looks up h4 alone and finishes
    // first. When A reaches h4 it must see B's stored row and not pay for a second search.
    let serperCalls = 0
    const f: typeof fetch = async (_input, init) => {
      serperCalls++
      const q = String(JSON.parse(String(init?.body)).q)
      await new Promise(resolve => setTimeout(resolve, q.startsWith('104 ') ? 1 : 20))
      return new Response('{"images":[]}', { status: 200 })
    }
    const storage = Storage.openInMemory()
    const photos = new HomePhotos({ config: photoConfig(), storage, fetch: f, now: () => new Date('2026-06-01T12:00:00Z'), budgetMs: 1000 })
    const homes = Array.from({ length: 5 }, (_, i) => home(`h${i}`, `${100 + i} Quillfeather Ln, Example City, ST 00000`))
    const a = photos.prepare(homes)
    const b = photos.prepare([homes[4]!])
    await Promise.all([a, b])
    await photos.idle()
    expect(serperCalls).toBe(5)
    expect(photos.budget().total.used).toBe(5)
  })

  it('follows a redirect only on the same thumbnail host', async () => {
    let first = true
    const s = stub([result()], () => {
      if (!first) return jpeg()
      first = false
      return new Response(null, { status: 302, headers: { location: '/images?q=tbn:moved' } })
    })
    const { photos } = make(s)
    await photos.prepare([home('h1')])
    expect(photos.hasPhoto('h1')).toBe(true)
    expect(s.calls.map(c => c.url)).toEqual([SERPER_IMAGES_URL, THUMB, 'https://encrypted-tbn1.gstatic.com/images?q=tbn:moved'])
  })

  it('stores nothing after a network error or a non-200 answer, counts the search, and skips the home for 24 hours', async () => {
    for (const answer of [
      () => Promise.reject(new TypeError('fetch failed')),
      () => new Response('{"message":"bad key"}', { status: 403 })
    ]) {
      const s = stub(answer)
      let now = new Date('2026-06-01T12:00:00Z')
      const { photos, storage } = make(s, {}, () => now)
      await photos.prepare([home('h1')])
      expect(storage.db.prepare('SELECT COUNT(*) AS n FROM home_photos').get()).toEqual({ n: 0 })
      expect(photos.budget().total.used).toBe(1)
      now = new Date(now.getTime() + 23 * 60 * 60 * 1000)
      await photos.prepare([home('h1')])
      expect(s.calls).toHaveLength(1) // not tried again within the day
      now = new Date(now.getTime() + 60 * 60 * 1000 + 1000)
      await photos.prepare([home('h1')])
      expect(s.calls).toHaveLength(2) // tried again a day later
    }
    const s = stub([result()], () => new Response('nope', { status: 500, headers: { 'content-type': 'image/jpeg' } }))
    const { photos, storage } = make(s)
    await photos.prepare([home('h1')])
    expect(storage.db.prepare('SELECT COUNT(*) AS n FROM home_photos').get()).toEqual({ n: 0 })
    await photos.prepare([home('h1')])
    expect(s.calls.filter(c => c.url === SERPER_IMAGES_URL)).toHaveLength(1) // a failed thumbnail holds it back too
  })

  it('with a broken key, pays once per home per day, not once per search', async () => {
    const s = stub(() => new Response('{"message":"bad key"}', { status: 403 }))
    const { photos } = make(s)
    const homes = Array.from({ length: 3 }, (_, i) => home(`h${i}`, `${100 + i} Quillfeather Ln, Example City, ST 00000`))
    for (let i = 0; i < 5; i++) await photos.prepare(homes)
    expect(s.calls).toHaveLength(3)
  })

  it('holds back a home whose request never finished (a pending row) for a day', async () => {
    const s = stub([result()])
    const { photos, storage } = make(s)
    photos.ledger.reserve(new Date('2026-06-01T11:00:00Z'), 'h1')
    await photos.prepare([home('h1')])
    expect(s.calls).toHaveLength(0)
    expect(storage.db.prepare('SELECT COUNT(*) AS n FROM photo_requests').get()).toEqual({ n: 1 })
  })

  it('fails closed when the ledger cannot be read', async () => {
    const s = stub([result()])
    const { photos, storage } = make(s)
    storage.db.exec('DROP TABLE photo_requests')
    await photos.prepare([home('h1')])
    expect(s.calls).toHaveLength(0)
  })

  it('skips homes without a house number, without a request', async () => {
    const s = stub([result()])
    const { photos } = make(s)
    await photos.prepare([home('a', 'Ridge Rd, Example City, ST 00000'), { id: 'b' }])
    expect(s.calls).toHaveLength(0)
  })

  it('makes no request when the flag is off or no key is set', async () => {
    for (const over of [{ enabled: false }, { apiKey: undefined }]) {
      const s = stub([result()])
      const { photos } = make(s, over)
      await photos.prepare([home('h1')])
      expect(s.calls).toHaveLength(0)
    }
  })
})

describe('caps', () => {
  const homes = (n: number) => Array.from({ length: n }, (_, i) => home(`h${i}`, `${100 + i} Quillfeather Ln, Example City, ST 00000`))
  const searches = (s: Stub) => s.calls.filter(c => c.url === SERPER_IMAGES_URL).length

  it('refuses once the rolling daily cap is used, and allows again a day later', async () => {
    const s = stub([])
    let now = new Date('2026-06-01T12:00:00Z')
    const { photos } = make(s, { dailyCap: 3 }, () => now)
    await photos.prepare(homes(5))
    expect(searches(s)).toBe(3)
    expect(photos.budget().exhausted).toBe('daily-cap')
    now = new Date(now.getTime() + 24 * 60 * 60 * 1000 + 1000)
    await photos.prepare(homes(5))
    expect(searches(s)).toBe(5)
  })

  it('refuses for good once the all-time cap is used', async () => {
    const s = stub([])
    let now = new Date('2026-06-01T12:00:00Z')
    const { photos } = make(s, { totalCap: 2 }, () => now)
    await photos.prepare(homes(5))
    now = new Date(now.getTime() + 40 * 24 * 60 * 60 * 1000)
    await photos.prepare(homes(5))
    expect(searches(s)).toBe(2)
    expect(photos.budget().exhausted).toBe('total-cap')
  })

  it('starts at most the per-search number of lookups', async () => {
    const s = stub([])
    const { photos } = make(s, { perSearch: 4 })
    await photos.prepare(homes(10))
    expect(searches(s)).toBe(4)
    await photos.prepare(homes(10))
    expect(searches(s)).toBe(8)
  })

  it('with the default limit, starts at most 12 lookups per search in total, waited-for and background together', async () => {
    const s = stub(async () => {
      await new Promise(resolve => setTimeout(resolve, 15))
      return new Response('{"images":[]}', { status: 200 })
    })
    const storage = Storage.openInMemory()
    // A budget shorter than one lookup: the search returns with most of its share still queued.
    const photos = new HomePhotos({ config: photoConfig(), storage, fetch: s.fetch, now: () => new Date('2026-06-01T12:00:00Z'), budgetMs: 5 })
    expect(photoConfig().perSearch).toBe(12)
    await photos.prepare(homes(50))
    expect(searches(s)).toBeLessThan(12)
    await photos.idle()
    expect(searches(s)).toBe(12)
    expect(photos.budget().total.used).toBe(12)
    // The next search over the same list starts the next 12, never the rest of the list at once.
    await photos.prepare(homes(50))
    await photos.idle()
    expect(searches(s)).toBe(24)
  })

  it('waits only the time budget, then looks up the rest of the list in the background', async () => {
    let running = 0
    let peak = 0
    const s = stub(async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise(resolve => setTimeout(resolve, 15))
      running--
      return new Response('{"images":[]}', { status: 200 })
    })
    const storage = Storage.openInMemory()
    const photos = new HomePhotos({ config: photoConfig({ perSearch: 50 }), storage, fetch: s.fetch, now: () => new Date('2026-06-01T12:00:00Z'), budgetMs: 20 })
    const started = Date.now()
    await photos.prepare(homes(29))
    expect(Date.now() - started).toBeLessThan(500)
    expect(searches(s)).toBeLessThan(29)
    await photos.idle()
    expect(searches(s)).toBe(29)
    expect(peak).toBe(4)
    expect(photos.budget().total.used).toBe(29)
  })

  it('concurrent searches for the same homes never multiply the background work', async () => {
    let running = 0
    let peak = 0
    const s = stub(async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise(resolve => setTimeout(resolve, 5))
      running--
      return new Response('{"images":[]}', { status: 200 })
    })
    const storage = Storage.openInMemory()
    const photos = new HomePhotos({ config: photoConfig({ perSearch: 50 }), storage, fetch: s.fetch, now: () => new Date('2026-06-01T12:00:00Z'), budgetMs: 5 })
    await Promise.all([photos.prepare(homes(20)), photos.prepare(homes(20)), photos.prepare(homes(25).slice(10))])
    await photos.idle()
    expect(searches(s)).toBe(25)
    expect(peak).toBe(4)
  })

  it('stops cleanly on shutdown: drops the queue, aborts running lookups, starts no more', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', onUnhandled)
    try {
      const calls: string[] = []
      const f: typeof fetch = async (input, init) => {
        calls.push(String(input))
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error))
        })
      }
      const storage = Storage.openInMemory()
      const photos = new HomePhotos({ config: photoConfig({ perSearch: 50 }), storage, fetch: f, now: () => new Date('2026-06-01T12:00:00Z'), budgetMs: 5 })
      await photos.prepare(homes(20))
      expect(calls).toHaveLength(4)
      photos.close()
      await photos.idle()
      storage.close()
      expect(calls).toHaveLength(4)
      await photos.prepare(homes(30))
      expect(calls).toHaveLength(4)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('runs at most 4 lookups at once', async () => {
    let running = 0
    let peak = 0
    const s = stub(async () => {
      running++
      peak = Math.max(peak, running)
      await new Promise(resolve => setTimeout(resolve, 5))
      running--
      return new Response('{"images":[]}', { status: 200 })
    })
    const { photos } = make(s)
    await photos.prepare(homes(10))
    expect(searches(s)).toBe(10)
    expect(peak).toBe(4)
  })
})

describe('pnpm usage', () => {
  it('shows photo searches against both caps', async () => {
    const s = stub([])
    const { photos, storage } = make(s, { dailyCap: 2, totalCap: 10 })
    await photos.prepare([home('a', '1 Quillfeather Ln, X'), home('b', '2 Quillfeather Ln, X'), home('c', '3 Quillfeather Ln, X')])
    const text = formatPhotoUsage(photoBudget(storage.db, { dailyCap: 2, totalCap: 10 }, new Date('2026-06-01T12:00:00Z')), true)
    expect(text).toContain('BLOCKED by the daily cap')
    expect(text).toMatch(/last 24 hours {2}2 \/ 2/)
    expect(text).toMatch(/all time {7}2 \/ 10/)
  })
})

describe('/img/home/:id', () => {
  let server: Server | undefined
  afterEach(async () => {
    await new Promise(resolve => server ? server.close(resolve) : resolve(undefined))
    server = undefined
  })

  async function get(config: Config, services: ReturnType<typeof liveServices>, id: string): Promise<Response> {
    const app = createApp(config, services)
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${HOME_PHOTO_PATH}/${encodeURIComponent(id)}`)
  }

  it('serves a stored photo with its type and cache headers, 404 otherwise, and never fetches', async () => {
    const config = liveConfig({ HOME_PHOTOS_ENABLED: 'true' })
    const calls: string[] = []
    const storage = Storage.openInMemory()
    const services = liveServices(config, { storage, fetch: async (u) => {
      calls.push(String(u))
      throw new Error('no requests expected')
    } })
    storage.db.prepare(`INSERT INTO home_photos (listing_id, status, content_type, bytes, source, fetched_at, fetched_ms)
      VALUES ('stored id', 'found', 'image/jpeg', ?, 'Example', '2026-06-01T00:00:00Z', 0),
             ('none id', 'none', NULL, NULL, NULL, '2026-06-01T00:00:00Z', 0)`).run(JPEG)

    const ok = await get(config, services, 'stored id')
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/jpeg')
    expect(ok.headers.get('cache-control')).toBe('public, max-age=86400')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    expect(ok.headers.get('cross-origin-resource-policy')).toBe('cross-origin')
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(JPEG)
    for (const id of ['none id', 'never looked up']) {
      await new Promise(resolve => server!.close(resolve))
      const r = await get(config, services, id)
      expect(r.status).toBe(404)
      await r.text()
    }
    expect(calls).toEqual([])
  })

  it('is a 404 while the flag is off', async () => {
    const config = liveConfig({})
    const services = liveServices(config, { storage: Storage.openInMemory(), fetch: async () => {
      throw new Error('no requests expected')
    } })
    const r = await get(config, services, 'anything')
    expect(r.status).toBe(404)
    await r.text()
  })
})

// search_homes in live mode, with RentCast answering the (synthetic, made-up) Seattle fixture.
const seattle = loadFixtures().find(f => f.name === 'seattle-wa-sale')!
const input: SearchHomesInput = { locations: [{ city: 'Seattle', state: 'WA' }], listing_type: 'sale', mentioned_protected_characteristics: [], limit: 5 }

function liveConfig(env: Record<string, string>): Config {
  return loadConfig({
    DATA_MODE: 'live',
    LOG_MCP_REQUESTS: 'false',
    RENTCAST_ENABLED: 'true',
    RENTCAST_API_KEY: 'test-key-not-real',
    PUBLIC_BASE_URL: 'https://homes.example.com',
    SERPER_API_KEY: 'test-key-not-real',
    ...env
  })
}

function liveSetup(env: Record<string, string>, serper: (body: { q: string }, signal: AbortSignal | undefined) => Promise<Response>, budgetMs = 1000) {
  const calls: string[] = []
  const f: typeof fetch = async (input, init) => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith('https://api.rentcast.io/')) {
      return new Response(JSON.stringify(seattle.response.body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === SERPER_IMAGES_URL) return serper(JSON.parse(String(init?.body)) as { q: string }, init?.signal ?? undefined)
    if (new URL(url).hostname === 'encrypted-tbn1.gstatic.com') return jpeg()
    throw new Error(`unexpected request to ${url}`)
  }
  const services = liveServices(liveConfig(env), { storage: Storage.openInMemory(), fetch: f, photos: { budgetMs } })
  return { services, calls }
}

/** Serper answering with a passing result for whatever address it was asked about. */
function matching(body: { q: string }): Response {
  const street = body.q.split(',')[0]!
  return new Response(JSON.stringify({ images: [result({ title: `${street} for sale`, link: 'https://listing-site.example.com/x' })] }), { status: 200 })
}

const hang = (_b: unknown, signal: AbortSignal | undefined) => new Promise<Response>((_resolve, reject) => {
  signal?.addEventListener('abort', () => reject(signal.reason as Error))
})

function widgetMeta(r: Awaited<ReturnType<typeof searchHomes>>): SearchWidgetMeta {
  return r.meta
}

describe('search_homes with photos', () => {
  it('makes no photo request with the flag off', async () => {
    const { services, calls } = liveSetup({}, async () => {
      throw new Error('no photo requests expected')
    })
    expect(services.photos).toBeUndefined()
    const r = await searchHomes(services, input)
    expect(r.structuredContent.status).toBe('ok')
    expect(calls.every(u => u.startsWith('https://api.rentcast.io/'))).toBe(true)
    expect(widgetMeta(r).homes.every(h => h.image.kind === 'placeholder')).toBe(true)
  })

  it('shows photos found within the time budget', async () => {
    const { services, calls } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, async b => matching(b))
    const r = await searchHomes(services, input)
    const homes = widgetMeta(r).homes
    expect(homes.length).toBeGreaterThan(0)
    expect(homes.every(h => h.image.kind === 'photo' && h.image.url === `https://homes.example.com${HOME_PHOTO_PATH}/${encodeURIComponent(h.id)}`)).toBe(true)
    expect([...new Set(calls.map(u => new URL(u).hostname))].sort()).toEqual(['api.rentcast.io', 'encrypted-tbn1.gstatic.com', 'google.serper.dev'])
  })

  it('answers on time when lookups hang, naming each home\'s image URL as pending', async () => {
    const { services } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, hang, 50)
    const started = Date.now()
    const r = await searchHomes(services, input)
    expect(Date.now() - started).toBeLessThan(1500)
    expect(r.structuredContent.status).toBe('ok')
    const homes = widgetMeta(r).homes
    expect(homes.length).toBeGreaterThan(0)
    expect(homes.every(h => h.image.kind === 'photo' && h.image.pending === true
      && h.image.url === `https://homes.example.com${HOME_PHOTO_PATH}/${encodeURIComponent(h.id)}`)).toBe(true)
    ;(services.photos as HomePhotos).close()
  })

  // The bug seen in production (30 cards, photos only on the first 6): the result is sent after the
  // time budget, while the background queue (4 at a time) still has most homes to go. Before the
  // fix those homes got a null image URL, so the widget never asked for the photo stored later.
  it('a home whose photo arrives after the result was sent already has its image URL, which serves it once stored', async () => {
    const { services, calls } = liveSetup({ HOME_PHOTOS_ENABLED: 'true', HOME_PHOTOS_PER_SEARCH: '50' }, async (b) => {
      await new Promise(resolve => setTimeout(resolve, 40))
      return matching(b)
    }, 60)
    const r = await searchHomes(services, { ...input, limit: 30 })
    const homes = widgetMeta(r).homes
    expect(homes.length).toBeGreaterThan(8)
    const ready = homes.filter(h => !h.image.pending)
    const pending = homes.filter(h => h.image.pending)
    // Some finished within the budget; the rest are still queued or running, and none is a placeholder.
    expect(ready.length).toBeGreaterThan(0)
    expect(pending.length).toBeGreaterThan(0)
    expect(homes.every(h => h.image.kind === 'photo' && h.image.url === `https://homes.example.com${HOME_PHOTO_PATH}/${encodeURIComponent(h.id)}`)).toBe(true)

    const photos = services.photos as HomePhotos
    const late = pending.at(-1)!
    expect(photos.photo(late.id)).toBeNull()
    await photos.idle()
    expect(photos.photo(late.id)).not.toBeNull()
    expect(homes.every(h => photos.pending(h.id) === false)).toBe(true)
    // One search per home, no more: the widget's retries only read the image route.
    expect(calls.filter(u => u === SERPER_IMAGES_URL).length).toBe(homes.length)
  })

  it('a home whose lookup found nothing is a placeholder, not pending', async () => {
    const { services } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, async () => new Response(JSON.stringify({ images: [] }), { status: 200 }))
    const r = await searchHomes(services, { ...input, limit: 2 })
    await (services.photos as HomePhotos).idle()
    const again = await searchHomes(services, { ...input, limit: 2 })
    for (const result of [r, again]) {
      expect(widgetMeta(result).homes.every(h => h.image.kind === 'placeholder' && h.image.url === null && h.image.pending === undefined)).toBe(true)
    }
  })

  it('answers normally when every lookup fails', async () => {
    const { services } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, async () => new Response('down', { status: 503 }))
    const r = await searchHomes(services, input)
    expect(r.structuredContent.status).toBe('ok')
    expect(widgetMeta(r).homes.every(h => h.image.kind === 'placeholder')).toBe(true)
  })

  it('finishes a slow lookup in the background; the photo shows on the next search', async () => {
    const { services, calls } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, async (b) => {
      await new Promise(resolve => setTimeout(resolve, 80))
      return matching(b)
    }, 20)
    const first = await searchHomes(services, { ...input, limit: 2 })
    expect(widgetMeta(first).homes.every(h => h.image.kind === 'photo' && h.image.pending === true)).toBe(true)
    await (services.photos as HomePhotos).idle()
    const searchesBefore = calls.filter(u => u === SERPER_IMAGES_URL).length
    const second = await searchHomes(services, { ...input, limit: 2 })
    expect(widgetMeta(second).homes.every(h => h.image.kind === 'photo' && h.image.pending === undefined)).toBe(true)
    expect(calls.filter(u => u === SERPER_IMAGES_URL).length).toBe(searchesBefore)
  })

  it('get_home_details shows a stored photo and never starts a lookup', async () => {
    const { services, calls } = liveSetup({ HOME_PHOTOS_ENABLED: 'true' }, async b => matching(b))
    const r = await searchHomes(services, { ...input, limit: 1 })
    const id = r.structuredContent.homes![0]!.id
    const searches = calls.filter(u => u === SERPER_IMAGES_URL).length
    expect((await getHomeDetails(services, { id })).meta.image?.kind).toBe('photo')
    // A home seen in the listings but never looked up gets the fallback, with no request.
    const other = seattle.response.body.find(l => !r.structuredContent.homes!.some(h => h.id === l.id))!
    expect((await getHomeDetails(services, { id: other.id })).meta.image?.kind).toBe('placeholder')
    expect(calls.filter(u => u === SERPER_IMAGES_URL).length).toBe(searches)
  })
})
