# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](../../security/advisories/new) for this repository, not in a
public issue. Include what you found, how to reproduce it, and what an attacker could do with it.
You should get a reply within a few days.

## How this server is meant to run

- The app listens on `127.0.0.1` only and is reached through a tunnel; it never binds a public
  interface.
- Requests with a `Host` header outside `ALLOWED_HOSTS` are refused (DNS rebinding protection).
- The MCP endpoint is stateless: no search state is kept between calls.
- With `AUTH_REQUIRED=true`, `/mcp` accepts only an OAuth access token issued by this server for
  `<PUBLIC_URL>/mcp` (signature, issuer, audience and expiry are checked) whose user is still on
  `ALLOWED_EMAILS`. Login is by emailed code, mailed only to listed addresses and capped per day,
  per address and per IP. Codes go only to ChatGPT's and Claude's callbacks or to loopback.
- Paid APIs are off by default and sit behind a response cache and hard daily and monthly caps.
- Secrets are passed as environment variables at run time and never committed. CI runs a secret
  scan (gitleaks) on every pull request and every push to `main`.
- CI runs on `pull_request`, never `pull_request_target`, with a read-only token and no secrets.
  The AI review workflow runs only when started by hand, with read-only tools.
