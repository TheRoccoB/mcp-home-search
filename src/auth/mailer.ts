import nodemailer, { type Transporter } from 'nodemailer'
import type { SmtpConfig } from '../config.js'
import { maskEmail } from './allowlist.js'

// Sends login codes. "log" mode (the default) prints the code to the server log and sends no mail;
// "smtp" mode sends it through the configured SMTP server.

export interface Mailer {
  readonly mode: 'log' | 'smtp'
  sendLoginCode(to: string, code: string): Promise<void>
}

export type LogLine = (line: string) => void

export class LogMailer implements Mailer {
  readonly mode = 'log' as const
  constructor(private readonly log: LogLine = line => console.log(line)) {}

  sendLoginCode(to: string, code: string): Promise<void> {
    // Development only: the code is printed so login works without a mail server.
    this.log(`[auth] MAIL_MODE=log, no mail sent. Login code for ${maskEmail(to)}: ${code}`)
    return Promise.resolve()
  }
}

export class SmtpMailer implements Mailer {
  readonly mode = 'smtp' as const
  private readonly transport: Transporter

  constructor(private readonly smtp: SmtpConfig) {
    this.transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465,
      requireTLS: smtp.port !== 465,
      ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.pass ?? '' } } : {})
    })
  }

  async sendLoginCode(to: string, code: string): Promise<void> {
    await this.transport.sendMail({
      from: this.smtp.from,
      to,
      subject: `Your login code: ${code}`,
      text: [
        `Your login code for the homes search server is ${code}.`,
        '',
        'It expires in 5 minutes. If you did not ask for it, ignore this mail.'
      ].join('\n')
    })
  }
}
