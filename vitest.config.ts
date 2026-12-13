import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts', 'evals/**/*.test.ts'],
    environment: 'node',
    // Blocks all outbound network access in every test (tests/setup/no-network.ts).
    setupFiles: ['tests/setup/no-network.ts'],
    // Tests never see real secrets or paid-feature switches from the developer's shell.
    env: {
      RENTCAST_ENABLED: 'false',
      RENTCAST_API_KEY: '',
      STREET_VIEW_ENABLED: 'false',
      STREET_VIEW_API_KEY: '',
      HOME_PHOTOS_ENABLED: 'false',
      SERPER_API_KEY: '',
      // A path that can never exist, so no developer's real places file is read.
      PLACES_FILE: '/dev/null/places.sqlite'
    }
  }
})
