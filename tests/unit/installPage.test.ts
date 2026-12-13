import fs from 'node:fs'
import http, { type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import express from 'express'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import {
  INSTALL_IMAGE_DIR,
  INSTALL_PAGE_CSP,
  installPageHtml,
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
    for (const text of ['Add custom MCP server', 'OAuth', 'I understand the risk', 'Create as a plugin', 'Refresh tools', '6-digit code', 'chatgpt.com/plugins']) {
      expect(html, text).toContain(text)
    }
    expect(html).toContain('href="https://github.com/example/repo"')
    expect(html).not.toContain('Usage monitor')
    expect(html).not.toMatch(/<script|\son\w+=/i)
  })

  it('links the usage monitor only when MONITOR_URL is set', () => {
    expect(installPageHtml({ ...options(), monitorUrl: 'https://monitor.example.com/' })).toContain('href="https://monitor.example.com/">Usage monitor')
  })

  it('escapes configured values', () => {
    const html = installPageHtml({ ...options(), repositoryUrl: 'https://example.com/"><b>x' })
    expect(html).not.toContain('"><b>x')
    expect(html).toContain('&quot;&gt;&lt;b&gt;x')
  })

  it('shows a placeholder for a missing screenshot and the image once the file exists', () => {
    expect(installPageHtml(options())).toContain('<figure class="placeholder" data-step="2">')
    fs.writeFileSync(path.join(imageDir, 'step-2.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    try {
      const html = installPageHtml(options())
      expect(html).not.toContain('data-step="2"')
      expect(html).toContain('<img src="/install/step-2.png"')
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
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await res.text()
    expect(html).toContain('https://homes.example.com/mcp')
    expect(html).not.toContain('alert(1)')
    expect(html).not.toContain('evil.example.org')
    expect(html).not.toContain('127.0.0.1')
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
