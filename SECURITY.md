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
- Paid APIs are off by default and sit behind a response cache and hard daily and monthly caps.
- The `/stats` usage page is off by default (`STATS_ENABLED=false`). It is meant to sit behind
  Cloudflare Access; while on, it refuses requests without Access's `Cf-Access-Jwt-Assertion`
  header. That check is a tripwire for a missing Access rule, not authentication: the token is not
  verified by the app. The page holds daily totals only, no personal data.
- Secrets are passed as environment variables at run time and never committed. CI runs a secret
  scan (gitleaks) on every pull request and every push to `main`.
- CI runs on `pull_request`, never `pull_request_target`, with a read-only token and no secrets.
  The AI review workflow runs only when started by hand, with read-only tools.
