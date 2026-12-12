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
- Paid APIs are off by default and sit behind a response cache and hard daily and monthly caps.
- Secrets are passed as environment variables at run time and never committed. CI runs a secret
  scan (gitleaks) on every pull request and every push to `main`.
- CI runs on `pull_request`, never `pull_request_target`, with a read-only token and no secrets.
  The AI review workflow runs only when started by hand, with read-only tools.
