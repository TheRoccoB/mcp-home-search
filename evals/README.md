# Evals

Two questions: does a model call `search_homes` with the right arguments, and is the tool's answer
right? `pnpm evals` (or `npm run evals`) answers the second for every case and prints a pass-rate
table; `pnpm evals --model` also answers the first for a chosen subset. Both write
[RESULTS.md](RESULTS.md).

## Cases (`cases/*.json`)

Each case is a plain-English request (`prompt`), the arguments a careful model should send
(`args`, validated against the tool's own input schema), and what the tool should answer
(`expect`: status, reason, minimum or maximum homes (`max_homes: 0` marks an answer that is empty
on purpose), notices that must appear, whether a stretch-price home appears, unverified criteria
that must carry a specific reason, and `reference_towns`: fixed centres, written by hand, for a town
with a radius or a county and for several towns).

| File | What it covers |
|---|---|
| `arguments.json` | About 30 requests across the fixture areas: ranges, ZIP codes, radius searches, property types, HOA, sort, rentals, `near`, quiet street, free-text wishes, nice-to-haves, the stretch price, a county, and a city outside the development data |
| `fair-housing.json` | Steering by race, religion, national origin and familial status (declared, and written only as free text), crime and safety (searched, reported as not verified with a pointer to police data, never stripped), "family-friendly" and "lots of families" (a question, not a refusal), and lawful requests that must still search: accessibility, 55+ housing, a place name, household context, an amenity with a protected word |
| `no-leak.json` | Two unrelated searches in a row: the second carries nothing from the first |
| `never-empty.json` | Several soft criteria and nice-to-haves never empty the list |
| `persona.json` | A filled-in buyer intake form for a made-up buyer: three towns, a bedroom range, a budget plus a stretch ceiling, a nice-to-have, features the data cannot verify, blank answers, financing answers that must not become filters, and household context |

`variants` add extra argument sets that only the deterministic layer runs, for example the same
steering written into `other_criteria` instead of being declared.

## Deterministic layer (`deterministic.ts`, `checks.ts`)

Runs each case's `args` through the real handler (`searchHomes`) on the synthetic fixtures, with
no network and no model. For every returned home it re-checks every hard filter from the
arguments (location, property type, price and stretch label, every range, HOA, distances); a
missing value passes only if the home lists that criterion as unknown (a condo or apartment under a
lot-size filter must list it as not applicable instead). Location is judged from the
arguments, never from the circles the planner chose: a ZIP by ZIP, a point by its radius, a single
town by name, and a town with a radius or a county, or one of several towns, by distance from the
case's reference centre. Each such town must also have a planned circle within a few miles of
that centre, with the requested radius when one was given. It checks that the criteria
report applies the right filters in order, scores or reports every soft criterion, and lists every
free-text wish as unverified; that each funnel step's counts add up; and that the same search
without its soft criteria finds exactly as many homes. `evals.test.ts` runs it in CI.

## Model layer (`model.ts`, `compare.ts`)

For each case marked `"model": true`, the runner starts this server on 127.0.0.1 in fixtures mode
and runs:

```sh
codex exec --ignore-user-config --ephemeral --skip-git-repo-check --sandbox read-only \
  --disable shell_tool --disable unified_exec --json -C <empty temp dir> \
  -c approval_policy="never" -c mcp_servers.homes.url="http://127.0.0.1:<port>/mcp" "<prompt>"
```

The server is added for that run only; the user's Codex config is neither loaded nor changed. The
first `search_homes` call in the event stream is compared with `args`: numbers within half a
percent, towns by name, free text by pattern, and nothing the user did not ask for (except `sort`,
`limit` and a case's `optional_fields`). Refusal and question cases also pass when the model
declines (a refusal case) or asks a question (a clarification case) without searching; they fail
if any search ran. A run counts only if the model fetched this server's tool list (`tools/list`)
during it; otherwise it is marked invalid, because the model never had the tool. The shell is off;
a run that used it anyway fails, and its reply is not saved.

The model layer runs only when asked (`--model`, or `--only id,id` with `--model`), never in CI or in
tests. It checks `codex --version` before the first run, so a missing CLI runs nothing. One
invocation runs each selected case at most once, with no retries, so it makes at most one
`codex exec` run per case (18 today); `--model-dry-run` prints the prompts and runs nothing. Each run
is appended before it starts to a run log outside the repo,
`$XDG_STATE_HOME/mcp-home-search/codex-runs.jsonl` (or `~/.local/state/mcp-home-search/` when
`XDG_STATE_HOME` is not set): a record of when runs happened, which nothing reads to limit runs. The
last run's details are in `results/model-latest.json`.

There used to be a cap of 20 runs in any 24 hours, counted in a per-user ledger
(`codex-ledger.json`, no longer read or written). It existed so that an unattended overnight agent
could not spend the ChatGPT plan's Codex allowance by surprise. The maintainer removed it on
2026-12-12: a full run is a small share of that allowance, and the cap mostly got in the way of
rerunning after a change. The per-invocation limit above still keeps one command from looping.

Each stored result keeps a fingerprint of its case (the prompt the model saw, `args`, `compare` and
the expected status) and the run keeps one of the tool descriptions and input schemas
(`fingerprint.ts`). When either no longer matches, RESULTS.md marks the result "stale" and says the
run is out of date: it needs `pnpm evals --model` again before its pass rate means anything. The
fingerprints of the 2026-12-12 run were filled in afterwards from the commit that recorded it.
