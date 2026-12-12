import type { NextFunction, Request, Response } from 'express'

// DNS rebinding protection: only answer requests whose Host header names one of our hostnames.

// A Host header is a name or an IPv4 address, or an IPv6 literal in brackets, then an optional
// `:port`. Anything else (junk after `]`, a second colon, spaces, slashes) yields '' and is refused.
const HOST_HEADER = /^(\[[^[\]\s]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/

export function hostnameOf(hostHeader: string): string {
  const match = HOST_HEADER.exec(hostHeader.trim().toLowerCase())
  return match?.[1] ?? ''
}

export function isAllowedHost(hostHeader: string | undefined, allowedHosts: readonly string[]): boolean {
  if (!hostHeader) return false
  const hostname = hostnameOf(hostHeader)
  if (hostname === '') return false
  for (const allowed of allowedHosts) {
    if (allowed.startsWith('.')) {
      if (hostname.endsWith(allowed) && hostname.length > allowed.length) return true
    } else if (hostname === allowed) {
      return true
    }
  }
  return false
}

export function hostGuard(allowedHosts: readonly string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isAllowedHost(req.headers.host, allowedHosts)) {
      next()
      return
    }
    console.log(`[host] rejected Host: ${JSON.stringify(req.headers.host ?? null)}`)
    res.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Host not allowed' },
      id: null
    })
  }
}
