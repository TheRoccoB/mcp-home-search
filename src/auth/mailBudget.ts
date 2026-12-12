// Hard caps on login-code mail. Anyone can ask for a code for any address, so without caps one
// script could flood an inbox or spend the sender's reputation. Modelled on Simmer's mail budget,
// with a third cap per client IP. In memory, per UTC day: correct while there is one app process,
// and a restart resets the counts (the caps are about abuse, not billing).

export interface MailCaps {
  /** Mails per UTC day across the whole server. */
  daily: number
  /** Mails per UTC day to one address. */
  perAddress: number
  /** Mails per UTC day requested from one client IP. */
  perIp: number
}

export type MailBudgetRefusal = 'daily' | 'address' | 'ip'

const dayOf = (ms: number) => Math.floor(ms / 86_400_000)

export class MailBudget {
  private today = -1
  private total = 0
  private readonly perAddress = new Map<string, number>()
  private readonly perIp = new Map<string, number>()
  private readonly now: () => number

  constructor(private readonly caps: MailCaps, now: () => number = Date.now) {
    this.now = now
  }

  private roll(): void {
    const d = dayOf(this.now())
    if (d !== this.today) {
      this.today = d
      this.total = 0
      this.perAddress.clear()
      this.perIp.clear()
    }
  }

  /** Mails sent today (UTC) and the server-wide cap. */
  snapshot(): { sent: number, cap: number } {
    this.roll()
    return { sent: this.total, cap: this.caps.daily }
  }

  /** Spends one mail to `address` requested from `ip`, or says which cap refused it. */
  take(address: string, ip: string): { ok: true } | { ok: false, refusal: MailBudgetRefusal } {
    this.roll()
    const addressKey = address.trim().toLowerCase()
    const ipKey = ip.trim().toLowerCase() || 'unknown'
    const toAddress = this.perAddress.get(addressKey) ?? 0
    const fromIp = this.perIp.get(ipKey) ?? 0
    if (this.total >= this.caps.daily) return { ok: false, refusal: 'daily' }
    if (toAddress >= this.caps.perAddress) return { ok: false, refusal: 'address' }
    if (fromIp >= this.caps.perIp) return { ok: false, refusal: 'ip' }
    this.total++
    this.perAddress.set(addressKey, toAddress + 1)
    this.perIp.set(ipKey, fromIp + 1)
    return { ok: true }
  }
}
