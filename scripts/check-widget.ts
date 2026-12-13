// Headless browser walk-through of the widget in the dev harness (scripts/widget-harness.ts), in
// light and dark at a narrow and a wide width. For every scenario it checks: the result renders,
// no console errors or CSP violations, no sideways scrolling, the host theme is applied, text has
// enough contrast, and the frame reports its height. It also clicks through the details view, the
// "see photos" link, back to results, the image slot (on, broken, off, and a tall portrait photo that must keep the 16:9 frame), a town choice, a live theme
// switch, the "newer version available" notice (shown only when results name a newer widget
// version than the widget's own), a host that answers ui/initialize late (before and after the "no host" message) and the
// no-host fallback. The handshake cases shorten the widget's waits through the harness. Screenshots go to --out (default: a temp directory).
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
            await shot(page, out, `${scenario}-${theme}-${width}`)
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
            await shot(page, out, `details-${theme}-${width}`)
            await frame.click('.details .link-btn')
            await page.waitForFunction(() => (window as unknown as { harness: { links: string[] } }).harness.links.length > 0, null, { timeout: 5000 })
            const links = await page.evaluate(() => (window as unknown as { harness: { links: string[] } }).harness.links)
            if (!links[0]?.startsWith('https://example.com/photos/')) fail(where, `see photos opened ${links[0]}`)
            else ok(where, '"See photos" goes through the host\'s open-link')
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
        await frame.click('.credit a')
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
          if (!notice.text || !/newer version of this view/.test(notice.text) || !/Refresh tools/.test(notice.text)) fail(where, `notice is ${JSON.stringify(notice.text)}`)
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
