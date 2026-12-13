// Auth: login and access control for /mcp, behind the AUTH_REQUIRED flag (off by default).
export { isAllowedEmail, maskEmail, normalizeEmail } from './allowlist.js'
export {
  AUTH_BASE_PATH,
  CLIENT_IP_HEADER,
  CONSENT_PAGE_PATH,
  createAuthRuntime,
  LOGIN_PAGE_PATH,
  MCP_PATH,
  type AuthDeps,
  type AuthRuntime,
  type HomesAuth,
  type VerifyResult
} from './auth.js'
export { clientAddress, clientIp, DISCOVERY_METHODS, mountAuthRoutes, OAUTH_TOOL_META, requireAccessToken, requireAccessTokenExceptDiscovery } from './http.js'
export { MailBudget, type MailBudgetRefusal, type MailCaps } from './mailBudget.js'
export { LogMailer, SmtpMailer, type LogLine, type Mailer } from './mailer.js'
export { isAllowedRedirectUri } from './redirects.js'
export { createAuthFromConfig } from './fromConfig.js'
