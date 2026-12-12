# mcp-home-search

An MCP server that lets ChatGPT and Claude search US homes for sale or rent by whatever criteria you
give it, and tells you which criteria it applied, which it scored and which it could not verify.

Work in progress. The server exposes three read-only tools: `search_homes`, `get_home_details` and `estimate_payment`. By default (`DATA_MODE=fixtures`) it serves synthetic development listings, so it runs with no API key and no network.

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

## Evals

```sh
pnpm evals          # deterministic layer: pass-rate table, writes evals/RESULTS.md
pnpm evals --model  # also asks a real model through the Codex CLI (capped, never in CI)
```

The latest pass rates are in [evals/RESULTS.md](evals/RESULTS.md). How the evals work is in
[evals/README.md](evals/README.md).
