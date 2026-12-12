// Who may log in: exact addresses from ALLOWED_EMAILS, compared case-insensitively. No domains or
// wildcards, so a new address is always a deliberate config change.

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function isAllowedEmail(email: string | null | undefined, allowed: readonly string[]): boolean {
  if (typeof email !== 'string') return false
  const e = normalizeEmail(email)
  if (e === '' || !e.includes('@')) return false
  return allowed.some(a => normalizeEmail(a) === e)
}

/** "someone@example.com" becomes "so***@example.com", for logs. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = normalizeEmail(email).split('@')
  return `${local.slice(0, 2)}***@${domain}`
}
