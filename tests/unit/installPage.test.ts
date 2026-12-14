import fs from 'node:fs'
import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import {
  ICON_FILE,
  INSTALL_IMAGE_DIR,
  INSTALL_PAGE_CSP,
  installPageHtml,
  VIDEO_EMBED_URL,
  VIDEO_URL,
  installPublicUrl,
  registerInstallPage,
  repositoryUrlFromPackageJson
} from '../../src/installPage.js'
import { createApp } from '../../src/server.js'
import { startAuthServer, type AuthTestServer } from '../helpers/authServer.js'
import { hostRequest } from '../helpers/hostRequest.js'

async function listen(app: express.Express): Promise<{ base: string, close: () => Promise<void> }> {
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  }
}

function getWithHost(base: string, pathName: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${pathName}`, { headers: { Host: host } }, (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })
}

let imageDir: string

beforeAll(() => {
  imageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-images-'))
})

afterAll(() => {
  fs.rmSync(imageDir, { recursive: true, force: true })
})

describe('install page HTML', () => {
  const options = () => ({ publicUrl: 'https://homes.example.com', repositoryUrl: 'https://github.com/example/repo', monitorUrl: undefined, imageDir })

  it('shows the server\'s own /mcp URL and the setup steps', () => {
    const html = installPageHtml(options())
    expect(html).toContain('<code id="mcp-url">https://homes.example.com/mcp</code>')
    for (const text of ['Add custom MCP server', 'OAuth', 'I understand and want to continue', 'Create as a plugin', 'Continue to Homes by Rocco', 'Allow', 'Refresh tools', '6-digit code', 'chatgpt.com/plugins']) {
      expect(html, text).toContain(text)
    }
    expect(html).toContain('href="https://github.com/example/repo"')
    expect(html).not.toContain('Usage monitor')
    expect(html).not.toMatch(/<script|\son\w+=/i)
  })

  it('embeds the walkthrough video above the install steps, with a plain link to it', () => {
    const html = installPageHtml(options())
    expect(VIDEO_EMBED_URL).toBe('https://www.youtube-nocookie.com/embed/0iv4ntVUaVM')
    expect(VIDEO_URL).toBe('https://www.youtube.com/watch?v=0iv4ntVUaVM')
    const iframe = html.match(/<iframe\b[^>]*>/)?.[0] ?? ''
    expect(iframe).toContain(`src="${VIDEO_EMBED_URL}"`)
    expect(iframe).toContain('title="Homes by Rocco walkthrough video"')
    expect(iframe).toContain('loading="lazy"')
    // YouTube's player will not play without a Referer; the page itself sends none.
    expect(iframe).toContain('referrerpolicy="strict-origin-when-cross-origin"')
    expect(html).toContain(`<a href="${VIDEO_URL}">${VIDEO_URL}</a>`)
    expect(html.match(/<iframe\b/g)).toHaveLength(1)
    const video = html.indexOf('<h2>Walkthrough video</h2>')
    expect(video).toBeGreaterThan(-1)
    expect(video).toBeLessThan(html.indexOf('<h2>Install in ChatGPT</h2>'))
  })

  it('names the product Homes by Rocco, including the name to type into ChatGPT', () => {
    const html = installPageHtml(options())
    expect(html).toContain('<title>Homes by Rocco: a home search plugin for ChatGPT</title>')
    expect(html).toContain('<h1>Homes by Rocco</h1>')
    expect(html).toContain('<dt>Name</dt><dd><span class="copy"><code>Homes by Rocco</code></span></dd>')
    expect(html).toContain('Plugins → Homes by Rocco → Refresh tools')
    expect(html).toContain('The screenshots show the app\'s earlier name, Homes.')
  })

  it('says where the data comes from and that map data covers California only', () => {
    const html = installPageHtml(options())
    for (const text of ['RentCast', 'NCES', 'OpenStreetMap extract of California dated 2026-12-12', 'Could not be measured: map data covers California only']) {
      expect(html, text).toContain(text)
    }
    const prompts = html.slice(html.indexOf('<h2>Try asking</h2>'), html.indexOf('<h2>What to expect</h2>'))
    expect(prompts.match(/<li>/g)?.length).toBeGreaterThanOrEqual(6)
    expect(prompts.match(/<li>/g)?.length).toBeLessThanOrEqual(8)
  })

  it('links the usage monitor only when MONITOR_URL is set', () => {
    expect(installPageHtml({ ...options(), monitorUrl: 'https://monitor.example.com/' })).toContain('href="https://monitor.example.com/">Usage monitor')
  })

  it('escapes configured values', () => {
    const html = installPageHtml({ ...options(), repositoryUrl: 'https://example.com/"><b>x' })
    expect(html).not.toContain('"><b>x')
    expect(html).toContain('&quot;&gt;&lt;b&gt;x')
  })

  it('lists the steps in ChatGPT\'s real order: form, sign-in and consent, then the + menu in a new chat', () => {
    const html = installPageHtml(options())
    const steps = html.slice(html.indexOf('<ol>'), html.indexOf('</ol>'))
    const order = ['Add custom MCP server', 'id="mcp-url"', 'I understand and want to continue', 'Create as a plugin', 'Continue to Homes by Rocco', '6-digit code', 'Allow', 'new chat', '<strong>+</strong> next to the message box']
    const at = order.map(text => steps.indexOf(text))
    expect(at.every(i => i >= 0), JSON.stringify(at)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    const slots = [1, 2, 3, 4].map(n => steps.indexOf(`data-step="${n}"`))
    expect(slots.every(i => i >= 0)).toBe(true)
    expect([...slots].sort((a, b) => a - b)).toEqual(slots)
    expect(steps.indexOf('data-step="3"')).toBeGreaterThan(steps.indexOf('Continue to Homes by Rocco'))
    expect(steps.indexOf('data-step="4"')).toBeGreaterThan(steps.indexOf('new chat'))
    expect(steps.match(/<li>/g)).toHaveLength(4)
  })

  it('offers the icon for download in step 2 only when the file is there', () => {
    expect(installPageHtml(options())).not.toContain('use this icon')
    fs.writeFileSync(path.join(imageDir, ICON_FILE), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    try {
      const html = installPageHtml(options())
      expect(html).toContain(`<a href="/install/${ICON_FILE}" download="${ICON_FILE}">use this icon</a>`)
      expect(html.indexOf('use this icon')).toBeGreaterThan(html.indexOf('<dt>Icon</dt>'))
      expect(html.indexOf('use this icon')).toBeLessThan(html.indexOf('<dt>Name</dt>'))
    } finally {
      fs.rmSync(path.join(imageDir, ICON_FILE))
    }
  })

  it('shows a placeholder for a missing screenshot and the image once the file exists', () => {
    expect(installPageHtml(options())).toContain('<figure class="placeholder" data-step="2">')
    fs.writeFileSync(path.join(imageDir, 'step-2.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    try {
      const html = installPageHtml(options())
      expect(html).not.toContain('data-step="2"')
      expect(html).toContain('<a href="/install/step-2.png"><img src="/install/step-2.png" alt="The Add custom MCP server form filled in: ')
      expect(html).toContain('<figcaption>The Add custom MCP server form, filled in</figcaption>')
      expect(html).toContain('data-step="1"')
    } finally {
      fs.rmSync(path.join(imageDir, 'step-2.png'))
    }
  })
})

describe('repository URL', () => {
  it('reads this repo\'s package.json repository field as an https URL', () => {
    expect(repositoryUrlFromPackageJson()).toBe('https://github.com/TheRoccoB/mcp-home-search')
  })

  it('ignores a missing or non-https repository', () => {
    const file = path.join(imageDir, 'pkg.json')
    for (const repository of [undefined, 'git@github.com:x/y.git', { url: 'http://example.com/x' }]) {
      fs.writeFileSync(file, JSON.stringify({ repository }))
      expect(repositoryUrlFromPackageJson(file)).toBeUndefined()
    }
    expect(repositoryUrlFromPackageJson(path.join(imageDir, 'absent.json'))).toBeUndefined()
  })
})

describe('GET / route', () => {
  let srv: { base: string, close: () => Promise<void> }

  beforeAll(async () => {
    const app = express()
    registerInstallPage(app, { publicUrl: 'https://homes.example.com', repositoryUrl: undefined, monitorUrl: undefined, imageDir })
    srv = await listen(app)
  })

  afterAll(async () => {
    await srv.close()
  })

  it('answers 200 HTML with a strict CSP, nosniff and cache headers, and reflects nothing from the request', async () => {
    const res = await fetch(`${srv.base}/?q=%3Cscript%3Ealert(1)%3C/script%3E`, { headers: { 'X-Forwarded-Host': 'evil.example.org' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(res.headers.get('content-security-policy')).toBe(INSTALL_PAGE_CSP)
    expect(INSTALL_PAGE_CSP).toContain('default-src \'none\'')
    expect(INSTALL_PAGE_CSP).not.toContain('script-src')
    // Frames: only the video's privacy-enhanced YouTube origin, and nobody may frame this page.
    const frameSrc = INSTALL_PAGE_CSP.split('; ').filter(d => d.startsWith('frame-src') || d.startsWith('child-src'))
    expect(frameSrc).toEqual(['frame-src https://www.youtube-nocookie.com'])
    expect(INSTALL_PAGE_CSP).toContain('frame-ancestors \'none\'')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await res.text()
    expect(html).toContain('https://homes.example.com/mcp')
    expect(html).not.toContain('alert(1)')
    expect(html).not.toContain('evil.example.org')
    expect(html).not.toContain('127.0.0.1')
  })

  it('serves the plugin icon as a PNG, and no other PNG name', async () => {
    fs.writeFileSync(path.join(imageDir, ICON_FILE), 'png-bytes')
    fs.writeFileSync(path.join(imageDir, 'other-icon.png'), 'png-bytes')
    try {
      const icon = await fetch(`${srv.base}/install/${ICON_FILE}`)
      expect(icon.status).toBe(200)
      expect(icon.headers.get('content-type')).toBe('image/png')
      expect(icon.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await icon.text()).toBe('png-bytes')
      expect((await fetch(`${srv.base}/install/other-icon.png`)).status).toBe(404)
    } finally {
      fs.rmSync(path.join(imageDir, ICON_FILE))
      fs.rmSync(path.join(imageDir, 'other-icon.png'))
    }
  })

  it('serves a screenshot file by the naming convention, and nothing else from the directory', async () => {
    fs.writeFileSync(path.join(imageDir, 'step-3.webp'), 'webp-bytes')
    fs.writeFileSync(path.join(imageDir, 'notes.txt'), 'private')
    try {
      const img = await fetch(`${srv.base}/install/step-3.webp`)
      expect(img.status).toBe(200)
      expect(img.headers.get('content-type')).toBe('image/webp')
      expect(img.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await img.text()).toBe('webp-bytes')
      expect((await fetch(`${srv.base}/install/notes.txt`)).status).toBe(404)
      expect((await fetch(`${srv.base}/install/${ICON_FILE}`)).status).toBe(404)
      expect((await fetch(`${srv.base}/install/step-9.png`)).status).toBe(404)
      expect((await fetch(`${srv.base}/install/..%2Fpkg.json`)).status).toBe(404)
      expect(await (await fetch(`${srv.base}/`)).text()).toContain('<img src="/install/step-3.webp"')
    } finally {
      fs.rmSync(path.join(imageDir, 'step-3.webp'))
      fs.rmSync(path.join(imageDir, 'notes.txt'))
    }
  })
})

describe('install page in the app', () => {
  it('is not served without a public URL (no guessed address)', async () => {
    const config = loadConfig({ LOG_MCP_REQUESTS: 'false' })
    expect(installPublicUrl(config)).toBeUndefined()
    const srv = await listen(createApp(config))
    try {
      expect((await fetch(`${srv.base}/`)).status).toBe(404)
      expect((await fetch(`${srv.base}/healthz`)).status).toBe(200)
    } finally {
      await srv.close()
    }
  })

  it('uses PUBLIC_URL, else PUBLIC_BASE_URL', () => {
    expect(installPublicUrl(loadConfig({ PUBLIC_BASE_URL: 'https://img.example.com' }))).toBe('https://img.example.com')
    expect(installPublicUrl(loadConfig({ PUBLIC_BASE_URL: 'https://img.example.com', PUBLIC_URL: 'https://homes.example.com' }))).toBe('https://homes.example.com')
  })

  it('keeps the Host allowlist in front of the page', async () => {
    const srv = await listen(createApp(loadConfig({ LOG_MCP_REQUESTS: 'false', PUBLIC_BASE_URL: 'https://homes.example.com' })))
    try {
      expect(await getWithHost(srv.base, '/', 'evil.example.org')).toBe(403)
      expect(await getWithHost(srv.base, '/', 'localhost')).toBe(200)
    } finally {
      await srv.close()
    }
  })

  it('with the usage monitor on its own host: `/` is the install page on the main host and a redirect to /stats on the monitor host', async () => {
    const config = loadConfig({
      LOG_MCP_REQUESTS: 'false',
      ALLOWED_HOSTS: 'homes.example.com',
      PUBLIC_URL: 'https://homes.example.com',
      MONITOR_URL: 'https://homes-monitor.example.com',
      STATS_ENABLED: 'true',
      ACCESS_TEAM_DOMAIN: 'example-team.cloudflareaccess.com',
      ACCESS_AUD: 'example-aud-tag-0123',
      MONITOR_HOST: 'homes-monitor.example.com'
    })
    const srv = await listen(createApp(config))
    try {
      const main = await hostRequest(srv.base, '/', { host: 'homes.example.com' })
      expect(main.status).toBe(200)
      expect(main.body).toContain('https://homes.example.com/mcp')
      expect(main.body).toContain('href="https://homes-monitor.example.com/"')
      expect((await hostRequest(srv.base, '/stats', { host: 'homes.example.com' })).status).toBe(404)
      expect((await hostRequest(srv.base, '/stats.json', { host: 'homes.example.com' })).status).toBe(404)

      const monitor = await hostRequest(srv.base, '/', { host: 'homes-monitor.example.com' })
      expect(monitor.status).toBe(302)
      expect(monitor.headers.location).toBe('/stats')
      expect(monitor.body).not.toContain('/mcp')
      for (const p of ['/mcp', '/install/step-1.png', '/img/home/x']) {
        expect((await hostRequest(srv.base, p, { host: 'homes-monitor.example.com' })).status, p).toBe(404)
      }
    } finally {
      await srv.close()
    }
  })

  it('reads screenshots from public/install in the repo', () => {
    expect(INSTALL_IMAGE_DIR).toBe(path.resolve(import.meta.dirname, '../../public/install'))
    expect(fs.existsSync(INSTALL_IMAGE_DIR)).toBe(true)
  })

  it('ships all five screenshots and the icon: every step has an image with alt text, none over 200 KB', () => {
    const html = installPageHtml({ publicUrl: 'https://homes.example.com', repositoryUrl: undefined, monitorUrl: undefined, imageDir: INSTALL_IMAGE_DIR })
    expect(html).not.toContain('class="placeholder"')
    const imgs = [...html.matchAll(/<img src="\/install\/(step-\d\.\w+)" alt="([^"]*)"/g)]
    expect(imgs.map(m => m[1])).toEqual(['step-1.webp', 'step-2.webp', 'step-3.webp', 'step-4.webp', 'step-5.webp'])
    for (const [, file, alt] of imgs) {
      expect(alt!.length, file).toBeGreaterThan(40)
      expect(fs.statSync(path.join(INSTALL_IMAGE_DIR, file!)).size, file).toBeLessThan(200_000)
    }
    expect(html).toContain('use this icon')
    // ChatGPT's icon upload takes 256x256 or larger, at most 10 KB.
    const icon = fs.readFileSync(path.join(INSTALL_IMAGE_DIR, ICON_FILE))
    expect(icon.length).toBeLessThanOrEqual(10 * 1024)
    expect(icon.subarray(1, 4).toString('latin1')).toBe('PNG')
    expect([icon.readUInt32BE(16), icon.readUInt32BE(20)]).toEqual([256, 256])
  })
})

describe('install page with AUTH_REQUIRED on', () => {
  let srv: AuthTestServer

  beforeAll(async () => {
    srv = await startAuthServer()
  })

  afterAll(async () => {
    await srv.close()
  })

  it('serves / without a login, and leaves /mcp, the login page and the OAuth metadata as they were', async () => {
    const page = await fetch(`${srv.base}/`)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain(`${srv.base}/mcp`)
    const mcp = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    })
    expect(mcp.status).toBe(401)
    expect(mcp.headers.get('www-authenticate')).toContain('resource_metadata=')
    const prm = await fetch(`${srv.base}/.well-known/oauth-protected-resource`)
    expect(prm.status).toBe(200)
    expect(await prm.json()).toMatchObject({ resource: `${srv.base}/mcp` })
    const as = await fetch(`${srv.base}/.well-known/oauth-authorization-server`)
    expect(as.status).toBe(200)
    expect(await as.json()).toMatchObject({ issuer: srv.base })
    expect((await fetch(`${srv.base}/login`)).status).toBe(200)
  })
})
