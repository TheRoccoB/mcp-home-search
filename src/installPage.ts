// The install page at `/`: what this server is and how to add it to ChatGPT. Static HTML built
// from config only (the public URL, the code repository, the optional usage monitor link), never
// from the request, so it is safe to serve without a login. No script; a strict CSP.
//
// Screenshots: a step with a slot shows `public/install/step-<N>.<png|jpg|webp>` when that file
// exists, and a marked empty box when it does not. Adding a file needs no code change (the check
// runs on every request; production picks the file up with the next deploy).
//
// Without a public URL (PUBLIC_URL, else PUBLIC_BASE_URL) the page is not served: `/` answers 404
// rather than show an address guessed from the Host header.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Express, Request, Response } from 'express'
import type { Config } from './config.js'
import { MCP_PATH } from './auth/index.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Where screenshot files go. Same path from src/ and from dist/. */
export const INSTALL_IMAGE_DIR = path.join(ROOT_DIR, 'public', 'install')
/** URL prefix the screenshot files are served under. */
export const INSTALL_IMAGE_PATH = '/install'
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }
const IMAGE_NAME = /^step-([1-9][0-9]?)\.(png|jpg|webp)$/

export const INSTALL_PAGE_CSP = [
  'default-src \'none\'',
  'img-src \'self\'',
  'style-src \'unsafe-inline\'',
  'form-action \'none\'',
  'frame-ancestors \'none\'',
  'base-uri \'none\''
].join('; ')

const PAGE_HEADERS = {
  'Content-Security-Policy': INSTALL_PAGE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'public, max-age=300'
}

export interface InstallPageOptions {
  /** This server's public origin, no trailing slash. */
  publicUrl: string
  /** https URL of the public code repository, or undefined for no link. */
  repositoryUrl: string | undefined
  /** https URL of the usage monitor, or undefined for no link. */
  monitorUrl: string | undefined
  /** Directory holding step-<N>.<ext> screenshots. */
  imageDir: string
}

/** The repository URL from package.json's `repository` field, as an https URL, or undefined. */
export function repositoryUrlFromPackageJson(file: string = path.join(ROOT_DIR, 'package.json')): string | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8')) as { repository?: unknown }
    const raw = typeof pkg.repository === 'string'
      ? pkg.repository
      : (pkg.repository && typeof pkg.repository === 'object' ? (pkg.repository as { url?: unknown }).url : undefined)
    if (typeof raw !== 'string') return undefined
    const url = new URL(raw.replace(/^git\+/, '').replace(/\.git$/, ''))
    return url.protocol === 'https:' ? url.href.replace(/\/$/, '') : undefined
  } catch {
    return undefined
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]!)
}

/** The screenshot file name for step `n`, or undefined when none is there. */
export function screenshotFile(imageDir: string, n: number): string | undefined {
  for (const ext of Object.keys(IMAGE_TYPES)) {
    const name = `step-${n}.${ext}`
    try {
      if (fs.statSync(path.join(imageDir, name)).isFile()) return name
    } catch {
      // absent: try the next type
    }
  }
  return undefined
}

function figure(imageDir: string, n: number, caption: string): string {
  const file = screenshotFile(imageDir, n)
  const text = escapeHtml(caption)
  if (file) {
    return `<figure><img src="${INSTALL_IMAGE_PATH}/${file}" alt="${text}" loading="lazy"><figcaption>${text}</figcaption></figure>`
  }
  return `<figure class="placeholder" data-step="${n}"><div>Screenshot to come<br><code>public/install/step-${n}.png</code></div>`
    + `<figcaption>Screenshot: ${text}</figcaption></figure>`
}

const STYLE = `
  :root { color-scheme: light dark; --fg: #1d2330; --muted: #535d72; --accent: #2d5bd3; --bg: #fff; --panel: #f3f5f9; --line: #c9cfdb; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #e6e9ef; --muted: #a3abbd; --accent: #8fb0ff; --bg: #14171d; --panel: #1f242d; --line: #3a4252; }
  }
  * { box-sizing: border-box; }
  body { font: 16px/1.55 system-ui, sans-serif; max-width: 42rem; margin: 2.5rem auto; padding: 0 1rem; color: var(--fg); background: var(--bg); }
  h1 { font-size: 1.6rem; margin: 0 0 .5rem; }
  h2 { font-size: 1.2rem; margin: 2.25rem 0 .5rem; }
  a { color: var(--accent); }
  .lead { font-size: 1.05rem; }
  .note { color: var(--muted); font-size: .92rem; }
  ol, ul { padding-left: 1.4rem; }
  li { margin: .45rem 0; }
  code { font: .92em ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--panel); padding: .1em .3em; border-radius: 4px; overflow-wrap: anywhere; }
  .copy { display: block; margin: .4rem 0; padding: .6rem .75rem; border: 1px solid var(--line); border-radius: 6px; background: var(--panel); user-select: all; -webkit-user-select: all; overflow-wrap: anywhere; }
  .copy code { background: none; padding: 0; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: .3rem .75rem; margin: .5rem 0; }
  dt { font-weight: 600; }
  dd { margin: 0; }
  figure { margin: .75rem 0 1rem; }
  figure img { display: block; max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: 6px; }
  figcaption { color: var(--muted); font-size: .88rem; margin-top: .3rem; }
  .placeholder > div { display: flex; flex-direction: column; gap: .3rem; align-items: center; justify-content: center; text-align: center; min-height: 9rem; padding: 1rem;
    border: 2px dashed var(--line); border-radius: 6px; color: var(--muted); font-size: .9rem; }
  footer { margin-top: 2.5rem; padding-top: 1rem; border-top: 1px solid var(--line); }
  @media (max-width: 30rem) { dl { grid-template-columns: 1fr; } dd { margin-bottom: .4rem; } }
`

export const PLUGIN_DESCRIPTION = 'Finds US homes for sale or rent by your criteria, with a map and notes on what it could not check.'

const EXAMPLE_PROMPTS = [
  'Find 3-bedroom houses for sale in Raleigh, NC, under $450,000, built after 2000, with at least 2 bathrooms and a lot of a quarter acre or more.',
  'Show me 2-bedroom apartments for rent in Denver, CO, up to $2,400 a month.',
  'Homes for sale in Austin, TX with 3 or more bedrooms under $600,000, within half a mile of a park and close to a grocery store. A quiet street would be nice.'
]

export function installPageHtml(options: InstallPageOptions): string {
  const mcpUrl = escapeHtml(`${options.publicUrl}${MCP_PATH}`)
  const dir = options.imageDir
  const links = [
    options.repositoryUrl ? `<li><a href="${escapeHtml(options.repositoryUrl)}">Source code</a> (public)</li>` : '',
    options.monitorUrl ? `<li><a href="${escapeHtml(options.monitorUrl)}">Usage monitor</a></li>` : ''
  ].filter(Boolean).join('\n')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Homes: a home search plugin for ChatGPT</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Homes</h1>
<p class="lead">A ChatGPT plugin that finds US homes for sale or for rent by whatever criteria you describe, and tells you which ones it could and could not check.
It is a demo: only invited email addresses can sign in.</p>

<h2>Install in ChatGPT</h2>
<ol>
  <li>Open <a href="https://chatgpt.com/plugins">chatgpt.com/plugins</a> and choose <strong>Add</strong>.
    ${figure(dir, 1, 'the Plugins page with the Add button')}</li>
  <li>Choose <strong>Add custom MCP server</strong> and fill in the form:
    <dl>
      <dt>Name</dt><dd><span class="copy"><code>Homes</code></span></dd>
      <dt>Description</dt><dd><span class="copy"><code>${escapeHtml(PLUGIN_DESCRIPTION)}</code></span></dd>
      <dt>Server URL</dt><dd><span class="copy"><code id="mcp-url">${mcpUrl}</code></span></dd>
      <dt>Authentication</dt><dd>OAuth</dd>
    </dl>
    ${figure(dir, 2, 'the Add custom MCP server form, filled in')}</li>
  <li>Tick <strong>I understand the risk</strong>, then choose <strong>Create as a plugin</strong>.</li>
  <li>Start a <strong>new chat</strong>. Mention Homes in your message, or pick it from the tools menu.
    ${figure(dir, 3, 'picking Homes from the tools menu in a new chat')}</li>
  <li>The first time, ChatGPT asks you to sign in: enter your invited email address, then the 6-digit code we email to it.
    ${figure(dir, 4, 'the sign-in page asking for your email address')}</li>
</ol>
<p class="note">Other MCP clients may work with the same Server URL, but they are untested.</p>

<h2>Try asking</h2>
<ul>
${EXAMPLE_PROMPTS.map(p => `  <li><span class="copy">${escapeHtml(p)}</span></li>`).join('\n')}
</ul>

<h2>What to expect</h2>
<ul>
  <li>A map with a numbered pin for each home, and a card per home.
    ${figure(dir, 5, 'search results with the map and numbered pins')}</li>
  <li>Photos are found by a web search for the address: some homes have none, and some may be slightly out of date.</li>
  <li>When a criterion could not be verified, the results say "not checked" instead of guessing.</li>
  <li>The demo has small daily usage limits. When one is reached, the answer says so; try again the next day.</li>
  <li>Under fair-housing rules it will not search by race, religion, national origin, sex, disability, family status or other protected traits.</li>
</ul>

<h2>Updating</h2>
<p>If the results look different from this page or seem out of date, open <strong>Plugins → Homes → Refresh tools</strong>, then start a new chat.</p>

<footer>
<ul>
${links}
</ul>
</footer>
</body>
</html>
`
}

/** The public origin the install page shows, or undefined when none is configured. */
export function installPublicUrl(config: Pick<Config, 'auth' | 'publicBaseUrl'>): string | undefined {
  return config.auth.publicUrl ?? config.publicBaseUrl
}

export function registerInstallPage(app: Express, options: Omit<InstallPageOptions, 'publicUrl'> & { publicUrl: string | undefined }): void {
  const { publicUrl } = options
  if (!publicUrl) return
  app.get('/', (_req: Request, res: Response) => {
    res.set(PAGE_HEADERS).type('html').send(installPageHtml({ ...options, publicUrl }))
  })
  app.get(`${INSTALL_IMAGE_PATH}/:file`, (req: Request, res: Response) => {
    const name = String(req.params.file ?? '')
    const match = IMAGE_NAME.exec(name)
    if (!match) {
      res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).status(404).type('text/plain').send('Not found')
      return
    }
    res.sendFile(name, {
      root: options.imageDir,
      dotfiles: 'deny',
      headers: { 'Content-Type': IMAGE_TYPES[match[2]!]!, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=300' }
    }, (err) => {
      if (err && !res.headersSent) {
        res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).status(404).type('text/plain').send('Not found')
      }
    })
  })
}
