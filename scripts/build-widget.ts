// Builds widget/widget.html from widget/src/: inlines widget.css and widget.js into widget.html so
// the server can serve one self-contained file as the MCP widget resource (hosts load nothing else).
// When the built HTML changes, it bumps the version in widget/version.json; that version is part
// of the widget URI, so hosts that cache by URI pick up the new widget. The version is also stamped
// into the widget (VERSION_TOKEN in widget.js), so it can tell when the server serves a newer one.
//
//   pnpm widget:build          rebuild, bump the version if the output changed
//   pnpm widget:build --check  exit 1 if widget/widget.html is stale or version.json does not match
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('../', import.meta.url)
const SRC = new URL('widget/src/', ROOT)
export const WIDGET_OUT = new URL('widget/widget.html', ROOT)
export const VERSION_OUT = new URL('widget/version.json', ROOT)

const STYLE_TAG = '<link rel="stylesheet" href="./widget.css">'
const SCRIPT_TAG = '<script src="./widget.js"></script>'
/** Replaced in widget.js by the build's version number. */
export const VERSION_TOKEN = '\'__WIDGET_VERSION__\''
const BANNER = '<!-- Built by scripts/build-widget.ts from widget/src/. Do not edit; edit the sources and run pnpm widget:build. -->'

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The built, self-contained widget HTML, stamped as `version`. Pure: reads the sources, writes nothing. */
export function buildWidgetHtml(version: number): string {
  const html = readFileSync(new URL('widget.html', SRC), 'utf8')
  const css = readFileSync(new URL('widget.css', SRC), 'utf8')
  const js = readFileSync(new URL('widget.js', SRC), 'utf8')
  if (!html.includes(STYLE_TAG) || !html.includes(SCRIPT_TAG)) {
    throw new Error(`widget/src/widget.html must contain ${STYLE_TAG} and ${SCRIPT_TAG}`)
  }
  // Inlined text must not be able to close its own element early.
  if (/<\/style/i.test(css)) throw new Error('widget.css must not contain "</style"')
  if (/<\/script|<!--/i.test(js)) throw new Error('widget.js must not contain "</script" or "<!--"')
  if (js.split(VERSION_TOKEN).length !== 2) throw new Error(`widget.js must contain ${VERSION_TOKEN} exactly once`)
  if (!Number.isInteger(version) || version < 1) throw new Error(`bad widget version ${version}`)
  const stamped = js.replace(VERSION_TOKEN, `'${version}'`)
  return html
    .replace('<!DOCTYPE html>\n', `<!DOCTYPE html>\n${BANNER}\n`)
    .replace(STYLE_TAG, () => `<style>\n${css.trimEnd()}\n</style>`)
    .replace(SCRIPT_TAG, () => `<script>\n${stamped.trimEnd()}\n</script>`)
}

interface VersionFile { version: number, sha256: string }

function readVersion(): VersionFile | null {
  try {
    return JSON.parse(readFileSync(VERSION_OUT, 'utf8')) as VersionFile
  } catch {
    return null
  }
}

function readOut(): string | null {
  try {
    return readFileSync(WIDGET_OUT, 'utf8')
  } catch {
    return null
  }
}

/** Problems with the committed build, or [] when widget.html and version.json are current. */
export function checkWidgetBuild(): string[] {
  const problems: string[] = []
  const current = readOut()
  const version = readVersion()
  const built = buildWidgetHtml(version?.version ?? 1)
  if (current !== built) problems.push('widget/widget.html is not the build of widget/src/; run pnpm widget:build')
  if (!version || version.sha256 !== sha256(current ?? '')) {
    problems.push('widget/version.json does not match widget/widget.html; run pnpm widget:build (it bumps the version)')
  }
  return problems
}

export function writeWidgetBuild(): { version: number, changed: boolean } {
  const previous = readVersion()
  // Unchanged when the sources, stamped as the current version, give the committed file.
  if (previous) {
    const same = buildWidgetHtml(previous.version)
    if (previous.sha256 === sha256(same) && readOut() === same) return { version: previous.version, changed: false }
  }
  const version = (previous?.version ?? 0) + 1
  const built = buildWidgetHtml(version)
  const hash = sha256(built)
  writeFileSync(WIDGET_OUT, built)
  writeFileSync(VERSION_OUT, `${JSON.stringify({ version, sha256: hash }, null, 2)}\n`)
  return { version, changed: true }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const problems = checkWidgetBuild()
    for (const p of problems) console.error(p)
    process.exit(problems.length > 0 ? 1 : 0)
  }
  const { version, changed } = writeWidgetBuild()
  console.log(changed ? `widget built: version ${version} (ui://widget/homes-v${version}.html)` : `widget unchanged: version ${version}`)
}
