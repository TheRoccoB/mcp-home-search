# Security

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](../../security/advisories/new) for this repository, not in a
public issue. Include what you found, how to reproduce it, and what an attacker could do with it.
You should get a reply within a few days.

## How this server is meant to run

- The app is reachable on the host's `127.0.0.1` only and through a tunnel; it never binds a public
  interface. In production it runs in a container (`compose.prod.yml`) as an unprivileged user,
  with a read-only filesystem, no Linux capabilities, and only its data directory writable.
- Requests with a `Host` header outside `ALLOWED_HOSTS` are refused (DNS rebinding protection).
- The MCP endpoint is stateless: no search state is kept between calls.
- With `AUTH_REQUIRED=true`, `/mcp` accepts only an OAuth access token issued by this server for
  `<PUBLIC_URL>/mcp` (signature, issuer, audience and expiry are checked) whose user is still on
  `ALLOWED_EMAILS`. Login is by emailed code, mailed only to listed addresses and capped per day,
  per address and per IP. Codes go only to ChatGPT's and Claude's callbacks or to loopback.
- Paid APIs are off by default and sit behind a response cache and hard daily and monthly caps.
- The `/stats` usage page is off by default (`STATS_ENABLED=false`) and answers only on the exact
  path `/stats`. It is meant to sit behind Cloudflare Access (protect both `/stats` and
  `/stats/*`). While it is on, the app also verifies Access's `Cf-Access-Jwt-Assertion` token itself:
  RS256 signature against the team's public keys, issuer, audience (`ACCESS_AUD`) and expiry. The
  server will not start with the page on and `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` unset.
- The usage log behind `/stats` keeps, per UTC day: search counts by outcome, listing lookups by
  source, the number of free-text wishes, and the labels of known criteria the server could not
  measure (built by the server, not typed by users). It does not keep users' own words, single
  searches, who searched, IP addresses, places searched or times of day.
- Secrets are passed as environment variables at run time and never committed. CI runs a secret
  scan (gitleaks, `scripts/secret-scan.sh`) on every pull request, over the commits it adds, and on
  every push to `main`, over all of `main`'s history.
- CI runs on `pull_request`, never `pull_request_target`, with a read-only token and no secrets.
  The AI review workflow runs only when started by hand, with read-only tools.
