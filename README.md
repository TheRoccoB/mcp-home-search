# mcp-home-search

An MCP server that lets ChatGPT and Claude search US homes for sale or rent by whatever criteria you
give it, and tells you which criteria it applied, which it scored and which it could not verify.

Work in progress: the server runs with a placeholder `ping` tool while the search tools are built.

## Run it locally

Needs Node 22 or later and pnpm (versions pinned in `mise.toml`).

```sh
pnpm install
pnpm dev            # http://127.0.0.1:3000/mcp, reloads on change
# or
pnpm build && pnpm start
```

- `GET /healthz` returns 200.
- `POST /mcp` is the MCP endpoint (Streamable HTTP, stateless, JSON responses).
- Settings come from environment variables; see `.env.example` and `src/config.ts`. Every paid
  feature is off by default.

Quick check with curl:

```sh
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Checks

```sh
pnpm check          # lint, typecheck, tests, build
```

Tests cannot reach the network: `tests/setup/no-network.ts` blocks every connection that is not to
loopback, and fails any test that tries.

## Deploy

Production runs as a container on a small server behind a Cloudflare Tunnel. The pieces:

- `Dockerfile`: multi-stage build, runs as a non-root user, health check on `/healthz`.
- `compose.prod.yml`: the app on the host's `127.0.0.1:8787` only, SQLite data in a bind-mounted
  directory, restart policy, log size limits, a read-only filesystem. Its environment comes from
  an env file written at deploy time, never from this repo.
- `scripts/deploy.sh`: run by the maintainer from a laptop. It deploys only a commit on `main`
  whose CI passed, builds the image from that commit, ships it over ssh, and runs
  `scripts/deploy-box.sh` on the server, which backs up the database, starts the new release,
  health-checks it and puts the previous release back if it is unhealthy. `--plan`, `--status`
  and `--rollback` are there too; `scripts/deploy.sh --help` has the details.
- `scripts/backup-sqlite.sh`: an online SQLite backup (`sqlite3 .backup`), checked with
  `PRAGMA integrity_check`, with rotation.

`tests/deploy/run.sh` exercises all of it against the local Docker with a fake ssh (no server):
first deploy, a broken release that must roll back, a good one, and `--rollback`. CI runs it.
