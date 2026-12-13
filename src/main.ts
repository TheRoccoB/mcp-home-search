import { createAuthFromConfig } from './auth/index.js'
import { ConfigError, describeConfig, loadConfig } from './config.js'
import { createServices } from './search/index.js'
import { createApp, monitorSources } from './server.js'
import { collectLimits, startUsageAlerts } from './stats/index.js'
import { Storage } from './storage/index.js'
import { SERVER_NAME } from './version.js'

async function main(): Promise<void> {
  let config
  try {
    config = loadConfig()
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message)
      process.exit(1)
    }
    throw error
  }

  const services = createServices(config)
  const auth = await createAuthFromConfig(config)
  // The usage monitor and alerts read the ledgers through their own connection (live mode only).
  const monitorStorage = config.dataMode === 'live' && (config.stats.enabled || config.alerts.webhookUrl)
    ? Storage.openInDataDir(config.dataDir)
    : undefined
  const app = createApp(config, services, auth?.runtime, monitorStorage ? { monitorDb: monitorStorage.db } : {})
  // Usage alerts: nothing runs unless ALERT_WEBHOOK_URL is set (and only in live mode).
  const alertSources = monitorSources(config, services, { ...(monitorStorage ? { db: monitorStorage.db } : {}), ...(auth ? { mail: auth.runtime.budget } : {}) })
  const stopAlerts = startUsageAlerts(config.alerts.webhookUrl, monitorStorage, () => collectLimits(alertSources))
  if (stopAlerts) console.log('ALERT_WEBHOOK_URL is set: usage alerts at 80% and 100% of each cap')
  else if (config.alerts.webhookUrl) console.log('ALERT_WEBHOOK_URL is set but DATA_MODE=fixtures: no paid service is used, so no alerts run')
  const server = app.listen(config.port, config.bindHost, () => {
    console.log(`${SERVER_NAME} listening on http://${config.bindHost}:${config.port}/mcp`)
    console.log('config', JSON.stringify(describeConfig(config)))
    if (auth) console.log(`AUTH_REQUIRED=true: /mcp needs an access token for ${auth.runtime.resource}`)
    else console.log('AUTH_REQUIRED=false: /mcp is open to anyone who can reach it')
    if (services.dataMode === 'fixtures') console.log('DATA_MODE=fixtures: serving development listings from fixtures/, no network')
  })

  const shutdown = (signal: string) => {
    console.log(`${signal} received, closing`)
    server.close(() => {
      stopAlerts?.()
      monitorStorage?.close()
      services.close()
      auth?.close()
      process.exit(0)
    })
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
