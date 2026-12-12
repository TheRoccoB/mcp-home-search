// @ts-check
// ESLint with typescript-eslint and @stylistic, close to simmer3's Nuxt ESLint defaults
// (2-space indent, single quotes, no semicolons). No separate formatter: `pnpm lint --fix` formats.
import js from '@eslint/js'
import stylistic from '@stylistic/eslint-plugin'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  stylistic.configs.customize({
    indent: 2,
    quotes: 'single',
    semi: false,
    commaDangle: 'never',
    braceStyle: '1tbs'
  }),
  {
    languageOptions: {
      globals: { ...globals.node }
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'off'
    }
  },
  {
    // The widget runs in the host's sandboxed iframe, in a browser.
    files: ['widget/**/*.js'],
    languageOptions: { globals: { ...globals.browser } }
  }
)
