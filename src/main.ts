import { ConfigError, describeConfig, loadConfig } from './config.js'
import { createServices } from './search/index.js'
import { createApp } from './server.js'
import { SERVER_NAME } from './version.js'

function main(): void {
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
  const app = createApp(config, services)
  const server = app.listen(config.port, config.bindHost, () => {
    console.log(`${SERVER_NAME} listening on http://${config.bindHost}:${config.port}/mcp`)
    console.log('config', JSON.stringify(describeConfig(config)))
    if (services.dataMode === 'fixtures') console.log('DATA_MODE=fixtures: serving development listings from fixtures/, no network')
  })

  const shutdown = (signal: string) => {
    console.log(`${signal} received, closing`)
    server.close(() => {
      services.close()
      process.exit(0)
    })
    setTimeout(() => process.exit(0), 5000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main()
