# Auth research: login for ChatGPT and Claude connectors

Written 2026-12-11 for the auth package. It records what the MCP spec, ChatGPT and Claude expect
from a server that requires login, whether better-auth covers it, and what this repo does.

**Verdict: better-auth fits.** `@better-auth/mcp` 1.7.30 (built on `@better-auth/oauth-provider`)
supplies every OAuth piece the MCP spec and both hosts need. It takes Web `Request`s, so it is not
tied to MCP SDK v2. `better-auth`'s `emailOTP` plugin handles login by emailed code. Nothing here
is a hand-rolled OAuth server: this repo adds only the allowlist, mail caps, two small HTML pages,
and the Express wiring.

## 1. What the MCP spec asks for

The SDK in this repo (`@modelcontextprotocol/sdk` 1.32.2) speaks protocol `2025-11-25`
(`LATEST_PROTOCOL_VERSION`). The authorization part of that revision asks for these:

| Piece | Requirement | Here |
|---|---|---|
| 401 challenge | An unauthenticated request gets `401` with `WWW-Authenticate: Bearer resource_metadata="..."` | `requireMcpAuth` from `@better-auth/mcp` builds it; `/mcp` returns it |
| Protected resource metadata (RFC 9728) | `resource` plus `authorization_servers`, at `/.well-known/oauth-protected-resource` (optionally with the MCP path appended) | Served at both `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` |
| Authorization server metadata (RFC 8414 or OIDC discovery) | Includes `code_challenge_methods_supported` with `S256` | The issuer is the origin, so `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration` need no path suffix |
| Client registration | In priority order: pre-registered client, Client ID Metadata Document (CIMD), Dynamic Client Registration (RFC 7591) | DCR is on (unauthenticated). CIMD is not enabled yet; see section 5 |
| PKCE | Required, `S256` | better-auth requires PKCE by default, S256 only |
| Resource indicators (RFC 8707) | The client sends `resource` on authorize and token requests; the server issues tokens for that audience and the resource server checks it | `mcp({ resource })` binds `aud` to `<PUBLIC_URL>/mcp`; `/mcp` rejects any other audience |
| Token audience validation | The MCP server MUST reject tokens not issued for it (no token passthrough) | `requireMcpAuth` checks signature (JWKS), `iss`, `aud`, `exp`, `azp` |
| Refresh token rotation | Public clients need rotating or sender-bound refresh tokens | Rotation on, with no reuse window (`refreshTokenReuseInterval: 0`) |

`@better-auth/mcp` targets the newer MCP `2026-07-28` revision (it pins CIMD draft-00 for that
profile). The authorization flow is compatible with `2025-11-25` clients: the test in
`tests/integration/auth-flow.test.ts` runs the SDK 1.32.2 client's own `auth()` against it.

## 2. better-auth plugins

### `emailOTP` (in `better-auth/plugins`)

- `sendVerificationOTP({ email, otp, type }, ctx)` is ours to implement. better-auth stores a new
  code *before* calling it, whether or not we then send a mail, so refusing inside that callback
  would leave an unmailed code that a caller could guess at (3 tries per code, a new code on every
  request). The allowlist and mail caps therefore run in a `hooks.before` on
  `/email-otp/send-verification-otp`, which answers `{ success: true }` without creating a code.
  Refusals and real sends answer the same way, and the mail is sent without awaiting it, so
  neither the answer nor its timing tells a caller which addresses are on the list.
- Only `type: 'sign-in'` codes are created. The plugin's other endpoints (email verification,
  password reset, email change, code check) are switched off with `disabledPaths`.
- `type: 'sign-in'` creates the user on first login unless `disableSignUp`. We leave sign-up on but
  block user creation for any address off the list with a `databaseHooks.user.create.before` hook.
- Options used: 6 digits, 5-minute expiry, 3 attempts per code, codes stored hashed, plugin rate
  limit 5 per minute per IP.

### `mcp` (package `@better-auth/mcp`)

- `mcp({ resource, loginPage, consentPage, ... })` replaces `oauthProvider()`; do not register both.
  It accepts every `oauthProvider` option.
- Needs the `jwt` plugin for signing keys and JWKS. Disable the JWT plugin's own `/token` route and
  its `set-auth-jwt` header, because those session JWTs share the access-token signing key.
- Registration is off unless `allowDynamicClientRegistration` (and, for anonymous clients like
  ChatGPT and Claude, `allowUnauthenticatedClientRegistration`) is set.
- `requireMcpAuth(auth, handler, { resource, issuer })` wraps a `(Request) => Response` handler. We
  use it only as a verifier in front of the existing Express `/mcp` route: the handler records the
  verified claims and the Express route goes on as before.
- The authorize endpoint sends the browser to `loginPage` or `consentPage` with a signed copy of
  the request in the query string. Our pages post that string back as `oauth_query`, and better-auth
  resumes the authorization after sign-in or consent. It answers with `{ redirect, url }` JSON to a
  page's `fetch()`, and with a 302 to a navigation.
- `validateRedirectUri` lets us accept codes only for known connector callbacks (section 4).

### Storage

better-auth uses `node:sqlite`'s `DatabaseSync` directly through its Kysely adapter, so it shares
the server's SQLite file. Its tables (`user`, `session`, `verification`, `jwks`, `oauthClient`,
`oauthRefreshToken`, `oauthConsent` and so on) are created on start by `getMigrations()`.
Telemetry is turned off.

## 3. ChatGPT

From OpenAI's Apps SDK auth guide:

- Reads protected resource metadata from the 401 challenge or `/.well-known/oauth-protected-resource`.
- Fetches `/.well-known/oauth-authorization-server` or `/.well-known/openid-configuration` at the
  issuer's origin root. That is why the issuer here is the bare origin, not `/api/auth`.
- Needs `code_challenge_methods_supported` with `S256`.
- Client registration: CIMD preferred (client ID `https://chatgpt.com/oauth/.../client.json`), DCR
  supported (one registration per connection).
- Sends `resource` on the authorize and token requests. Expects the token to carry it as `aud`.
- Redirect URI: `https://chatgpt.com/connector_platform_oauth_redirect` when the server advertises
  `authorization_response_iss_parameter_supported: true` and returns `iss` on every authorization
  response (better-auth does both). Otherwise a per-connector
  `https://chatgpt.com/connector/oauth/{callback_id}`. Both are accepted here.
- Requests the advertised OIDC scopes (`openid`, `email`, `profile`) by default, so we keep them.
- Optional per-tool `securitySchemes` and `_meta["mcp/www_authenticate"]` for partial auth. Used only
  with `AUTH_LIST_TOOLS_WITHOUT_TOKEN=true` (off by default): `initialize`, `tools/list` and the
  widget resource answer without a token, every tool is marked as needing OAuth, and a `tools/call`
  without a token gets the sign-in challenge (`AUTH_TOOL_CALL_CHALLENGE`). Off, every `/mcp` call
  needs a token.

## 4. Claude (claude.ai, Desktop, mobile, Claude Code)

From Claude's connector authentication docs:

- A `401` with `WWW-Authenticate: Bearer resource_metadata="..."` starts sign-in; a header on a 200
  is ignored. Without the pointer it probes `/.well-known/oauth-protected-resource/<mcp path>`, then
  the root.
- The metadata `resource` must equal the server URL the user typed, path included. Here that is
  `<PUBLIC_URL>/mcp`.
- Uses only the first entry of `authorization_servers`.
- Uses CIMD only when metadata has `client_id_metadata_document_supported: true` and `none` in
  `token_endpoint_auth_methods_supported`; otherwise DCR. With CIMD off, Claude uses DCR.
- Always sends PKCE S256. Asks for the scopes in the 401's `scope` parameter, else the resource
  metadata's `scopes_supported`, plus `offline_access` when the authorization server lists it.
- Callback: `https://claude.ai/api/mcp/auth_callback` for the hosted apps; Claude Code uses a
  loopback `http://localhost:<port>/callback` or `http://127.0.0.1:<port>/callback` on any port.
- Token endpoint must accept form-encoded bodies, return `invalid_grant` for a dead refresh token,
  rotate refresh tokens for public clients, and answer within 10 seconds (30 for refresh).
- The consent screen should show the redirect host, with a warning for loopback-only clients. Ours
  does both.

## 5. Decisions and what is left

- **DCR on, CIMD off for now.** Both hosts fall back to DCR, and DCR needs no outbound fetch.
  CIMD (`@better-auth/cimd`) makes the server fetch a client's metadata URL, which needs the
  package's guarded fetch and a test with recorded documents. It is worth adding later because DCR
  creates a client row per connection.
- **Redirect allowlist.** Anyone may register a client, so `validateRedirectUri` accepts only
  ChatGPT's two callback forms, Claude's hosted callback, and loopback on any port
  (`src/auth/redirects.ts`). A client registered with any other redirect never gets a code.
- **Allowlist checked twice.** No code is mailed to an address off `ALLOWED_EMAILS`, no user is
  created for one, and `/mcp` re-checks the token's user against the current list, so removing an
  address cuts off its existing tokens.
- **Consent page kept.** Every new client is approved once by the logged-in user, who sees the
  client's name and where they will be sent.
- **Mail caps** per UTC day: whole server (default 50), per address (5), per client IP (10),
  in memory. The client IP is `CF-Connecting-IP` (trusted because the app
  listens on loopback behind the tunnel), else the socket address; IPv6 callers count per /64.
- **Scopes.** better-auth's defaults (`openid profile email offline_access`). No custom scope: every
  tool is read-only and the token only proves who the user is.
- **/mcp rate limit.** A coarse flood guard in memory, per minute: `MCP_RATE_LIMIT_PER_USER` (120)
  per signed-in user and `MCP_RATE_LIMIT_PER_IP` (300) per address for requests without a valid
  token (`src/rateLimit.ts`).
- **Checked by hand only.** Signing in from ChatGPT and from Claude with `AUTH_REQUIRED=true`
  behind a tunnel; neither host can be tested automatically.

## Sources (public docs, read 2026-12-11)

- MCP authorization, revision 2025-11-25: https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- better-auth MCP plugin: https://www.better-auth.com/docs/plugins/mcp and the `@better-auth/mcp` 1.7.30 package README and type definitions
- better-auth OAuth provider plugin: https://www.better-auth.com/docs/plugins/oauth-provider
- better-auth email OTP plugin: https://www.better-auth.com/docs/plugins/email-otp and its type definitions
- OpenAI Apps SDK, authentication: https://developers.openai.com/apps-sdk/build/auth
- Claude connectors, authentication: https://claude.com/docs/connectors/building/authentication
