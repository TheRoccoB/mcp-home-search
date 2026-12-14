// The install page at `/`: what this server is and how to add it to ChatGPT. Static HTML built
// from config only (the public URL, the code repository, the optional usage monitor link), never
// from the request, so it is safe to serve without a login. No script; a strict CSP whose one
// opening is `frame-src` for the walkthrough video's privacy-enhanced YouTube embed.
//
// Screenshots: a step with a slot shows `public/install/step-<N>.<png|jpg|webp>` when that file
// exists, and a marked empty box when it does not. Adding a file needs no code change (the check
// runs on every request; production picks the file up with the next deploy). Step 2 also links the
// plugin icon, `public/install/homes-icon-256.png`, when that file is there.
//
// Without a public URL (PUBLIC_URL, else PUBLIC_BASE_URL) the page is not served: `/` answers 404
// rather than show an address guessed from the Host header.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Express, Request, Response } from 'express'
import type { Config } from './config.js'
import { MCP_PATH } from './auth/index.js'
import { SERVER_TITLE } from './version.js'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** Where screenshot files go. Same path from src/ and from dist/. */
export const INSTALL_IMAGE_DIR = path.join(ROOT_DIR, 'public', 'install')
/** URL prefix the screenshot files are served under. */
export const INSTALL_IMAGE_PATH = '/install'
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }
const IMAGE_NAME = /^step-([1-9][0-9]?)\.(png|jpg|webp)$/
/** The optional plugin icon offered for download in step 2 (ChatGPT takes 256x256 or larger, at most 10 KB). */
export const ICON_FILE = 'homes-icon-256.png'

// The walkthrough video (demo plus how it was built), as a link and as a privacy-enhanced embed.
// The page sends no Referer, but YouTube's player refuses to play without one (error 153), so the
// iframe alone sends this page's origin (`referrerpolicy="strict-origin-when-cross-origin"`).
export const VIDEO_URL = 'https://www.youtube.com/watch?v=0iv4ntVUaVM'
export const VIDEO_EMBED_ORIGIN = 'https://www.youtube-nocookie.com'
export const VIDEO_EMBED_URL = `${VIDEO_EMBED_ORIGIN}/embed/0iv4ntVUaVM`

export const INSTALL_PAGE_CSP = [
  'default-src \'none\'',
  'img-src \'self\'',
  `frame-src ${VIDEO_EMBED_ORIGIN}`,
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

function hasFile(dir: string, name: string): boolean {
  try {
    return fs.statSync(path.join(dir, name)).isFile()
  } catch {
    return false
  }
}

/** The screenshot file name for step `n`, or undefined when none is there. */
export function screenshotFile(imageDir: string, n: number): string | undefined {
  return Object.keys(IMAGE_TYPES).map(ext => `step-${n}.${ext}`).find(name => hasFile(imageDir, name))
}

/** Step `n`'s screenshot (linked to the full-size file) with its alt text and caption, or a marked empty box. */
function figure(imageDir: string, n: number, caption: string, alt: string): string {
  const file = screenshotFile(imageDir, n)
  const text = escapeHtml(caption)
  if (file) {
    const src = `${INSTALL_IMAGE_PATH}/${file}`
    return `<figure><a href="${src}"><img src="${src}" alt="${escapeHtml(alt)}" loading="lazy"></a><figcaption>${text}</figcaption></figure>`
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
  figure { margin: .75rem 0 1rem; min-width: 0; }
  figure img { display: block; max-width: 100%; max-height: 80vh; width: auto; height: auto; margin: 0 auto; object-fit: contain;
    border: 1px solid var(--line); border-radius: 8px; box-shadow: 0 1px 3px rgb(0 0 0 / .12); }
  figure > a { display: block; }
  figcaption { color: var(--muted); font-size: .88rem; margin-top: .3rem; text-align: center; }
  .icon { display: inline-flex; align-items: center; gap: .5rem; }
  .icon img { width: 2rem; height: 2rem; border-radius: 6px; border: 1px solid var(--line); flex: none; }
  .placeholder > div { display: flex; flex-direction: column; gap: .3rem; align-items: center; justify-content: center; text-align: center; min-height: 9rem; padding: 1rem;
    border: 2px dashed var(--line); border-radius: 6px; color: var(--muted); font-size: .9rem; }
  .video { position: relative; aspect-ratio: 16 / 9; margin: .75rem 0 .4rem; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; background: var(--panel); }
  .video iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  footer { margin-top: 2.5rem; padding-top: 1rem; border-top: 1px solid var(--line); }
  @media (max-width: 30rem) { dl { grid-template-columns: 1fr; } dd { margin-bottom: .4rem; } }
`

export const PLUGIN_DESCRIPTION = 'Search US homes for sale or rent by any criteria'

// Most are in California, where the map data measures distances; the last one is outside it and
// shows the "not verified" answer. Each fits the search_homes, get_home_details or
// estimate_payment input (src/core/schema.ts, src/tools/descriptions.ts).
const EXAMPLE_PROMPTS = [
  'Condos for sale in San Diego, CA, under $800,000, within half a mile of a transit stop and a grocery store, on a quiet street.',
  'Houses for sale in Berkeley, CA, with 3 or more bedrooms under $1.6 million, within a quarter mile of a park and half a mile of a school.',
  'Homes for sale in Albany, Alameda or Oakland, CA, 2 to 3 bedrooms, under $1.2 million. Near a library would be nice.',
  'Show me 2-bedroom apartments for rent in Pasadena, CA, up to $3,500 a month, within half a mile of a transit stop.',
  'What would the monthly payment be on the first one at 6.5% with 20% down?',
  'Tell me more about the second one: how far is it from the nearest grocery store and pharmacy?',
  'Find 3-bedroom houses for sale in Raleigh, NC, under $450,000, within half a mile of a park.'
]

export function installPageHtml(options: InstallPageOptions): string {
  const mcpUrl = escapeHtml(`${options.publicUrl}${MCP_PATH}`)
  const dir = options.imageDir
  const iconUrl = `${INSTALL_IMAGE_PATH}/${ICON_FILE}`
  const icon = hasFile(dir, ICON_FILE)
    ? `<span class="icon"><img src="${iconUrl}" alt="" width="32" height="32">`
    + `<span>Optional: <a href="${iconUrl}" download="${ICON_FILE}">use this icon</a> (PNG, 256 × 256). Download it, then choose the <strong>+</strong> next to Icon.</span></span>`
    : 'Optional.'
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
<title>${SERVER_TITLE}: a home search plugin for ChatGPT</title>
<style>${STYLE}</style>
</head>
<body>
<h1>${SERVER_TITLE}</h1>
<p class="lead">A ChatGPT plugin that finds US homes for sale or for rent by whatever criteria you describe, and tells you which ones it could and could not check.
It is a demo: only invited email addresses can sign in.</p>

<h2>Walkthrough video</h2>
<p>About 20 minutes: a demo, then how it was built.</p>
<div class="video"><iframe src="${VIDEO_EMBED_URL}" title="${SERVER_TITLE} walkthrough video" loading="lazy"
  referrerpolicy="strict-origin-when-cross-origin" allow="encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe></div>
<p class="note">Video not showing? Watch it on YouTube: <a href="${VIDEO_URL}">${VIDEO_URL}</a></p>

<h2>Install in ChatGPT</h2>
<ol>
  <li>Open <a href="https://chatgpt.com/plugins">chatgpt.com/plugins</a>, choose <strong>Add</strong>, then <strong>Add custom MCP server</strong>.
    ${figure(dir, 1, 'The Plugins page with the Add menu open', 'ChatGPT\'s Plugins page with the Add menu open, listing Create plugin, Upload plugin archive and Add custom MCP server.')}</li>
  <li>Fill in the form:
    <dl>
      <dt>Icon</dt><dd>${icon}</dd>
      <dt>Name</dt><dd><span class="copy"><code>${SERVER_TITLE}</code></span></dd>
      <dt>Description</dt><dd><span class="copy"><code>${escapeHtml(PLUGIN_DESCRIPTION)}</code></span></dd>
      <dt>Connection</dt><dd><strong>Server URL</strong>, then paste: <span class="copy"><code id="mcp-url">${mcpUrl}</code></span></dd>
      <dt>Authentication</dt><dd>OAuth</dd>
    </dl>
    Tick <strong>I understand and want to continue</strong>, then choose <strong>Create as a plugin</strong>.
    ${figure(dir, 2, 'The Add custom MCP server form, filled in', 'The Add custom MCP server form filled in: an icon file, Name Homes, a description, Connection set to Server URL with an address ending in /mcp, Authentication OAuth, and the box I understand and want to continue ticked above the Create as a plugin button.')}
    <p class="note">The screenshots show the app's earlier name, Homes. Type ${SERVER_TITLE}.</p></li>
  <li>ChatGPT shows a <strong>Continue to ${SERVER_TITLE}</strong> card: choose it to sign in. Enter your invited email address, then the 6-digit code we email to it.
    On the next page, choose <strong>Allow</strong> to let ChatGPT use ${SERVER_TITLE}.
    ${figure(dir, 3, 'Our sign-in page', 'The Log in to homes search page: a note that only invited addresses can log in and that a 6-digit code is emailed, an Email address field, and a Send code button.')}</li>
  <li>Start a <strong>new chat</strong>, choose <strong>+</strong> next to the message box and pick <strong>${SERVER_TITLE}</strong>, or mention ${SERVER_TITLE} in your message.
    ${figure(dir, 4, `${SERVER_TITLE} in the + menu of a new chat`, 'The + menu under the Ask ChatGPT box in a new chat, listing plugins, with Homes: Search US homes for sale or rent by any criteria among them.')}</li>
</ol>
<p class="note">Other MCP clients may work with the same Server URL, but they are untested.</p>

<h2>Where the data comes from</h2>
<ul>
  <li><strong>Listings:</strong> homes for sale and for rent across the US, from RentCast.</li>
  <li><strong>Towns:</strong> a bundled list of US towns (US Census), used to find the places you name.</li>
  <li><strong>Map data:</strong> an OpenStreetMap extract of California dated 2026-12-12, plus the federal list of US schools (NCES), which covers the whole country.
    It measures the straight-line distance from each home to the nearest park, playground, grocery store, transit stop, school, hospital, pharmacy and library,
    and whether the home is on a quiet street.</li>
</ul>
<p>So in California each home comes back with measured distances. The distances to the places you asked for show on its card and rank the homes (they never remove one); a home's details list the nearest place of each kind.
Outside California the listings still come back, but those criteria are listed as "Not verified", with the reason "Could not be measured: map data covers California only" (schools are still measured).
Schools are any school of any level: level and quality are not checked. There is no data for beaches, crime or school ratings, so such wishes are listed as not verified, in California too.</p>

<h2>Try asking</h2>
<ul>
${EXAMPLE_PROMPTS.map(p => `  <li><span class="copy">${escapeHtml(p)}</span></li>`).join('\n')}
</ul>
<p class="note">The payment and details questions are follow-ups: ask them after a search. The last example is outside California, so its park distance comes back as not verified.</p>

<h2>What to expect</h2>
<ul>
  <li>A map with a numbered pin for each home, and a card per home.
    ${figure(dir, 5, 'Search results with the map, numbered pins and home cards', 'Results for 3-bedroom homes for sale in Berkeley, CA: a map with numbered pins, then a row of home cards, each with a photo, price, beds, baths, address, and Details and See photos buttons.')}</li>
  <li>Photos are found by a web search for the address: some homes have none, and some may be slightly out of date.</li>
  <li>When a criterion could not be verified, the results say "not checked" instead of guessing.</li>
  <li>The demo has small daily usage limits. When one is reached, the answer says so; try again the next day.</li>
  <li>Under fair-housing rules it will not search by race, religion, national origin, sex, disability, family status or other protected traits.</li>
</ul>

<h2>Updating</h2>
<p>If the results look different from this page or seem out of date, open <strong>Plugins → ${SERVER_TITLE} → Refresh tools</strong>, then start a new chat.</p>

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
    const type = name === ICON_FILE ? IMAGE_TYPES.png : (match ? IMAGE_TYPES[match[2]!] : undefined)
    if (!type) {
      res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).status(404).type('text/plain').send('Not found')
      return
    }
    res.sendFile(name, {
      root: options.imageDir,
      dotfiles: 'deny',
      headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=300' }
    }, (err) => {
      if (err && !res.headersSent) {
        res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).status(404).type('text/plain').send('Not found')
      }
    })
  })
}
