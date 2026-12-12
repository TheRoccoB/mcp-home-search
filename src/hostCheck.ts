import type { NextFunction, Request, Response } from 'express'

// DNS rebinding protection: only answer requests whose Host header names one of our hostnames.

export function hostnameOf(hostHeader: string): string {
  const value = hostHeader.trim().toLowerCase()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? value : value.slice(0, end + 1)
  }
  return value.split(':')[0] ?? ''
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
