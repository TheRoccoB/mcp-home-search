import { z } from 'zod'

// All runtime settings, read once from environment variables. Every paid or limited feature
// defaults to off or to its free allowance; turning one on or raising a cap is a deliberate
// config change, never a code default.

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
  // Where listings come from. "fixtures" serves the files in fixtures/rentcast/ (synthetic for now)
  // with made-up map measurements: no key, no network, no spend. "live" uses RentCast (still subject
  // to RENTCAST_ENABLED and the caps) and OpenStreetMap.
  DATA_MODE: z.enum(['fixtures', 'live']).default('fixtures'),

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

  // OpenStreetMap Overpass (free, rate-limited): enrichment for "near a park", "quiet street".
  OVERPASS_ENABLED: bool(true),
  OVERPASS_URL: z.string().trim().default('https://overpass-api.de/api/interpreter'),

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

  // Login. Off by default; the allowlist comes from config only, never from the code.
  AUTH_REQUIRED: bool(false),
  ALLOWED_EMAILS: list([]),
  // "log" prints login codes to the server log and sends no mail.
  MAIL_MODE: z.enum(['log', 'smtp']).default('log')
})

export interface Config {
  port: number
  bindHost: string
  allowedHosts: string[]
  dataDir: string
  logMcpRequests: boolean
  dataMode: 'fixtures' | 'live'
  rentcast: { enabled: boolean, apiKey: string | undefined, monthlyCap: number, dailyCap: number, billingDay: number }
  streetView: { enabled: boolean, apiKey: string | undefined, dailyCap: number }
  overpass: { enabled: boolean, url: string }
  stats: {
    enabled: boolean
    requireAccessHeader: boolean
    /** Cloudflare Access team domain and application AUD tag, when both are set. */
    access: { teamDomain: string, aud: string } | undefined
  }
  auth: { required: boolean, allowedEmails: string[], mailMode: 'log' | 'smtp' }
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
  return {
    port: e.PORT,
    bindHost: e.BIND_HOST,
    allowedHosts: e.ALLOWED_HOSTS,
    dataDir: e.DATA_DIR,
    logMcpRequests: e.LOG_MCP_REQUESTS,
    dataMode: e.DATA_MODE,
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
    overpass: { enabled: e.OVERPASS_ENABLED, url: e.OVERPASS_URL },
    stats: {
      enabled: e.STATS_ENABLED,
      requireAccessHeader: e.STATS_REQUIRE_ACCESS_HEADER,
      access: e.ACCESS_TEAM_DOMAIN && e.ACCESS_AUD ? { teamDomain: e.ACCESS_TEAM_DOMAIN, aud: e.ACCESS_AUD } : undefined
    },
    auth: { required: e.AUTH_REQUIRED, allowedEmails: e.ALLOWED_EMAILS, mailMode: e.MAIL_MODE }
  }
}

// A copy safe to log: secrets and the email allowlist are replaced by whether they are set.
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    rentcast: { ...config.rentcast, apiKey: config.rentcast.apiKey ? '(set)' : '(unset)' },
    streetView: { ...config.streetView, apiKey: config.streetView.apiKey ? '(set)' : '(unset)' },
    auth: { ...config.auth, allowedEmails: `(${config.auth.allowedEmails.length} entries)` }
  }
}
