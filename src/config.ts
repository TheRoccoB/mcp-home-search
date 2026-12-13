import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

// All runtime settings, read once from environment variables. Every paid or limited feature
// defaults to off or to its free allowance; turning one on or raising a cap is a deliberate
// config change, never a code default.

/** The fixtures bundled with this repo (synthetic). Same path from src/ and from dist/. */
export const BUNDLED_FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/rentcast')

export const DEFAULT_MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png'

/** Why a map tile URL template is unusable, or null when it is fine. */
export function mapTileUrlProblem(template: string): string | null {
  for (const part of ['{z}', '{x}', '{y}']) {
    if (!template.includes(part)) return `expected a tile URL template with {z}, {x} and {y}, got "${template}"`
  }
  if (/^[a-z]+:\/\/[^/]*[{}]/i.test(template)) return 'the host of a tile URL cannot contain {z}, {x} or {y}'
  let url: URL
  try {
    url = new URL(template.replace('{z}', '1').replace('{x}', '1').replace('{y}', '1'))
  } catch {
    return `expected a URL, got "${template}"`
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return 'expected an https URL (http only for localhost)'
  return null
}

const DEFAULT_ALLOWED_HOSTS = [
  'localhost',
  '127.0.0.1',
  '[::1]',
  'homes.roccobalsamo.com',
  'homes-dev.roccobalsamo.com'
]

const bool = (defaultValue: boolean) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return defaultValue
      if (value === 'true' || value === '1') return true
      if (value === 'false' || value === '0') return false
      ctx.addIssue({ code: 'custom', message: `expected true/false/1/0, got "${value}"` })
      return z.NEVER
    })

const int = (defaultValue: number, min: number, max: number) =>
  z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return defaultValue
      if (!/^\d+$/.test(value)) {
        ctx.addIssue({ code: 'custom', message: `expected a whole number, got "${value}"` })
        return z.NEVER
      }
      const n = Number(value)
      if (n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `expected ${min} to ${max}, got ${n}` })
        return z.NEVER
      }
      return n
    })

const list = (defaultValue: string[]) =>
  z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value.trim() === '') return defaultValue
      return value
        .split(',')
        .map(item => item.trim().toLowerCase())
        .filter(item => item.length > 0)
    })

const secret = z
  .string()
  .optional()
  .transform(value => (value === undefined || value.trim() === '' ? undefined : value.trim()))

const envSchema = z.object({
  PORT: int(3000, 1, 65535),
  BIND_HOST: z.string().trim().default('127.0.0.1'),
  // Host header allowlist (DNS rebinding protection). Exact hostnames; an entry starting with "."
  // allows any subdomain of it (for example ".trycloudflare.com" for a quick tunnel).
  ALLOWED_HOSTS: list(DEFAULT_ALLOWED_HOSTS),
  DATA_DIR: z.string().trim().default('./data'),
  LOG_MCP_REQUESTS: bool(true),
  // Coarse flood guard on /mcp, requests per minute (0 = no limit): per signed-in user, and per
  // address for requests without a valid token. Generous because many people share an address
  // (ChatGPT calls from OpenAI's servers).
  MCP_RATE_LIMIT_PER_USER: int(120, 0, 100_000),
  MCP_RATE_LIMIT_PER_IP: int(300, 0, 100_000),
  // This server's public origin, e.g. https://homes.example.com. Used to build absolute URLs the
  // widget loads from this server (Street View images). Unset: those features stay off.
  PUBLIC_BASE_URL: z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      let url: URL
      try {
        url = new URL(value)
      } catch {
        ctx.addIssue({ code: 'custom', message: `expected a URL, got "${value}"` })
        return z.NEVER
      }
      const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
        ctx.addIssue({ code: 'custom', message: 'expected an https URL (http only for localhost)' })
        return z.NEVER
      }
      return url.origin
    }),
  // Optional link to the usage monitor, shown on the install page at `/`. Unset: no link.
  MONITOR_URL: z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      let url: URL
      try {
        url = new URL(value)
      } catch {
        ctx.addIssue({ code: 'custom', message: `expected a URL, got "${value}"` })
        return z.NEVER
      }
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
        ctx.addIssue({ code: 'custom', message: 'expected an https URL (http only for localhost)' })
        return z.NEVER
      }
      return url.href
    }),
  // Map tiles for the widget's map, as a {z}/{x}/{y} URL template. The viewer's browser loads the
  // tiles; this server never does. Default: OpenStreetMap's public tile server (free, no key, credit
  // shown on the map). Empty turns the map off.
  MAP_TILE_URL: z
    .string()
    .trim()
    .default(DEFAULT_MAP_TILE_URL)
    .transform((value, ctx) => {
      if (value === '') return null
      const problem = mapTileUrlProblem(value)
      if (problem) {
        ctx.addIssue({ code: 'custom', message: problem })
        return z.NEVER
      }
      return value
    }),
  // Where listings come from. "fixtures" serves the files in fixtures/rentcast/ (synthetic for now)
  // with made-up map measurements: no key, no network, no spend. "live" uses RentCast (still subject
  // to RENTCAST_ENABLED and the caps) and OpenStreetMap.
  DATA_MODE: z.enum(['fixtures', 'live']).default('fixtures'),
  // Where the RentCast fixtures live: read in fixtures mode, written by `pnpm record-fixtures`.
  // Defaults to the synthetic set bundled in fixtures/rentcast/. Point it at a directory outside
  // this repo to keep real recorded listings private.
  FIXTURES_DIR: z.string().trim().optional(),

  // RentCast listings API. Paid past the free allowance, so off by default and capped.
  RENTCAST_ENABLED: bool(false),
  RENTCAST_API_KEY: secret,
  RENTCAST_MONTHLY_CAP: int(50, 0, 100_000),
  RENTCAST_DAILY_CAP: int(15, 0, 10_000),
  // Day of the month RentCast's billing period starts (the signup day; the dashboard shows it). Used
  // only by `pnpm usage` to report the current period. The caps themselves are rolling windows.
  RENTCAST_BILLING_DAY: int(11, 1, 31),

  // Google Street View images. Paid past the free allowance: off until its key and quota exist.
  STREET_VIEW_ENABLED: bool(false),
  STREET_VIEW_API_KEY: secret,
  STREET_VIEW_DAILY_CAP: int(300, 0, 10_000),

  // Home photos: one Google Images search per home through Serper.dev, showing Google's own
  // thumbnail of the first result that names the home's address. Serper's free allowance is a
  // one-off 2,500 credits, so this is off by default and capped. Needs DATA_MODE=live,
  // PUBLIC_BASE_URL and SERPER_API_KEY. See src/photos/.
  HOME_PHOTOS_ENABLED: bool(false),
  SERPER_API_KEY: secret,
  // Searches sent to Serper (every attempt counts, failed ones too): over a rolling 24 hours, over
  // all time, and the most new lookups one search may start in total (the ones it waits for about
  // 2.5 s plus the ones left to finish in the background), all within the two caps above. The range
  // reaches a full result list (search_homes returns at most 50 homes, MAX_LIMIT in
  // src/core/schema.ts); raising the default is the maintainer's call, made in config.
  HOME_PHOTOS_DAILY_CAP: int(100, 0, 10_000),
  HOME_PHOTOS_TOTAL_CAP: int(2000, 0, 100_000),
  HOME_PHOTOS_PER_SEARCH: int(12, 0, 50),

  // OpenStreetMap Overpass (free, rate-limited): enrichment for "near a park", "quiet street".
  OVERPASS_ENABLED: bool(true),
  OVERPASS_URL: z.string().trim().default('https://overpass-api.de/api/interpreter'),
  // Hard caps on requests sent to Overpass (cache hits are free), over a rolling hour and day,
  // counted in the SQLite file so a restart keeps them. The public instance asks for under about
  // 10,000 a day; the defaults stay at a tenth of that.
  OVERPASS_HOURLY_CAP: int(150, 0, 10_000),
  OVERPASS_DAILY_CAP: int(1000, 0, 10_000),
  // Requests one search may send, and the time one search may spend on map checks (ms). What is
  // not done in time comes back "unverified".
  OVERPASS_MAX_REQUESTS_PER_SEARCH: int(10, 0, 100),
  OVERPASS_SEARCH_TIMEOUT_MS: int(12_000, 1000, 60_000),

  // The /stats usage page (daily totals and known-criterion labels, no user's own words). Off by
  // default: turn it on only where Cloudflare Access protects /stats. While on, a request must carry
  // a Cloudflare Access token (Cf-Access-Jwt-Assertion) that verifies against the team's keys, issuer
  // and the application's AUD tag, unless STATS_REQUIRE_ACCESS_HEADER is false (local use only).
  STATS_ENABLED: bool(false),
  STATS_REQUIRE_ACCESS_HEADER: bool(true),
  // The Access team domain (<team>.cloudflareaccess.com, or just <team>) and the Access
  // application's Audience (AUD) tag. Required while STATS_ENABLED and STATS_REQUIRE_ACCESS_HEADER
  // are both on.
  ACCESS_TEAM_DOMAIN: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      const host = value.replace(/^https:\/\//, '').replace(/\/+$/, '')
      const team = host.endsWith('.cloudflareaccess.com') ? host.slice(0, -'.cloudflareaccess.com'.length) : host
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(team)) {
        ctx.addIssue({ code: 'custom', message: `expected <team>.cloudflareaccess.com, got "${value}"` })
        return z.NEVER
      }
      return `${team}.cloudflareaccess.com`
    }),
  ACCESS_AUD: z
    .string()
    .trim()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(value)) {
        ctx.addIssue({ code: 'custom', message: 'expected the Access application\'s Audience (AUD) tag' })
        return z.NEVER
      }
      return value
    }),
  // The usage monitor's own hostname (for example homes-monitor.example.com), protected as a whole
  // by its own Cloudflare Access application. The page answers only there, and that hostname serves
  // nothing but the page (no /mcp, no login). Added to the Host allowlist while STATS_ENABLED is on.
  // Required while STATS_ENABLED and STATS_REQUIRE_ACCESS_HEADER are both on.
  MONITOR_HOST: z
    .string()
    .trim()
    .toLowerCase()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined || value === '') return undefined
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value)) {
        ctx.addIssue({ code: 'custom', message: `expected a hostname like homes-monitor.example.com, got "${value}"` })
        return z.NEVER
      }
      return value
    }),
  // Slack-style incoming webhook (secret) for usage alerts at 80% and 100% of a cap. Empty: no
  // alert is ever sent and no timer runs.
  ALERT_WEBHOOK_URL: secret.transform((value, ctx) => {
    if (value === undefined) return undefined
    let url: URL
    try {
      url = new URL(value)
    } catch {
      // Never echo the value: it is a secret.
      ctx.addIssue({ code: 'custom', message: 'expected an https URL' })
      return z.NEVER
    }
    if (url.protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', message: 'expected an https URL' })
      return z.NEVER
    }
    return url.href
  }),
  // The commit the server runs, shown on the usage monitor. GIT_SHA is set by the Dockerfile.
  GIT_COMMIT: z.string().trim().optional(),
  GIT_SHA: z.string().trim().optional(),

  // Login. Off by default; the allowlist comes from config only, never from the code.
  AUTH_REQUIRED: bool(false),
  ALLOWED_EMAILS: list([]),
  // The public origin clients use, e.g. https://homes.example.com. With auth on it is the OAuth
  // issuer, and <PUBLIC_URL>/mcp is the resource every access token must be issued for.
  PUBLIC_URL: z.string().trim().optional(),
  // With AUTH_REQUIRED on: answer initialize, tools/list and the widget resource without a token, so
  // a host that has the server installed but not signed in can still see the tools and offer
  // sign-in. Every tool is marked as needing OAuth, and no tool runs without a valid token. Off:
  // every request to /mcp needs a token, as before. Not yet verified in a real host.
  AUTH_LIST_TOOLS_WITHOUT_TOKEN: bool(false),
  // How a tools/call without a token is answered while the setting above is on. "tool-result": an
  // error tool result carrying _meta["mcp/www_authenticate"] (OpenAI Apps SDK). "http-401": HTTP
  // 401 with WWW-Authenticate, as for every request without a token today (MCP authorization spec).
  AUTH_TOOL_CALL_CHALLENGE: z.enum(['tool-result', 'http-401']).default('tool-result'),
  // Signs sessions and OAuth state and encrypts the signing keys. At least 32 characters.
  AUTH_SECRET: secret,
  // "log" prints login codes to the server log and sends no mail.
  MAIL_MODE: z.enum(['log', 'smtp']).default('log'),
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: int(587, 1, 65535),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASSWORD: secret,
  MAIL_FROM: z.string().trim().optional(),
  // Caps on login-code mail, per UTC day: anyone can ask for a code, so without caps one script
  // could flood an inbox or burn the sender's reputation.
  MAIL_DAILY_CAP: int(50, 0, 10_000),
  MAIL_PER_ADDRESS_DAILY: int(5, 0, 1_000),
  MAIL_PER_IP_DAILY: int(10, 0, 1_000)
})

export interface SmtpConfig {
  host: string
  port: number
  user: string | undefined
  pass: string | undefined
  from: string
}

export interface AuthConfig {
  required: boolean
  allowedEmails: string[]
  /** Answer MCP discovery (initialize, tools/list, the widget) without a token. Only with `required`. */
  listToolsWithoutToken: boolean
  /** How a tools/call without a token is answered while `listToolsWithoutToken` is on. */
  toolCallChallenge: 'tool-result' | 'http-401'
  mailMode: 'log' | 'smtp'
  /** Origin without a trailing slash, e.g. https://homes.example.com. Set when `required`. */
  publicUrl: string | undefined
  secret: string | undefined
  smtp: SmtpConfig | undefined
  mailCaps: { daily: number, perAddress: number, perIp: number }
}

export interface Config {
  port: number
  bindHost: string
  allowedHosts: string[]
  dataDir: string
  logMcpRequests: boolean
  /** Requests per minute to /mcp per signed-in user and per address without a valid token; 0 is no limit. */
  mcpRateLimit: { perUser: number, perIp: number }
  /** Public origin of this server (no trailing slash), or undefined when not set. */
  publicBaseUrl: string | undefined
  /** Usage monitor link for the install page, or undefined for none. */
  monitorUrl: string | undefined
  /** Tile URL template for the widget's map; null turns the map off. */
  mapTileUrl: string | null
  dataMode: 'fixtures' | 'live'
  /** Absolute path of the RentCast fixtures directory. */
  fixturesDir: string
  rentcast: { enabled: boolean, apiKey: string | undefined, monthlyCap: number, dailyCap: number, billingDay: number }
  streetView: { enabled: boolean, apiKey: string | undefined, dailyCap: number }
  /** Home photos from a web image search (Serper.dev). */
  photos: { enabled: boolean, apiKey: string | undefined, dailyCap: number, totalCap: number, perSearch: number }
  overpass: {
    enabled: boolean
    url: string
    hourlyCap: number
    dailyCap: number
    maxRequestsPerSearch: number
    searchTimeoutMs: number
  }
  stats: {
    enabled: boolean
    requireAccessHeader: boolean
    /** Cloudflare Access team domain and application AUD tag, when both are set. */
    access: { teamDomain: string, aud: string } | undefined
    /** The monitor's own hostname; when set, the page answers only there and that host serves only the page. */
    monitorHost: string | undefined
  }
  /** Usage alerts; no webhook means none are ever sent. */
  alerts: { webhookUrl: string | undefined }
  /** The commit the server runs (hex), when known. */
  commit: string | undefined
  auth: AuthConfig
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const problems = parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`)
    throw new ConfigError(`Invalid configuration:\n  ${problems.join('\n  ')}`)
  }
  const e = parsed.data
  if (e.STATS_ENABLED && e.STATS_REQUIRE_ACCESS_HEADER && (!e.ACCESS_TEAM_DOMAIN || !e.ACCESS_AUD)) {
    const missing = [!e.ACCESS_TEAM_DOMAIN && 'ACCESS_TEAM_DOMAIN', !e.ACCESS_AUD && 'ACCESS_AUD'].filter(Boolean).join(' and ')
    throw new ConfigError(`Invalid configuration:\n  STATS_ENABLED=true needs ${missing} to verify Cloudflare Access tokens on /stats `
      + '(or STATS_REQUIRE_ACCESS_HEADER=false, for local use only)')
  }
  if (e.STATS_ENABLED && e.STATS_REQUIRE_ACCESS_HEADER && !e.MONITOR_HOST) {
    throw new ConfigError('Invalid configuration:\n  STATS_ENABLED=true needs MONITOR_HOST, the monitor\'s own hostname behind its own '
      + 'Cloudflare Access application (or STATS_REQUIRE_ACCESS_HEADER=false, for local use only)')
  }
  if (e.MONITOR_HOST && e.ALLOWED_HOSTS.includes(e.MONITOR_HOST)) {
    throw new ConfigError('Invalid configuration:\n  MONITOR_HOST must be its own hostname, not one of ALLOWED_HOSTS: '
      + 'the monitor host serves nothing but the usage page')
  }
  if (e.STATS_ENABLED && !e.STATS_REQUIRE_ACCESS_HEADER && e.AUTH_REQUIRED) {
    // Login on means a public server; /stats does not use the app's login, so without the Access
    // check it would be open to anyone.
    throw new ConfigError('Invalid configuration:\n  STATS_REQUIRE_ACCESS_HEADER=false is for local use only and is refused with '
      + 'AUTH_REQUIRED=true: /stats is protected by Cloudflare Access, not by the app\'s login')
  }
  if (e.HOME_PHOTOS_ENABLED) {
    // Fail closed: a server told to look up photos without what the lookups need does not start.
    const problems = [
      e.DATA_MODE !== 'live' && 'DATA_MODE=live (fixtures are made-up homes)',
      !e.PUBLIC_BASE_URL && 'PUBLIC_BASE_URL (the widget loads photos from this server)',
      !e.SERPER_API_KEY && 'SERPER_API_KEY'
    ].filter(Boolean)
    if (problems.length > 0) {
      throw new ConfigError(`Invalid configuration:\n  HOME_PHOTOS_ENABLED=true needs ${problems.join(' and ')}`)
    }
  }
  return {
    port: e.PORT,
    bindHost: e.BIND_HOST,
    // The monitor host is allowed only while the page is on; otherwise the Host check refuses it.
    allowedHosts: e.STATS_ENABLED && e.MONITOR_HOST ? [...e.ALLOWED_HOSTS, e.MONITOR_HOST] : e.ALLOWED_HOSTS,
    dataDir: e.DATA_DIR,
    logMcpRequests: e.LOG_MCP_REQUESTS,
    mcpRateLimit: { perUser: e.MCP_RATE_LIMIT_PER_USER, perIp: e.MCP_RATE_LIMIT_PER_IP },
    publicBaseUrl: e.PUBLIC_BASE_URL,
    monitorUrl: e.MONITOR_URL,
    mapTileUrl: e.MAP_TILE_URL,
    dataMode: e.DATA_MODE,
    fixturesDir: e.FIXTURES_DIR ? path.resolve(e.FIXTURES_DIR) : BUNDLED_FIXTURES_DIR,
    rentcast: {
      enabled: e.RENTCAST_ENABLED,
      apiKey: e.RENTCAST_API_KEY,
      monthlyCap: e.RENTCAST_MONTHLY_CAP,
      dailyCap: e.RENTCAST_DAILY_CAP,
      billingDay: e.RENTCAST_BILLING_DAY
    },
    streetView: {
      enabled: e.STREET_VIEW_ENABLED,
      apiKey: e.STREET_VIEW_API_KEY,
      dailyCap: e.STREET_VIEW_DAILY_CAP
    },
    photos: {
      enabled: e.HOME_PHOTOS_ENABLED,
      apiKey: e.SERPER_API_KEY,
      dailyCap: e.HOME_PHOTOS_DAILY_CAP,
      totalCap: e.HOME_PHOTOS_TOTAL_CAP,
      perSearch: e.HOME_PHOTOS_PER_SEARCH
    },
    overpass: {
      enabled: e.OVERPASS_ENABLED,
      url: e.OVERPASS_URL,
      hourlyCap: e.OVERPASS_HOURLY_CAP,
      dailyCap: e.OVERPASS_DAILY_CAP,
      maxRequestsPerSearch: e.OVERPASS_MAX_REQUESTS_PER_SEARCH,
      searchTimeoutMs: e.OVERPASS_SEARCH_TIMEOUT_MS
    },
    stats: {
      enabled: e.STATS_ENABLED,
      requireAccessHeader: e.STATS_REQUIRE_ACCESS_HEADER,
      access: e.ACCESS_TEAM_DOMAIN && e.ACCESS_AUD ? { teamDomain: e.ACCESS_TEAM_DOMAIN, aud: e.ACCESS_AUD } : undefined,
      monitorHost: e.MONITOR_HOST
    },
    alerts: { webhookUrl: e.ALERT_WEBHOOK_URL },
    commit: commitOf(e.GIT_COMMIT) ?? commitOf(e.GIT_SHA),
    auth: authConfig(e)
  }
}

function authConfig(e: z.infer<typeof envSchema>): AuthConfig {
  const problems: string[] = []
  let publicUrl: string | undefined
  if (e.PUBLIC_URL) {
    try {
      const url = new URL(e.PUBLIC_URL)
      if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
        problems.push('PUBLIC_URL: expected an origin only, like https://homes.example.com')
      } else if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
        problems.push('PUBLIC_URL: must use https (http only for localhost)')
      } else {
        publicUrl = url.origin
      }
    } catch {
      problems.push(`PUBLIC_URL: not a URL: "${e.PUBLIC_URL}"`)
    }
  }
  let smtp: SmtpConfig | undefined
  if (e.MAIL_MODE === 'smtp') {
    if (!e.SMTP_HOST) problems.push('SMTP_HOST: required when MAIL_MODE=smtp')
    if (!e.MAIL_FROM) problems.push('MAIL_FROM: required when MAIL_MODE=smtp')
    if (e.SMTP_HOST && e.MAIL_FROM) {
      smtp = { host: e.SMTP_HOST, port: e.SMTP_PORT, user: e.SMTP_USER || undefined, pass: e.SMTP_PASSWORD, from: e.MAIL_FROM }
    }
  }
  if (e.AUTH_REQUIRED) {
    if (!publicUrl && !e.PUBLIC_URL) problems.push('PUBLIC_URL: required when AUTH_REQUIRED=true')
    if (!e.AUTH_SECRET || e.AUTH_SECRET.length < 32) problems.push('AUTH_SECRET: required when AUTH_REQUIRED=true, at least 32 characters')
    if (e.ALLOWED_EMAILS.length === 0) problems.push('ALLOWED_EMAILS: required when AUTH_REQUIRED=true (nobody could log in)')
  }
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n  ${problems.join('\n  ')}`)
  return {
    required: e.AUTH_REQUIRED,
    allowedEmails: e.ALLOWED_EMAILS,
    listToolsWithoutToken: e.AUTH_LIST_TOOLS_WITHOUT_TOKEN,
    toolCallChallenge: e.AUTH_TOOL_CALL_CHALLENGE,
    mailMode: e.MAIL_MODE,
    publicUrl,
    secret: e.AUTH_SECRET,
    smtp,
    mailCaps: { daily: e.MAIL_DAILY_CAP, perAddress: e.MAIL_PER_ADDRESS_DAILY, perIp: e.MAIL_PER_IP_DAILY }
  }
}

/** A commit id worth showing: hex, 7 to 40 characters. Anything else ("unknown", junk) is ignored. */
function commitOf(value: string | undefined): string | undefined {
  return value && /^[0-9a-f]{7,40}$/i.test(value) ? value.toLowerCase() : undefined
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// A copy safe to log: secrets and the email allowlist are replaced by whether they are set.
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    rentcast: { ...config.rentcast, apiKey: config.rentcast.apiKey ? '(set)' : '(unset)' },
    streetView: { ...config.streetView, apiKey: config.streetView.apiKey ? '(set)' : '(unset)' },
    photos: { ...config.photos, apiKey: config.photos.apiKey ? '(set)' : '(unset)' },
    alerts: { webhookUrl: config.alerts.webhookUrl ? '(set)' : '(unset)' },
    auth: {
      ...config.auth,
      allowedEmails: `(${config.auth.allowedEmails.length} entries)`,
      secret: config.auth.secret ? '(set)' : '(unset)',
      smtp: config.auth.smtp
        ? { ...config.auth.smtp, user: config.auth.smtp.user ? '(set)' : '(unset)', pass: config.auth.smtp.pass ? '(set)' : '(unset)' }
        : undefined
    }
  }
}
