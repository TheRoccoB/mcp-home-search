import type { Config } from '../config.js'
import { Storage } from '../storage/index.js'
import { createAuthRuntime, type AuthRuntime } from './auth.js'
import { LogMailer, SmtpMailer, type LogLine, type Mailer } from './mailer.js'

/**
 * The auth runtime for the configured server, or undefined when AUTH_REQUIRED is off. Uses the
 * server's SQLite file (its own connection) for users, sessions, OAuth clients and signing keys.
 */
export async function createAuthFromConfig(
  config: Config,
  options: { storage?: Storage, mailer?: Mailer, log?: LogLine } = {}
): Promise<{ runtime: AuthRuntime, close: () => void } | undefined> {
  const auth = config.auth
  if (!auth.required) return undefined
  if (!auth.publicUrl || !auth.secret) throw new Error('AUTH_REQUIRED needs PUBLIC_URL and AUTH_SECRET')
  const storage = options.storage ?? Storage.openInDataDir(config.dataDir)
  const mailer = options.mailer
    ?? (auth.mailMode === 'smtp' && auth.smtp ? new SmtpMailer(auth.smtp) : new LogMailer(options.log))
  const runtime = await createAuthRuntime({
    config: { ...auth, publicUrl: auth.publicUrl, secret: auth.secret },
    database: storage.db,
    mailer,
    ...(options.log ? { log: options.log } : {})
  })
  return {
    runtime,
    close: () => {
      if (!options.storage) storage.close()
    }
  }
}
