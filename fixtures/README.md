Recorded or synthetic API responses for tests and evals. No personal details.

`rentcast/` holds one RentCast listings response per query in `src/rentcast/plan.ts`. The files
committed now are **synthetic**: `"synthetic": true`, every home, address, agent, office and MLS
number made up, contacts on `example.com` and 555-01xx numbers. They follow RentCast's documented
listing schema. Regenerate them with `pnpm fixtures:synthetic` (deterministic).

`pnpm record-fixtures --yes` replaces them with real responses (see `scripts/README.md`). Recorded
files have `"synthetic": false` and agent and office contact details removed.
