// The only places an authorization code may be sent. Anyone can register an OAuth client, so this
// list is what stops a stranger's client from receiving a code for an allowlisted user.
// - ChatGPT: the stable connector callback, and the per-connector callback path.
// - Claude (web, desktop, mobile): its hosted callback.
// - Claude Code and other local MCP clients: a loopback redirect on any port (RFC 8252).

const EXACT = new Set([
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback'
])

const CHATGPT_CALLBACK_PATH = /^\/connector\/oauth\/[A-Za-z0-9_-]+$/

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function isAllowedRedirectUri(uri: string): boolean {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  if (url.username || url.password || url.hash) return false
  if (url.protocol === 'https:' && !url.search && EXACT.has(`${url.origin}${url.pathname}`)) return true
  if (url.protocol === 'https:' && url.host === 'chatgpt.com' && !url.search && CHATGPT_CALLBACK_PATH.test(url.pathname)) return true
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return true
  return false
}
