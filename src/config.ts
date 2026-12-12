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

  // Google Street View images. Paid past the free allowance: off until its key and quota exist.
  STREET_VIEW_ENABLED: bool(false),
  STREET_VIEW_API_KEY: secret,
  STREET_VIEW_DAILY_CAP: int(300, 0, 10_000),

  // OpenStreetMap Overpass (free, rate-limited): enrichment for "near a park", "quiet street".
  OVERPASS_ENABLED: bool(true),
  OVERPASS_URL: z.string().trim().default('https://overpass-api.de/api/interpreter'),

  // Login. Off by default; the allowlist comes from config only, never from the code.
  AUTH_REQUIRED: bool(false),
  ALLOWED_EMAILS: list([]),
  // The public origin clients use, e.g. https://homes.example.com. With auth on it is the OAuth
  // issuer, and <PUBLIC_URL>/mcp is the resource every access token must be issued for.
  PUBLIC_URL: z.string().trim().optional(),
  // Signs sessions and OAuth state and encrypts the signing keys. At least 32 characters.
  AUTH_SECRET: secret,
  // "log" prints login codes to the server log and sends no mail.
  MAIL_MODE: z.enum(['log', 'smtp']).default('log'),
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: int(587, 1, 65535),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASS: secret,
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
  dataMode: 'fixtures' | 'live'
  rentcast: { enabled: boolean, apiKey: string | undefined, monthlyCap: number, dailyCap: number }
  streetView: { enabled: boolean, apiKey: string | undefined, dailyCap: number }
  overpass: { enabled: boolean, url: string }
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
      dailyCap: e.RENTCAST_DAILY_CAP
    },
    streetView: {
      enabled: e.STREET_VIEW_ENABLED,
      apiKey: e.STREET_VIEW_API_KEY,
      dailyCap: e.STREET_VIEW_DAILY_CAP
    },
    overpass: { enabled: e.OVERPASS_ENABLED, url: e.OVERPASS_URL },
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
      smtp = { host: e.SMTP_HOST, port: e.SMTP_PORT, user: e.SMTP_USER || undefined, pass: e.SMTP_PASS, from: e.MAIL_FROM }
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
    mailMode: e.MAIL_MODE,
    publicUrl,
    secret: e.AUTH_SECRET,
    smtp,
    mailCaps: { daily: e.MAIL_DAILY_CAP, perAddress: e.MAIL_PER_ADDRESS_DAILY, perIp: e.MAIL_PER_IP_DAILY }
  }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// A copy safe to log: secrets and the email allowlist are replaced by whether they are set.
export function describeConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    rentcast: { ...config.rentcast, apiKey: config.rentcast.apiKey ? '(set)' : '(unset)' },
    streetView: { ...config.streetView, apiKey: config.streetView.apiKey ? '(set)' : '(unset)' },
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
