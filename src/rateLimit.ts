import { createHash } from 'node:crypto'
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { clientAddress } from './auth/index.js'

// A coarse guard against one account or one address hammering /mcp: a fixed one-minute window per
// key, kept in memory (one process). Spend is already bounded by every paid service's own caps;
// this only stops floods. Many real users share a few addresses (ChatGPT calls from OpenAI's
// servers), so a signed-in request is counted against its user, never its address.

export const RATE_WINDOW_MS = 60_000
/** Most keys remembered at once; past it, finished windows go first, then the oldest. */
export const MAX_RATE_KEYS = 10_000
/** How long a token that passed the token check still gets through while its address is refused for failed tokens. */
export const KNOWN_TOKEN_MS = 60 * 60_000

export type RateDecision = { ok: true } | { ok: false, retryAfterSeconds: number, firstInWindow: boolean }

interface Window { start: number, count: number, limitedLogged: boolean }

export class FixedWindowLimiter {
  // Insertion order is window-start order: a key is re-inserted whenever its window starts again.
  private readonly windows = new Map<string, Window>()

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
    private readonly windowMs: number = RATE_WINDOW_MS,
    private readonly maxKeys: number = MAX_RATE_KEYS
  ) {}

  get size(): number {
    return this.windows.size
  }

  /** Counts one request for `key`. */
  hit(key: string): RateDecision {
    const t = this.now()
    let w = this.windows.get(key)
    if (!w || t - w.start >= this.windowMs) {
      this.windows.delete(key)
      this.evict(t)
      w = { start: t, count: 0, limitedLogged: false }
      this.windows.set(key, w)
    }
    w.count++
    if (w.count <= this.limit) return { ok: true }
    return this.refuse(w, t)
  }

  /** Refuses, without counting, while `key` has used up its budget in the current window. */
  peek(key: string): RateDecision {
    const t = this.now()
    const w = this.windows.get(key)
    if (!w || t - w.start >= this.windowMs || w.count < this.limit) return { ok: true }
    return this.refuse(w, t)
  }

  private refuse(w: Window, t: number): RateDecision {
    const firstInWindow = !w.limitedLogged
    w.limitedLogged = true
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((w.start + this.windowMs - t) / 1000)), firstInWindow }
  }

  private evict(t: number): void {
    for (const [key, w] of this.windows) {
      if (this.windows.size < this.maxKeys) return
      if (t - w.start >= this.windowMs) this.windows.delete(key)
      else break
    }
    // Every remembered window is still running: forget the oldest one (it gets a fresh budget).
    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value
      if (oldest === undefined) return
      this.windows.delete(oldest)
    }
  }
}

export interface McpRateLimitOptions {
  /** Requests per minute per signed-in user; 0 is no limit. */
  perUser: number
  /** Requests per minute per address for requests without a valid token; 0 is no limit. */
  perIp: number
  /** True when login is on: requests carrying a token are then counted after it is verified. */
  auth: boolean
  /** Called once for every refused request (the usage monitor's daily count). */
  onLimited?: () => void
  now?: () => number
  maxKeys?: number
}

export interface McpRateLimits {
  /** Before the token check: counts requests without an Authorization header (all of them while login is off) by address. */
  beforeAuth: RequestHandler
  /** After the token check: counts requests with a verified token by user. */
  afterAuth: RequestHandler
}

const pass: RequestHandler = (_req, _res, next) => next()

function limited(res: Response, retryAfterSeconds: number): void {
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds'
  res.status(429).set({ 'Retry-After': String(retryAfterSeconds), 'Cache-Control': 'no-store' }).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: `Too many requests; try again in ${retryAfterSeconds} ${unit}.` },
    id: null
  })
}

function refuse(res: Response, kind: string, key: string, decision: Extract<RateDecision, { ok: false }>, onLimited: (() => void) | undefined): void {
  // One line per key per window. A user id is an opaque database id; an address is logged so a
  // flood can be blocked at the edge. Never a token or an email address.
  if (decision.firstInWindow) console.warn(`[rate-limit] /mcp over the per-${kind} limit: ${key}; refusing for ${decision.retryAfterSeconds}s`)
  onLimited?.()
  limited(res, decision.retryAfterSeconds)
}

function guard(
  limiter: FixedWindowLimiter | null,
  kind: 'user' | 'ip',
  keyOf: (req: Request, res: Response) => string | undefined,
  onLimited: (() => void) | undefined
): RequestHandler {
  if (!limiter) return pass
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyOf(req, res)
    if (key === undefined) {
      next()
      return
    }
    const decision = limiter.hit(key)
    if (decision.ok) next()
    else refuse(res, kind, key, decision, onLimited)
  }
}

/**
 * Tokens that recently passed the token check, as hashes (never the token itself), bounded like the
 * limiter: so a signed-in user behind an address flooded with bad tokens is not refused with it.
 */
class KnownTokens {
  private readonly seen = new Map<string, number>()

  constructor(private readonly now: () => number, private readonly maxKeys: number) {}

  static hash(authorization: string): string {
    return createHash('sha256').update(authorization).digest('base64url')
  }

  has(hash: string): boolean {
    const at = this.seen.get(hash)
    return at !== undefined && this.now() - at < KNOWN_TOKEN_MS
  }

  add(hash: string): void {
    this.seen.delete(hash)
    while (this.seen.size >= this.maxKeys) {
      const oldest = this.seen.keys().next().value
      if (oldest === undefined) break
      this.seen.delete(oldest)
    }
    this.seen.set(hash, this.now())
  }
}

/**
 * Login on, a request with an Authorization header. A failed token check is counted against the
 * address in a budget of its own, so a bogus-token flood cannot use up the budget of real discovery
 * calls. Once that budget is spent, a token not seen passing the check in the last hour is refused
 * before the check, so the flood stops costing verification work; a token that passed recently
 * still goes to the check (and is counted per user after it), so signed-in users there carry on.
 */
function badTokenGuard(limiter: FixedWindowLimiter, known: KnownTokens, onLimited: (() => void) | undefined): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `ip=${clientAddress(req)} (failed token)`
    const hash = KnownTokens.hash(req.headers.authorization ?? '')
    const decision = limiter.peek(key)
    if (!decision.ok && !known.has(hash)) {
      refuse(res, 'ip', key, decision, onLimited)
      return
    }
    // 'close' also fires when the caller hangs up before the answer.
    res.once('close', () => {
      if (res.locals.authUserId !== undefined) known.add(hash)
      else limiter.hit(key)
    })
    next()
  }
}

export function mcpRateLimits(options: McpRateLimitOptions): McpRateLimits {
  const now = options.now ?? Date.now
  const make = (limit: number) => (limit > 0 ? new FixedWindowLimiter(limit, now, RATE_WINDOW_MS, options.maxKeys) : null)
  const noToken = guard(make(options.perIp), 'ip', req => `ip=${clientAddress(req)}`, options.onLimited)
  const badTokens = make(options.perIp)
  const withToken = options.auth && badTokens
    ? badTokenGuard(badTokens, new KnownTokens(now, options.maxKeys ?? MAX_RATE_KEYS), options.onLimited)
    : pass
  return {
    // With login on, a request with an Authorization header goes to the token check: a valid token
    // is counted per user (afterAuth), a failed one against its address in a separate budget.
    beforeAuth: (req, res, next) => {
      if (options.auth && req.headers.authorization !== undefined) withToken(req, res, next)
      else noToken(req, res, next)
    },
    afterAuth: guard(make(options.perUser), 'user', (_req, res) => {
      const id: unknown = res.locals.authUserId
      return typeof id === 'string' && id !== '' ? `user=${id}` : undefined
    }, options.onLimited)
  }
}
