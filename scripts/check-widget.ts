// Headless browser walk-through of the widget in the dev harness (scripts/widget-harness.ts), in
// light and dark at a narrow and a wide width. For every scenario it checks: the result renders,
// no console errors or CSP violations, no sideways scrolling, the host theme is applied, text has
// enough contrast, and the frame reports its height. It also clicks through the details view, the
// "see photos" link, back to results, the image slot (on, broken, off, a tall portrait photo that must keep the 16:9 frame, and a photo still being looked up: retried until it loads, or given up after a bounded number of tries), the agent's email and phone as mailto: and tel: links, a town choice, a live theme
// switch, the "newer version available" notice (shown only when results name a newer widget
// version than the widget's own), a host that answers ui/initialize late (before and after the "no host" message) and the
// no-host fallback. The handshake cases shorten the widget's waits through the harness. Screenshots go to --out (default: a temp directory).
// The search layout: room above the heading, the order (heading, "not checked" line, map, homes,
// then "How this search was performed"), the homes row (sideways scrolling, keyboard, buttons,
// "Show these N as a grid" and back, map pin to card in both modes, vertical scrolling not trapped),
// the wording of the row and grid ("1–2 of top 6", "Top 6 of 56"), the count sentence under the
// heading, the town chip on cards and in details for homes listed in a nearby city, the
// collapsed section (button, aria-expanded, keyboard, height, remembered across details), the
// version line with and without a server commit, and a listings service that failed for all or
// part of a search.
//
//   pnpm widget:check [--out <dir>] [--chromium <path>]
//
// Uses playwright-core with an existing Chromium: --chromium, $CHROMIUM_PATH, Playwright's own
// download if present, or /usr/bin/chromium. Everything runs on 127.0.0.1; fixtures only.
import { existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Frame, type Page } from 'playwright-core'
import { checkWidgetBuild } from './build-widget.js'
import { SCENARIOS, startHarness } from './widget-harness.js'
import { WIDGET_VERSION } from '../src/widget.js'

const THEMES = ['light', 'dark'] as const
const WIDTHS = [360, 760] as const

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function findChromium(): string {
  const candidates = [arg('--chromium'), process.env.CHROMIUM_PATH]
  try {
    candidates.push(chromium.executablePath())
  } catch {
    // No Playwright-managed browser.
  }
  candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome')
  const found = candidates.find((c): c is string => typeof c === 'string' && c !== '' && existsSync(c))
  if (!found) throw new Error('No Chromium found. Pass --chromium <path> or set CHROMIUM_PATH.')
  return found
}

interface Problem { where: string, what: string }
const problems: Problem[] = []
const passed: string[] = []

function fail(where: string, what: string): void {
  problems.push({ where, what })
  console.log(`  FAIL ${where}: ${what}`)
}

function ok(where: string, what: string): void {
  passed.push(`${where}: ${what}`)
}

async function open(browser: Browser, base: string, query: Record<string, string>, width: number, errors: string[]): Promise<{ page: Page, frame: Frame }> {
  const page = await browser.newPage({ viewport: { width: width + 80, height: 6000 } })
  // tsx keeps function names with a __name helper that does not exist inside the page.
  await page.addInitScript('globalThis.__name = function (f) { return f }')
  page.on('console', (m) => {
    if (m.type() === 'error' || /Content Security Policy/i.test(m.text())) errors.push(m.text())
  })
  page.on('pageerror', e => errors.push(`page error: ${e.message}`))
  await page.goto(`${base}/?${new URLSearchParams({ width: String(width), ...query }).toString()}`)
  // The header fills its scenario list after loading; wait, so the frame does not move mid-click.
  await page.waitForFunction(() => document.querySelectorAll('#scenario option').length > 0)
  const handle = await page.waitForSelector('#widget')
  const frame = await handle.contentFrame()
  if (!frame) throw new Error('widget frame missing')
  await frame.waitForLoadState()
  return { page, frame }
}

async function waitRendered(frame: Frame): Promise<void> {
  await frame.waitForFunction(() => {
    const app = document.getElementById('app')
    return app !== null && app.getAttribute('aria-busy') === 'false' && !/Waiting for search results|Waiting for the chat app|Searching for homes/.test(app.textContent ?? '')
  }, null, { timeout: 15000 })
}

/** Checks that apply to every rendered state. */
async function commonChecks(where: string, page: Page, frame: Frame, theme: string, errors: string[]): Promise<void> {
  const layout = await frame.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
    theme: document.documentElement.getAttribute('data-theme'),
    bodyHeight: Math.ceil(document.body.getBoundingClientRect().height)
  }))
  if (layout.scrollWidth > layout.clientWidth + 1) fail(where, `scrolls sideways (${layout.scrollWidth}px content in ${layout.clientWidth}px)`)
  else ok(where, 'no sideways scrolling')
  if (layout.theme !== theme) fail(where, `data-theme is ${layout.theme}, expected ${theme}`)
  else ok(where, `theme ${theme} applied`)
  const reported = await page.evaluate(() => (window as unknown as { harness: { height: number } }).harness.height)
  if (Math.abs(reported - layout.bodyHeight) > 2) fail(where, `reported height ${reported}, content is ${layout.bodyHeight}`)
  else ok(where, 'reports its height to the host')

  const pageBg = theme === 'dark' ? [33, 33, 33] : [255, 255, 255]
  const low = await frame.evaluate((hostBg) => {
    function parse(c: string): number[] | null {
      const m = /rgba?\(([^)]+)\)/.exec(c)
      if (!m || !m[1]) return null
      const parts = m[1].split(/[ ,/]+/).filter(Boolean).map(Number)
      return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] === undefined ? 1 : parts[3]]
    }
    function lum(rgb: number[]): number {
      const [r, g, b] = rgb.map((v) => {
        const s = v / 255
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
      }) as [number, number, number]
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    function blend(top: number[], bottom: number[]): number[] {
      const a = top[3] ?? 1
      return [0, 1, 2].map(i => (top[i] ?? 0) * a + (bottom[i] ?? 0) * (1 - a))
    }
    function background(el: Element | null): number[] {
      const layers: number[][] = []
      for (let e = el; e; e = e.parentElement) {
        const c = parse(getComputedStyle(e).backgroundColor)
        if (c && (c[3] ?? 0) > 0) {
          layers.push(c)
          if ((c[3] ?? 0) >= 1) break
        }
      }
      let bg = hostBg
      for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i] ?? [0, 0, 0, 0], bg)
      return bg
    }
    const out: string[] = []
    const walker = document.createTreeWalker(document.getElementById('app') ?? document.body, NodeFilter.SHOW_TEXT)
    const seen = new Set<Element>()
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement
      if (!el || seen.has(el) || !(n.textContent ?? '').trim()) continue
      seen.add(el)
      if (el.closest('.sr-only') || el.getClientRects().length === 0) continue
      const style = getComputedStyle(el)
      const fg = parse(style.color)
      if (!fg) continue
      const bg = background(el)
      const opacity = Number(style.opacity)
      const fgOnBg = blend([fg[0] ?? 0, fg[1] ?? 0, fg[2] ?? 0, (fg[3] ?? 1) * opacity], bg)
      const l1 = lum(fgOnBg)
      const l2 = lum(bg)
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
      const size = parseFloat(style.fontSize)
      const bold = Number(style.fontWeight) >= 700
      const needed = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5
      if (ratio < needed) out.push(`"${(n.textContent ?? '').trim().slice(0, 40)}" ${ratio.toFixed(2)}:1 (needs ${needed})`)
    }
    return out
  }, pageBg)
  if (low.length > 0) fail(where, `low contrast: ${low.slice(0, 5).join('; ')}`)
  else ok(where, 'text contrast at least 4.5:1')

  if (errors.length > 0) fail(where, `console errors: ${errors.join(' | ').slice(0, 400)}`)
  else ok(where, 'no console errors or CSP violations')
}

/**
 * The first rendered element of the view sits at least 24px below the frame's top edge, at least
 * twice the side padding, and still does when the host resets the body's margin and padding.
 */
async function topSpacing(where: string, frame: Frame): Promise<void> {
  const m = await frame.evaluate(() => {
    const measure = () => {
      const first = document.getElementById('app')?.firstElementChild
      if (!first) return { top: -1, side: -1 }
      const box = first.getBoundingClientRect()
      return { top: box.top + window.scrollY, side: box.left }
    }
    const before = measure()
    document.body.style.setProperty('margin', '0', 'important')
    document.body.style.setProperty('padding', '0', 'important')
    const reset = measure()
    document.body.style.removeProperty('margin')
    document.body.style.removeProperty('padding')
    return { ...before, resetTop: reset.top }
  })
  if (m.top < 24 || m.top < 2 * m.side) fail(where, `content starts ${m.top}px from the top of the frame (side padding ${m.side}px)`)
  else if (m.resetTop < 24) fail(where, `with the body's padding reset, content starts ${m.resetTop}px from the top`)
  else ok(where, `room above the heading (${Math.round(m.top)}px, side ${Math.round(m.side)}px)`)
}

async function reportedHeight(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { harness: { height: number } }).harness.height)
}

/** Waits until the host has been told the content's current height. */
async function heightSettled(page: Page, frame: Frame): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const body = await frame.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height))
    if (Math.abs(await reportedHeight(page) - body) <= 2) return body
    await frame.waitForTimeout(50)
  }
  return reportedHeight(page)
}

/** Positions of the cards in the row, relative to the row's visible box. */
async function rowState(frame: Frame): Promise<{ scrollLeft: number, max: number, cards: { id: string, left: number, right: number, focus: boolean }[], width: number }> {
  return frame.evaluate(() => {
    const scroller = document.querySelector('.row-scroller') as HTMLElement
    const box = scroller.getBoundingClientRect()
    return {
      scrollLeft: scroller.scrollLeft,
      max: scroller.scrollWidth - scroller.clientWidth,
      width: box.width,
      cards: [...scroller.querySelectorAll('.card')].map((c) => {
        const r = c.getBoundingClientRect()
        return { id: c.getAttribute('data-home-id') ?? '', left: r.left - box.left, right: r.right - box.left, focus: c.classList.contains('card-focus') }
      })
    }
  })
}

async function shot(page: Page, out: string, name: string): Promise<void> {
  const el = await page.$('.frame-wrap')
  await el?.screenshot({ path: join(out, `${name}.png`) })
}

async function main(): Promise<void> {
  const stale = checkWidgetBuild()
  if (stale.length > 0) {
    for (const p of stale) console.error(p)
    process.exit(1)
  }
  const out = arg('--out') ?? join(tmpdir(), 'widget-check')
  mkdirSync(out, { recursive: true })
  const harness = await startHarness(0)
  const browser = await chromium.launch({ executablePath: findChromium(), headless: true })
  console.log(`harness ${harness.url}, screenshots in ${out}`)
  try {
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        // Every scenario renders cleanly.
        for (const scenario of Object.keys(SCENARIOS)) {
          const where = `${scenario} ${theme} ${width}px`
          const errors: string[] = []
          const { page, frame } = await open(browser, harness.url, { scenario, theme, photos: '1' }, width, errors)
          try {
            await waitRendered(frame)
            await frame.waitForTimeout(150)
            await commonChecks(where, page, frame, theme, errors)
            await topSpacing(where, frame)
            await shot(page, out, `${scenario}-${theme}-${width}`)
            // The same result with "How this search was performed" open: contrast, width, height.
            if (await frame.$('.how-toggle')) {
              const before = await heightSettled(page, frame)
              await frame.click('.how-toggle')
              await frame.waitForTimeout(150)
              const after = await heightSettled(page, frame)
              if (!(after > before)) fail(`${where} (open)`, `reported height did not grow when the section opened (${before} → ${after})`)
              else ok(`${where} (open)`, 'opening the section reports the taller height')
              await commonChecks(`${where} (open)`, page, frame, theme, errors)
              await shot(page, out, `${scenario}-${theme}-${width}-open`)
            }
          } catch (error) {
            fail(where, error instanceof Error ? error.message : String(error))
          } finally {
            await page.close()
          }
        }

        // Details flow from a card, the photos link, and back.
        {
          const where = `details-flow ${theme} ${width}px`
          const errors: string[] = []
          const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', theme, photos: '1', images: 'on' }, width, errors)
          try {
            await waitRendered(frame)
            const firstImg = await frame.waitForSelector('.card img')
            const natural = await firstImg.evaluate(img => (img as HTMLImageElement).complete ? (img as HTMLImageElement).naturalWidth : -1)
            await frame.waitForFunction(() => {
              const img = document.querySelector('.card img') as HTMLImageElement | null
              return img !== null && img.complete && img.naturalWidth > 0
            }, null, { timeout: 5000 }).then(() => ok(where, 'Street View slot loads an image from the server route when on'), () => fail(where, `image did not load (naturalWidth ${natural})`))
            await shot(page, out, `images-on-${theme}-${width}`)
            const firstAddress = await frame.$eval('.card .address', el => el.textContent)
            await frame.click('.card button.primary')
            await frame.waitForSelector('.details h1.price', { timeout: 10000 })
            const detailsAddress = await frame.$eval('.details .address', el => el.textContent)
            if (detailsAddress !== firstAddress) fail(where, `details show ${detailsAddress}, clicked ${firstAddress}`)
            else ok(where, 'Details calls get_home_details for the clicked home')
            await frame.waitForTimeout(150)
            await commonChecks(`${where} (details)`, page, frame, theme, errors)
            await topSpacing(`${where} (details)`, frame)
            await shot(page, out, `details-${theme}-${width}`)
            await frame.click('.details .link-btn')
            await page.waitForFunction(() => (window as unknown as { harness: { links: string[] } }).harness.links.length > 0, null, { timeout: 5000 })
            const links = await page.evaluate(() => (window as unknown as { harness: { links: string[] } }).harness.links)
            if (!links[0]?.startsWith('https://example.com/photos/')) fail(where, `see photos opened ${links[0]}`)
            else ok(where, '"See photos" goes through the host\'s open-link')
            // "Listed by": the email and phone are mailto: and tel: links, opened through the host.
            const contacts = await frame.$$eval('.details a.contact-link', els => els.map(a => ({ href: a.getAttribute('href') ?? '', text: a.textContent ?? '' })))
            const mail = contacts.find(c => c.href.startsWith('mailto:'))
            const tel = contacts.find(c => c.href.startsWith('tel:'))
            if (!mail || !/^mailto:[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(mail.href) || mail.href !== `mailto:${mail.text}`) fail(where, `email link ${JSON.stringify(mail)}`)
            else ok(where, 'the agent\'s email is a mailto: link')
            if (!tel || !/^tel:\+1\d{10}$/.test(tel.href)) fail(where, `phone link ${JSON.stringify(tel)}`)
            else ok(where, 'the agent\'s phone is a tel: link')
            if (mail) {
              await frame.click('.details a.contact-link[href^="mailto:"]')
              await page.waitForFunction(() => (window as unknown as { harness: { links: string[] } }).harness.links.some(l => l.startsWith('mailto:')), null, { timeout: 5000 })
                .then(() => ok(where, 'the email link goes through the host\'s open-link'), () => fail(where, 'the email link did not reach the host'))
            }
            await frame.click('button.plain')
            await frame.waitForSelector('.cards')
            const focused = await frame.evaluate(() => document.activeElement?.closest('[data-home-id]')?.querySelector('.address')?.textContent ?? null)
            if (focused !== firstAddress) fail(where, `after Back, focus is on ${focused}`)
            else ok(where, 'Back returns to the results with focus on the same card')
          } catch (error) {
            fail(where, error instanceof Error ? error.message : String(error))
          } finally {
            await page.close()
          }
        }
      }
    }

    // Broken images fall back to the placeholder.
    {
      const where = 'images-broken'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', images: 'broken' }, 760, errors)
      try {
        await waitRendered(frame)
        // Images load lazily, so only the first card's has been requested.
        await frame.waitForFunction(() => document.querySelector('.card .media')?.querySelector('.ph') != null, null, { timeout: 5000 })
        const first = await frame.$eval('.card .media', el => el.querySelector('.ph') !== null && el.querySelector('img') === null)
        if (!first) fail(where, 'first card still shows a broken image')
        else ok(where, 'a failing image URL falls back to the placeholder')
        await shot(page, out, 'images-broken')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A photo still being looked up when the result was sent: the slot says it is looking, tries the
    // image route again, and shows the photo once the route has it.
    {
      const where = 'photo-pending'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', images: 'pending', retry_ms: '700' }, 760, errors)
      try {
        await waitRendered(frame)
        await frame.waitForFunction(() => document.querySelector('.card .media .ph')?.textContent === 'Looking for a photo…', null, { timeout: 5000 })
          .then(() => ok(where, 'a pending photo that is not stored yet shows "Looking for a photo…"'), () => fail(where, 'no "Looking for a photo…" placeholder'))
        await shot(page, out, 'photo-pending-looking')
        await frame.waitForFunction(() => {
          const img = document.querySelector('.card .media img') as HTMLImageElement | null
          return img !== null && img.complete && img.naturalWidth > 0
        }, null, { timeout: 10000 })
        const caption = await frame.$eval('.card .media', el => el.querySelector('.caption')?.textContent ?? null)
        const src = await frame.$eval('.card .media img', el => (el as HTMLImageElement).src)
        if (caption !== 'Photo from web search' || !/[?&]try=2$/.test(src)) fail(where, `after retries: caption ${JSON.stringify(caption)}, src ${src}`)
        else ok(where, 'the photo shows once the image route has it')
        await shot(page, out, 'photo-pending-found')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A pending photo the lookup never finds: a bounded number of tries, then "No photo available".
    {
      const where = 'photo-pending-none'
      const errors: string[] = []
      const requests = new Map<string, number>()
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', images: 'pending-none', retry_ms: '40' }, 760, errors)
      page.on('request', (r) => {
        const u = new URL(r.url())
        if (u.pathname.startsWith('/no-photos/')) requests.set(u.pathname, (requests.get(u.pathname) ?? 0) + 1)
      })
      try {
        await waitRendered(frame)
        await frame.waitForFunction(() => document.querySelector('.card .media .ph')?.textContent === 'No photo available', null, { timeout: 10000 })
        await frame.waitForTimeout(500)
        const most = Math.max(0, ...requests.values())
        if (most < 2 || most > 9) fail(where, `one home's image was requested ${most} times (expected 2 to 9: the first try and up to 8 retries)`)
        else ok(where, `gives up after ${most} requests and shows "No photo available"`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A stored web-search photo: shown with its caption, and a tall portrait image keeps the card's
    // 16:9 frame (the same height as a placeholder card at the same width).
    for (const width of [360, 760]) {
      const where = `photo-portrait ${width}px`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', images: 'photo' }, width, errors)
      try {
        await waitRendered(frame)
        await frame.waitForFunction(() => {
          const img = document.querySelector('.card .media img') as HTMLImageElement | null
          return img !== null && img.complete && img.naturalWidth > 0
        }, null, { timeout: 5000 })
        const m = await frame.$eval('.card .media', (el) => {
          const img = el.querySelector('img') as HTMLImageElement
          const box = el.getBoundingClientRect()
          const imgBox = img.getBoundingClientRect()
          return {
            w: box.width,
            h: box.height,
            imgH: imgBox.height,
            natural: [img.naturalWidth, img.naturalHeight],
            caption: el.querySelector('.caption')?.textContent ?? null
          }
        })
        if (!(m.natural[1]! > m.natural[0]! * 2)) fail(where, `harness image is not portrait (${m.natural.join('x')})`)
        if (Math.abs(m.h - m.w * 9 / 16) > 1.5) fail(where, `media frame is ${m.w}x${m.h}, not 16:9`)
        else if (Math.abs(m.imgH - m.h) > 1.5) fail(where, `image is ${m.imgH}px tall in a ${m.h}px frame`)
        else ok(where, 'a tall portrait photo fills the 16:9 frame without changing its height')
        if (m.caption !== 'Photo from web search') fail(where, `caption is ${JSON.stringify(m.caption)}`)
        else ok(where, 'a stored photo is captioned "Photo from web search"')
        await commonChecks(where, page, frame, 'light', errors)
        await shot(page, out, `photo-portrait-${width}`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The map: one pin per home, tiles from the named tile server, zoom, and a pin jumps to its card.
    {
      const where = 'map'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle' }, 760, errors)
      try {
        await waitRendered(frame)
        await frame.waitForFunction(() => document.querySelectorAll('.map-tiles img').length > 0, null, { timeout: 5000 })
        const counts = await frame.evaluate(() => ({
          pins: document.querySelectorAll('.map-pin').length,
          shown: [...document.querySelectorAll('.map-pins li')].filter(li => !(li as HTMLElement).hidden).length,
          cards: document.querySelectorAll('.card').length,
          numbered: document.querySelectorAll('.card .pin-num').length,
          loaded: [...document.querySelectorAll('.map-tiles img')].every(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0),
          credit: document.querySelector('.map-credit')?.textContent ?? ''
        }))
        if (counts.pins !== counts.cards || counts.shown !== counts.cards || counts.numbered !== counts.cards) fail(where, `pins/shown/numbered/cards: ${JSON.stringify(counts)}`)
        else ok(where, 'every home has a visible pin and a numbered card')
        if (!counts.loaded) fail(where, 'a map tile did not load')
        else ok(where, 'map tiles load under the declared CSP')
        if (!/OpenStreetMap/.test(counts.credit)) fail(where, `map credit is "${counts.credit}"`)
        else ok(where, 'the map credits OpenStreetMap')
        const before = await frame.$eval('.map-tiles img', el => (el as HTMLImageElement).src)
        await frame.click('.map-zoom button[aria-label="Zoom in"]')
        const after = await frame.$eval('.map-tiles img', el => (el as HTMLImageElement).src)
        if (before === after) fail(where, 'zooming in did not change the tiles')
        else ok(where, 'zoom in loads the next zoom level')
        await frame.click('.map-zoom button[aria-label="Zoom out"]')
        // Dragging and the arrow keys both move the map, and a drag is not a click on a pin.
        const pinAt = () => frame.$eval('.map-pins li', el => (el as HTMLElement).style.transform)
        const start = await pinAt()
        const box = await (await frame.$('.map-frame'))!.boundingBox()
        if (!box) throw new Error('no map frame box')
        await page.mouse.move(box.x + 60, box.y + 60)
        await page.mouse.down()
        await page.mouse.move(box.x + 100, box.y + 90, { steps: 4 })
        await page.mouse.up()
        const dragged = await pinAt()
        await frame.focus('.map-frame')
        await page.keyboard.press('ArrowRight')
        const keyed = await pinAt()
        if (start === dragged || dragged === keyed) fail(where, `pan did not move the pins: ${start} / ${dragged} / ${keyed}`)
        else ok(where, 'dragging and the arrow keys pan the map')
        if (await frame.$('.card-focus')) fail(where, 'a drag counted as a pin click')
        await page.keyboard.press('ArrowLeft')
        await page.mouse.move(box.x + 100, box.y + 90)
        await page.mouse.down()
        await page.mouse.move(box.x + 60, box.y + 60, { steps: 4 })
        await page.mouse.up()
        const target = await frame.$eval('.map-pin', el => el.getAttribute('aria-label') ?? '')
        await frame.click('.map-pin')
        const focused = await frame.$eval('.card-focus .address', el => el.textContent ?? '').catch(() => '')
        if (!focused || !target.includes(focused)) fail(where, `pin "${target}" focused card "${focused}"`)
        else ok(where, 'selecting a pin highlights its card')
        await commonChecks(where, page, frame, 'light', errors)
        await shot(page, out, 'map')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // With the map switched off the widget shows cards only and names no tile server.
    {
      const where = 'map-off'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', map: 'off' }, 760, errors)
      try {
        await waitRendered(frame)
        const n = await frame.evaluate(() => document.querySelectorAll('.map, .pin-num, .map-tiles img').length)
        if (n !== 0) fail(where, 'map parts are shown with the map off')
        else ok(where, 'no map and no pin numbers when the map is off')
        await commonChecks(where, page, frame, 'light', errors)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The layout of a search result, at both widths.
    for (const width of WIDTHS) {
      const where = `layout ${width}px`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle' }, width, errors)
      try {
        await waitRendered(frame)
        await heightSettled(page, frame)
        const order = await frame.evaluate(() => {
          const pick = ['h1', '.unverified-line', '.map', '.homes', '#how-performed']
          const els = pick.map(sel => document.querySelector(sel))
          const tops = els.map(el => (el ? el.getBoundingClientRect().top : null))
          return { tops, missing: pick.filter((_, i) => !els[i]) }
        })
        const tops = order.tops.filter((t): t is number => t !== null)
        if (order.missing.length > 0) fail(where, `missing: ${order.missing.join(', ')}`)
        else if (tops.some((t, i) => i > 0 && t <= tops[i - 1]!)) fail(where, `order is wrong: ${JSON.stringify(order.tops)}`)
        else ok(where, 'heading, "not checked" line, map, homes, then "How this search was performed"')

        // Collapsed by default: a real button, aria-expanded false, body hidden, criteria inside it.
        const how = await frame.evaluate(() => {
          const btn = document.querySelector('#how-performed .how-toggle') as HTMLButtonElement | null
          const body = document.getElementById(btn?.getAttribute('aria-controls') ?? '')
          return {
            tag: btn?.tagName,
            expanded: btn?.getAttribute('aria-expanded'),
            hidden: body?.hidden,
            text: btn?.textContent ?? '',
            chipsInside: body?.querySelectorAll('.chip').length ?? 0,
            funnelInside: body?.querySelectorAll('.funnel-row').length ?? 0,
            chipsOutsideCards: [...document.querySelectorAll('.chip')].filter(c => !c.closest('.card') && !c.closest('#how-performed')).length
          }
        })
        if (how.tag !== 'BUTTON' || how.expanded !== 'false' || how.hidden !== true) fail(where, `section not a collapsed disclosure: ${JSON.stringify(how)}`)
        else ok(where, '"How this search was performed" is a collapsed button disclosure (aria-expanded="false")')
        if (!/How this search was performed/.test(how.text)) fail(where, `section title is "${how.text}"`)
        if (how.chipsInside === 0 || how.funnelInside === 0 || how.chipsOutsideCards > 0) fail(where, `criteria and funnel are not inside the section: ${JSON.stringify(how)}`)
        else ok(where, 'criteria chips and the funnel live inside the section')

        // The "not checked" line names the criterion, and "Details below" opens the section.
        const line = await frame.$eval('.unverified-line', el => el.textContent ?? '')
        if (!/Not checked:/.test(line) || !/pool/.test(line) || !/no field for this/.test(line)) fail(where, `not-checked line is "${line}"`)
        else ok(where, 'the "not checked" line names the criterion and why, above the map')
        // Clicked on the element itself: a pointer click on an inline link inside the harness frame
        // now and then misses under load (seen with the credit link below too), never in isolation.
        await frame.$eval('.unverified-line button', el => (el as HTMLButtonElement).click())
        await frame.waitForTimeout(100)
        const opened = await frame.evaluate(() => ({
          expanded: document.querySelector('.how-toggle')?.getAttribute('aria-expanded'),
          focused: document.activeElement?.classList.contains('how-toggle') ?? false
        }))
        if (opened.expanded !== 'true' || !opened.focused) fail(where, `"Details below" left the section ${JSON.stringify(opened)}`)
        else ok(where, '"Details below" opens the section and moves focus to it')

        // Keyboard: Enter and Space toggle it.
        await frame.focus('.how-toggle')
        await page.keyboard.press('Enter')
        const afterEnter = await frame.$eval('.how-toggle', el => el.getAttribute('aria-expanded'))
        await page.keyboard.press('Space')
        const afterSpace = await frame.$eval('.how-toggle', el => el.getAttribute('aria-expanded'))
        if (afterEnter !== 'false' || afterSpace !== 'true') fail(where, `keyboard toggling gave ${afterEnter} then ${afterSpace}`)
        else ok(where, 'Enter and Space open and close the section')
        const version = await frame.$eval('.version-line', el => el.textContent ?? '')
        if (version !== `Widget v${WIDGET_VERSION} · server unknown`) fail(where, `version line is "${version}"`)
        else ok(where, 'version line says "server unknown" without a commit')
        await heightSettled(page, frame)
        await commonChecks(where, page, frame, 'light', errors)

        // The row: the default, one line of cards that scrolls sideways inside itself.
        const row = await rowState(frame)
        const grid = await frame.$('.cards:not(.row)')
        if (grid || row.cards.length !== 5) fail(where, `row is not the default (${row.cards.length} cards in the row)`)
        else ok(where, 'homes show as one row by default')
        if (!(row.max > 0) || !row.cards.some(c => c.left < row.width && c.right > row.width)) fail(where, `no card peeks in at the edge: ${JSON.stringify(row)}`)
        else ok(where, 'the next card peeks in at the edge')
        const rowTop = await frame.$$eval('.row-scroller .card', els => new Set(els.map(e => Math.round(e.getBoundingClientRect().top))).size)
        if (rowTop !== 1) fail(where, 'row cards are not on one line')
        const media = await frame.$$eval('.row-scroller .card .media', els => els.map((e) => {
          const r = e.getBoundingClientRect()
          return Math.abs(r.height - r.width * 9 / 16) <= 1.5
        }))
        if (media.some(m => !m)) fail(where, 'a row card\'s photo frame is not 16:9')
        else ok(where, 'row cards keep the 16:9 photo frame')
        const btns = async () => frame.evaluate(() => [...document.querySelectorAll('.row-btn')].map(b => b.getAttribute('aria-disabled')))
        const start = await btns()
        if (start[0] !== 'true' || start[1] !== 'false') fail(where, `previous/next at the start: ${JSON.stringify(start)}`)
        await frame.click('.row-btn[aria-label="Next homes"]')
        await frame.waitForTimeout(600)
        const moved = await rowState(frame)
        const afterNext = await btns()
        if (!(moved.scrollLeft > 0) || afterNext[0] !== 'false') fail(where, `"Next homes" did not scroll the row (${moved.scrollLeft}, ${JSON.stringify(afterNext)})`)
        else ok(where, '"Next homes" scrolls the row and enables "Previous homes"')
        const info = await frame.$eval('.homes-info', el => el.textContent ?? '')
        if (!/of 5/.test(info)) fail(where, `row position reads "${info}"`)
        else ok(where, `the row says where it is ("${info}")`)
        await frame.evaluate(() => document.querySelector('.row-scroller')!.scrollTo({ left: 0 }))
        await frame.focus('.row-scroller')
        await page.keyboard.press('ArrowRight')
        await frame.waitForTimeout(500)
        const keyed = await rowState(frame)
        if (!(keyed.scrollLeft > 0)) fail(where, 'the arrow keys do not scroll the focused row')
        else ok(where, 'the row takes focus and scrolls with the arrow keys')
        await frame.evaluate(() => document.querySelector('.row-scroller')!.scrollTo({ left: 0 }))
        await frame.waitForTimeout(100)

        // Map pin to card in the row: the row scrolls to the card and highlights it.
        await frame.$$eval('.map-pin', els => (els[els.length - 1] as HTMLButtonElement).click())
        await frame.waitForTimeout(900)
        const pinned = await rowState(frame)
        const last = pinned.cards[pinned.cards.length - 1]!
        if (!last.focus || last.left < -1 || last.right > pinned.width + 1) fail(where, `pin 5 did not bring its card into the row's view: ${JSON.stringify(last)} in ${pinned.width}`)
        else ok(where, 'a map pin scrolls the row to its card and highlights it')
        const focusedId = await frame.evaluate(() => document.activeElement?.closest('.card')?.getAttribute('data-home-id'))
        if (focusedId !== last.id) fail(where, 'focus did not move to the pinned card')
        await shot(page, out, `row-pinned-${width}`)

        // "Show these 5 as a grid": the grid, every card in the frame; then back to the row.
        const rowHeight = await heightSettled(page, frame)
        await frame.click('.homes-bar .view-toggle')
        await frame.waitForTimeout(150)
        const gridState = await frame.evaluate(() => ({
          grid: document.querySelector('.cards:not(.row)') !== null,
          toggle: document.querySelector('.homes-bar .view-toggle')?.textContent ?? '',
          focused: document.activeElement?.classList.contains('view-toggle') ?? false,
          outside: [...document.querySelectorAll('.card')].filter(c => c.getBoundingClientRect().right > document.documentElement.clientWidth).length
        }))
        const gridHeight = await heightSettled(page, frame)
        if (!gridState.grid || gridState.outside > 0 || gridState.toggle !== 'Show as a row' || !gridState.focused) fail(where, `"Show these 5 as a grid" did not show the grid: ${JSON.stringify(gridState)}`)
        else ok(where, '"Show these 5 as a grid" shows every card in a grid and keeps focus on the toggle')
        if (width === 360 && !(gridHeight > rowHeight)) fail(where, `grid height ${gridHeight} not above row height ${rowHeight}`)
        else ok(where, 'the reported height follows the grid')
        await commonChecks(`${where} (grid)`, page, frame, 'light', errors)
        await shot(page, out, `grid-${width}`)
        await frame.$$eval('.map-pin', els => (els[els.length - 1] as HTMLButtonElement).click())
        await frame.waitForTimeout(600)
        const gridPin = await frame.evaluate(() => {
          const cards = [...document.querySelectorAll('.card')]
          const c = cards[cards.length - 1]!
          return { focus: c.classList.contains('card-focus'), active: document.activeElement?.closest('.card') === c }
        })
        if (!gridPin.focus || !gridPin.active) fail(where, `pin in grid mode: ${JSON.stringify(gridPin)}`)
        else ok(where, 'a map pin highlights and focuses its card in the grid')

        // The choice and the open section survive the details view and back.
        await frame.click('.card button.primary')
        await frame.waitForSelector('.details h1.price', { timeout: 10000 })
        await frame.click('button.plain')
        await frame.waitForSelector('.cards')
        const kept = await frame.evaluate(() => ({
          grid: document.querySelector('.cards:not(.row)') !== null,
          open: document.querySelector('.how-toggle')?.getAttribute('aria-expanded')
        }))
        if (!kept.grid || kept.open !== 'true') fail(where, `after details and back: ${JSON.stringify(kept)}`)
        else ok(where, 'the grid choice and the open section are remembered across details and back')
        await frame.click('.homes-foot .view-toggle')
        await frame.waitForTimeout(150)
        if (await frame.$('.cards.row') === null) fail(where, '"Show fewer" did not go back to the row')
        else ok(where, '"Show fewer" goes back to the row')
        await heightSettled(page, frame)
        await commonChecks(`${where} (back to row)`, page, frame, 'light', errors)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A wheel or swipe up and down over the row still scrolls the chat: the row does not trap it.
    {
      const where = 'row-vertical-scroll'
      const errors: string[] = []
      const page = await browser.newPage({ viewport: { width: 440, height: 700 } })
      await page.addInitScript('globalThis.__name = function (f) { return f }')
      page.on('pageerror', e => errors.push(e.message))
      try {
        await page.goto(`${harness.url}/?scenario=seattle&width=360`)
        const frame = (await (await page.waitForSelector('#widget')).contentFrame())!
        await waitRendered(frame)
        await frame.waitForTimeout(200)
        await frame.$eval('.row-scroller', el => el.scrollIntoView({ block: 'center' }))
        const box = (await (await frame.$('.row-scroller'))!.boundingBox())!
        const before = await page.evaluate(() => window.scrollY)
        await page.mouse.move(box.x + box.width / 2, box.y + 40)
        await page.mouse.wheel(0, 300)
        await page.waitForTimeout(400)
        const after = await page.evaluate(() => window.scrollY)
        const left = await frame.$eval('.row-scroller', el => el.scrollLeft)
        if (!(after > before) || left !== 0) fail(where, `vertical wheel over the row: page ${before} → ${after}, row scrollLeft ${left}`)
        else ok(where, 'a vertical wheel over the row scrolls the page, not the row')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The row and grid say what the widget has: the returned homes, never "all" of a larger total.
    for (const [scenario, top] of [['seattle', false], ['mercer', true]] as const) {
      for (const width of WIDTHS) {
        const where = `homes-wording ${scenario} ${width}px`
        const errors: string[] = []
        const { page, frame } = await open(browser, harness.url, { scenario }, width, errors)
        try {
          await waitRendered(frame)
          await frame.waitForTimeout(200)
          const read = () => frame.evaluate(() => ({
            info: document.querySelector('.homes-info')?.textContent ?? '',
            toggle: document.querySelector('.homes-bar .view-toggle')?.textContent ?? '',
            foot: document.querySelector('.homes-foot .view-toggle')?.textContent ?? null,
            n: document.querySelectorAll('.card').length,
            h1: document.querySelector('h1')?.textContent ?? '',
            count: document.querySelector('.count-line')?.textContent ?? ''
          }))
          const row = await read()
          const total = Number(/of ([\d,]+) homes/.exec(row.h1)?.[1]?.replace(/,/g, '') ?? row.n)
          if (row.toggle !== `Show these ${row.n} as a grid`) fail(where, `row toggle reads "${row.toggle}"`)
          else ok(where, `row toggle reads "${row.toggle}"`)
          const rowInfo = new RegExp(`^\\d+(?:–\\d+)? of ${top ? 'top ' : ''}${row.n}(?: · scroll for more)?$`)
          if (!rowInfo.test(row.info)) fail(where, `row position reads "${row.info}"`)
          else ok(where, `row position reads "${row.info}"`)
          if (top !== (total > row.n)) fail(where, `scenario expected ${top ? 'more' : 'no more'} matches than shown (${total} for ${row.n})`)
          if (!/^(?:No homes|[\d,]+ homes?) (?:for sale|for rent) matched every filter/.test(row.count)) fail(where, `no count sentence under the heading: "${row.count}"`)
          else ok(where, 'the count sentence shows under the heading')
          if (/\bSay\b|summary_instruction|outside_named_towns/.test(row.count)) fail(where, 'the count sentence carries instructions for the model')
          await frame.click('.homes-bar .view-toggle')
          await frame.waitForTimeout(150)
          const grid = await read()
          const gridInfo = top ? `Top ${row.n} of ${total}` : `${row.n} homes`
          if (grid.info !== gridInfo) fail(where, `grid info reads "${grid.info}", expected "${gridInfo}"`)
          else ok(where, `grid info reads "${grid.info}"`)
          if (grid.toggle !== 'Show as a row' || grid.foot !== 'Show fewer') fail(where, `grid toggles read "${grid.toggle}" and "${grid.foot}"`)
          if (/show more|show all/i.test(await frame.evaluate(() => document.getElementById('app')?.textContent ?? ''))) fail(where, 'a "show more" or "show all" control is offered')
          await commonChecks(where, page, frame, 'light', errors)
          await shot(page, out, `homes-wording-${scenario}-${width}`)
        } catch (error) {
          fail(where, error instanceof Error ? error.message : String(error))
        } finally {
          await page.close()
        }
      }
    }

    // Homes whose listing gives a city other than the named towns carry a neutral chip on the card
    // and in the details view; the others carry none.
    for (const theme of THEMES) {
      for (const width of WIDTHS) {
        const where = `town-chip ${theme} ${width}px`
        const errors: string[] = []
        const { page, frame } = await open(browser, harness.url, { scenario: 'towns-tagged', theme }, width, errors)
        try {
          await waitRendered(frame)
          await frame.click('.homes-bar .view-toggle')
          await frame.waitForTimeout(150)
          const cards = await frame.$$eval('.card', els => els.map(c => ({
            chip: c.querySelector('.chip.town')?.textContent ?? null,
            title: c.querySelector('.chip.town')?.getAttribute('title') ?? '',
            address: c.querySelector('.address')?.textContent ?? '',
            right: c.querySelector('.chip.town')?.getBoundingClientRect().right ?? 0,
            cardRight: c.getBoundingClientRect().right
          })))
          const tagged = cards.filter(c => c.chip !== null)
          const plain = cards.filter(c => c.chip === null)
          if (tagged.length === 0 || plain.length === 0) fail(where, `expected tagged and untagged cards, got ${tagged.length} and ${plain.length}`)
          else ok(where, `${tagged.length} of ${cards.length} cards carry the town chip`)
          for (const c of tagged) {
            const m = /^Listed in (.+?) · [\d.]+ mi from (Lawrence|Ewing)$/.exec(c.chip ?? '')
            if (!m) fail(where, `chip reads "${c.chip}"`)
            else if (!c.address.includes(m[1]!)) fail(where, `chip city ${m[1]} is not in the address "${c.address}"`)
            if (!/not a town you named/.test(c.title)) fail(where, `chip title reads "${c.title}"`)
            if (c.right > c.cardRight + 1) fail(where, 'the chip overflows its card')
          }
          if (plain.some(c => /Lawrenceville|Trenton|Mercerville/.test(c.address))) fail(where, 'a home listed in a nearby city has no chip')
          const count = await frame.$eval('.count-line', el => el.textContent ?? '')
          if (!/: \d+ listed in Lawrence or Ewing, \d+ listed in nearby cit(?:y|ies)\./.test(count)) fail(where, `the count sentence does not split: "${count}"`)
          else ok(where, 'the count sentence splits the named towns from nearby cities')
          await commonChecks(where, page, frame, theme, errors)
          await shot(page, out, `town-chip-${theme}-${width}`)
          // The same chip in the details view of a tagged home.
          const index = await frame.$$eval('.card', els => els.findIndex(c => c.querySelector('.chip.town') !== null))
          await frame.$$eval('.card .actions .primary', (els, i) => (els[i] as HTMLButtonElement).click(), index)
          await frame.waitForSelector('.details-head', { timeout: 10000 })
          await frame.waitForFunction(() => !document.querySelector('.details .spinner'))
          const detailChip = await frame.$eval('.details-head', el => el.querySelector('.chip.town')?.textContent ?? null)
          if (detailChip !== tagged[0]?.chip) fail(where, `details chip reads "${detailChip}", card "${tagged[0]?.chip}"`)
          else ok(where, 'the details view shows the same chip')
          await commonChecks(`${where} (details)`, page, frame, theme, errors)
          await shot(page, out, `town-chip-details-${theme}-${width}`)
        } catch (error) {
          fail(where, error instanceof Error ? error.message : String(error))
        } finally {
          await page.close()
        }
      }
    }

    // Results with nothing unverified have no "not checked" line.
    for (const scenario of ['mercer', 'denver-rent']) {
      const where = `unverified-absent ${scenario}`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario }, 360, errors)
      try {
        await waitRendered(frame)
        if (await frame.$('.unverified-line') !== null) fail(where, 'a "not checked" line shows with nothing unverified')
        else ok(where, 'no "not checked" line when every criterion was checked')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The version line names the server's commit when results carry one.
    for (const theme of THEMES) {
      const where = `version-line ${theme}`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', theme, commit: 'c3b5ad7' }, 360, errors)
      try {
        await waitRendered(frame)
        await frame.click('.how-toggle')
        const version = await frame.$eval('.version-line', el => el.textContent ?? '')
        if (version !== `Widget v${WIDGET_VERSION} · server c3b5ad7`) fail(where, `version line is "${version}"`)
        else ok(where, `version line reads "${version}"`)
        await heightSettled(page, frame)
        await commonChecks(where, page, frame, theme, errors)
        await shot(page, out, `version-line-${theme}`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The listings service failed for every request: an error, not "no homes".
    for (const width of WIDTHS) {
      const where = `source-down ${width}px`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'source-down' }, width, errors)
      try {
        await waitRendered(frame)
        const v = await frame.evaluate(() => ({
          h1: document.querySelector('h1')?.textContent ?? '',
          text: document.getElementById('app')?.textContent ?? '',
          funnel: document.querySelectorAll('.funnel, #how-performed, .cards').length,
          alert: document.querySelector('[role="alert"]') !== null
        }))
        if (v.h1 !== 'The listings service did not answer' || !v.alert) fail(where, `heading is "${v.h1}"`)
        else ok(where, 'says the listings service did not answer, as an alert')
        if (!/Try again in a minute/.test(v.text)) fail(where, 'no "Try again in a minute"')
        if (/No homes (?:for sale|for rent)|matched|wider area|widen|fetched/i.test(v.text) || v.funnel > 0) fail(where, `reads like an empty result: "${v.text.slice(0, 200)}"`)
        else ok(where, 'no funnel, no "no homes matched", no advice to widen the area')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The listing allowance is used up and nothing was saved: only the allowance message.
    for (const width of WIDTHS) {
      const where = `cap-nothing-saved ${width}px`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'cap-nothing-saved' }, width, errors)
      try {
        await waitRendered(frame)
        const text = await frame.evaluate(() => document.getElementById('app')?.textContent ?? '')
        const said = (text.match(/allowance/gi) ?? []).length
        if (!/Listing allowance used up/.test(text)) fail(where, `no allowance message: "${text.slice(0, 200)}"`)
        else ok(where, 'says the listing allowance is used up')
        if (/wider area|No listings came back|listings source had nothing/i.test(text)) fail(where, `also says to widen the area: "${text.slice(0, 300)}"`)
        else ok(where, 'no advice to widen the area')
        if (said > 3) fail(where, `the allowance is said ${said} times`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // It failed for one of two cities: the homes that came back, with a partial-results line.
    {
      const where = 'source-partial'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'source-partial' }, 760, errors)
      try {
        await waitRendered(frame)
        const v = await frame.evaluate(() => ({
          line: document.querySelector('.alert-line.partial')?.textContent ?? null,
          cards: document.querySelectorAll('.card').length,
          dupes: [...document.querySelectorAll('.notices li')].filter(li => /did not answer/.test(li.textContent ?? '')).length,
          beforeMap: (() => {
            const a = document.querySelector('.alert-line.partial')
            const m = document.querySelector('.map')
            return a && m ? a.getBoundingClientRect().top < m.getBoundingClientRect().top : false
          })()
        }))
        if (!v.line || !/Partial results/.test(v.line) || !v.beforeMap) fail(where, `partial line: ${JSON.stringify(v)}`)
        else ok(where, 'a partial-results line sits above the map')
        if (v.cards === 0) fail(where, 'the homes that did come back are not shown')
        else ok(where, `shows the ${v.cards} homes that came back`)
        if (v.dupes > 0) fail(where, 'the failure is said twice (notice and line)')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // Picking a town sends a follow-up message through the host.
    {
      const where = 'clarify-choice'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'clarify' }, 420, errors)
      try {
        await waitRendered(frame)
        await frame.click('.candidates button')
        await page.waitForFunction(() => (window as unknown as { harness: { messages: unknown[] } }).harness.messages.length === 1, null, { timeout: 5000 })
        ok(where, 'choosing a town sends ui/message')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // OpenStreetMap credit: shown next to real map data, linked, and in the details' Nearby panel;
    // never for made-up fixture measurements.
    for (const theme of THEMES) {
      const where = `osm-credit ${theme}`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', theme, osm: '1' }, 420, errors)
      try {
        await waitRendered(frame)
        const credit = await frame.$eval('.credit a', a => ({ text: a.textContent, href: a.getAttribute('href') }))
        if (credit.text !== '© OpenStreetMap contributors' || credit.href !== 'https://www.openstreetmap.org/copyright') fail(where, `credit is ${JSON.stringify(credit)}`)
        else ok(where, 'results with distances and street checks credit OpenStreetMap, linked')
        await commonChecks(where, page, frame, theme, errors)
        await shot(page, out, `osm-credit-${theme}`)
        await frame.$eval('.credit a', el => (el as HTMLAnchorElement).click())
        await page.waitForFunction(() => (window as unknown as { harness: { links: string[] } }).harness.links.length > 0, null, { timeout: 5000 })
        const links = await page.evaluate(() => (window as unknown as { harness: { links: string[] } }).harness.links)
        if (links[0] !== 'https://www.openstreetmap.org/copyright') fail(where, `credit opened ${links[0]}`)
        else ok(where, 'the credit link goes through the host\'s open-link')
        await frame.click('.card button.primary')
        await frame.waitForSelector('.details h1.price', { timeout: 10000 })
        const inDetails = await frame.$$eval('.details .panel .credit a', els => els.length)
        if (inDetails !== 1) fail(where, `details show ${inDetails} credits`)
        else ok(where, 'the details\' Nearby panel credits OpenStreetMap')
        await commonChecks(`${where} (details)`, page, frame, theme, errors)
        await shot(page, out, `osm-credit-details-${theme}`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }
    {
      const where = 'osm-credit-absent'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle' }, 420, errors)
      try {
        await waitRendered(frame)
        if (await frame.$('.credit') !== null) fail(where, 'made-up fixture measurements are credited to OpenStreetMap')
        else ok(where, 'no OpenStreetMap credit for made-up measurements')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A host running an old copy of the widget: results name a newer version, and the widget says
    // how to get it, at the top of the search and the details view, in both themes.
    for (const theme of THEMES) {
      for (const scenario of ['seattle', 'details']) {
        const where = `update-notice ${scenario} ${theme}`
        const errors: string[] = []
        const { page, frame } = await open(browser, harness.url, { scenario, theme, server_version: 'newer' }, 360, errors)
        try {
          await waitRendered(frame)
          const notice = await frame.evaluate(() => {
            const el = document.querySelector('#app > .update-notice')
            return { text: el?.textContent ?? null, first: document.getElementById('app')?.firstElementChild === el }
          })
          if (!notice.text || !/newer version of this view/.test(notice.text) || !/Homes by Rocco and press Refresh tools/.test(notice.text)) fail(where, `notice is ${JSON.stringify(notice.text)}`)
          else if (!notice.first) fail(where, 'the notice is not at the top')
          else ok(where, 'says a newer version is available, at the top, when the server names a newer one')
          await commonChecks(where, page, frame, theme, errors)
          await shot(page, out, `update-notice-${scenario}-${theme}`)
        } catch (error) {
          fail(where, error instanceof Error ? error.message : String(error))
        } finally {
          await page.close()
        }
      }
    }
    for (const mode of ['same', 'none', 'older']) {
      const where = `update-notice-absent ${mode}`
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', server_version: mode }, 360, errors)
      try {
        await waitRendered(frame)
        if (await frame.$('.update-notice') !== null) fail(where, `the update notice shows when the server version is ${mode}`)
        else ok(where, `no update notice when the server version is ${mode}`)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The funnel says how many homes a filter removed because the listing lacks the value.
    {
      const where = 'missing-removed'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'austin' }, 760, errors)
      try {
        await waitRendered(frame)
        const notes = await frame.$$eval('.funnel .note', els => els.map(e => e.textContent ?? ''))
        if (!notes.some(n => /\d+ lacked this value/.test(n))) fail(where, `no "lacked this value" note in ${JSON.stringify(notes)}`)
        else ok(where, 'the funnel shows homes removed for lacking the value')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A full page from the listings source: the subtitle says counts come from the first 500.
    {
      const where = 'capped'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', capped: '1' }, 360, errors)
      try {
        await waitRendered(frame)
        const sub = await frame.$eval('header p.muted', el => el.textContent ?? '')
        if (!/first 500 listings/.test(sub) || !/narrow the area or price/.test(sub)) fail(where, `subtitle is "${sub}"`)
        else ok(where, 'the capped subtitle says counts come from the first 500 and how to narrow')
        await commonChecks(where, page, frame, 'light', errors)
        await shot(page, out, 'capped')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // The theme follows the host live.
    {
      const where = 'theme-switch'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', theme: 'light' }, 420, errors)
      try {
        await waitRendered(frame)
        await page.selectOption('#theme', 'dark')
        await frame.waitForFunction(() => document.documentElement.getAttribute('data-theme') === 'dark', null, { timeout: 3000 })
        await commonChecks(where, page, frame, 'dark', errors)
        ok(where, 'host-context-changed switches the theme without a reload')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A slow host: the ui/initialize reply comes after the "slow" wait (3 s in production, 300 ms
    // here). The widget says it is waiting for the chat app, then connects and renders.
    {
      const where = 'late-init'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', init_delay: '1200', slow_ms: '300', nohost_ms: '10000' }, 420, errors)
      try {
        await frame.waitForFunction(() => /Waiting for the chat app/.test(document.getElementById('app')?.textContent ?? ''), null, { timeout: 1100 })
        const early = await page.evaluate(() => (window as unknown as { harness: { initAnsweredAt: number | null } }).harness.initAnsweredAt)
        if (early !== null) fail(where, 'the harness answered before the widget showed its waiting state')
        else ok(where, 'shows "Waiting for the chat app…" (not an error) while the host is slow')
        await shot(page, out, 'late-init-waiting')
        await waitRendered(frame)
        const initialized = await page.evaluate(() => (window as unknown as { harness: { initialized: boolean } }).harness.initialized)
        if (!initialized) fail(where, 'never sent ui/notifications/initialized')
        else ok(where, 'accepts a late ui/initialize reply and sends initialized')
        if (await frame.$('.cards') === null) fail(where, 'results did not render after the late reply')
        else ok(where, 'renders the results after a late reply')
        await frame.waitForTimeout(150)
        await commonChecks(where, page, frame, 'light', errors)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // A very slow host: the reply comes after the "no host" message, which it then replaces.
    {
      const where = 'late-init-after-no-host'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', init_delay: '1500', slow_ms: '100', nohost_ms: '400' }, 420, errors)
      try {
        await frame.waitForFunction(() => /No host connected/.test(document.getElementById('app')?.textContent ?? ''), null, { timeout: 1400 })
        ok(where, 'shows "No host connected" after the long wait')
        await frame.waitForSelector('.cards', { timeout: 5000 }).catch(() => null)
        const text = await frame.evaluate(() => document.getElementById('app')?.textContent ?? '')
        if (/No host connected/.test(text) || await frame.$('.cards') === null) fail(where, 'the late reply did not replace the "no host" message with results')
        else ok(where, 'a reply after the "no host" message replaces it with the results')
        await frame.waitForTimeout(150)
        await commonChecks(where, page, frame, 'light', errors)
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }

    // No host: a neutral wait first, then a clear message instead of a blank frame.
    {
      const where = 'no-host'
      const errors: string[] = []
      const { page, frame } = await open(browser, harness.url, { scenario: 'seattle', bridge: 'none', slow_ms: '200', nohost_ms: '1000' }, 420, errors)
      try {
        await frame.waitForFunction(() => /Waiting for the chat app/.test(document.getElementById('app')?.textContent ?? ''), null, { timeout: 900 })
        ok(where, 'says it is waiting for the chat app before giving up')
        await frame.waitForFunction(() => /No host connected/.test(document.getElementById('app')?.textContent ?? ''), null, { timeout: 6000 })
        ok(where, 'shows a message when no host answers')
      } catch (error) {
        fail(where, error instanceof Error ? error.message : String(error))
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
    await harness.close()
  }

  console.log(`\n${passed.length} checks passed, ${problems.length} failed. Screenshots: ${out}`)
  if (problems.length > 0) process.exit(1)
}

await main()
