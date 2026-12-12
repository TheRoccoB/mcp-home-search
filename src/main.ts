import { createAuthFromConfig } from './auth/index.js'
import { ConfigError, describeConfig, loadConfig } from './config.js'
import { createServices } from './search/index.js'
import { createApp } from './server.js'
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
  const app = createApp(config, services, auth?.runtime)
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
