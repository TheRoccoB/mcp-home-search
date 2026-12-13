// `pnpm evals`: runs the deterministic layer, prints a pass-rate table and writes evals/RESULTS.md.
// `pnpm evals --model`: also runs the cases marked `"model": true` through Codex (see evals/model.ts).
// `--only id,id` picks model cases by id. `--model-dry-run` prints the prompts and spends no run.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadCases } from './cases.js'
import { runDeterministic } from './deterministic.js'
import { caseFingerprint, toolsFingerprint } from './fingerprint.js'
import { MODEL_RESULTS_FILE, buildPrompt, runModel, uniqueCases } from './model.js'
import { passRows, resultsMarkdown, terminalTable, type ModelRun } from './report.js'

const RESULTS_MD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'RESULTS.md')

function flag(name: string): string | true | undefined {
  const i = process.argv.indexOf(name)
  if (i === -1) return undefined
  const next = process.argv[i + 1]
  return next && !next.startsWith('--') ? next : true
}

async function main(): Promise<void> {
  const cases = loadCases()
  const det = await runDeterministic(cases)
  console.log(terminalTable('Deterministic layer (fixtures, no network)', passRows(det)))
  for (const r of det.filter(x => !x.passed)) {
    for (const ch of r.checks.filter(x => x.problems.length > 0)) console.log(`  FAIL ${r.id} (${ch.name}): ${ch.problems.join('; ')}`)
  }

  let model: ModelRun | null = fs.existsSync(MODEL_RESULTS_FILE)
    ? JSON.parse(fs.readFileSync(MODEL_RESULTS_FILE, 'utf8')) as ModelRun
    : null

  const only = flag('--only')
  const selected = uniqueCases(typeof only === 'string'
    ? cases.filter(c => only.split(',').includes(c.id))
    : cases.filter(c => c.model))
  if (flag('--model-dry-run')) {
    for (const c of selected) console.log(`\n--- ${c.id}\n${buildPrompt(c)}`)
    console.log(`\n${selected.length} model cases; \`--model\` would make ${selected.length} codex runs`)
  } else if (flag('--model')) {
    const results = await runModel(selected)
    model = { ran_at: new Date().toISOString(), runner: 'OpenAI model through `codex exec`, default model', tools_fingerprint: toolsFingerprint(), results }
    fs.writeFileSync(MODEL_RESULTS_FILE, `${JSON.stringify(model, null, 2)}\n`)
  }
  if (model) console.log(`\n${terminalTable(`Model layer (last run ${model.ran_at.slice(0, 16)})`, passRows(model.results))}`)

  const current = { tools: toolsFingerprint(), cases: new Map(cases.map(c => [c.id, caseFingerprint(c, buildPrompt(c))])) }
  fs.writeFileSync(RESULTS_MD, resultsMarkdown(det, model, current))
  console.log(`\nWrote ${path.relative(process.cwd(), RESULTS_MD)}`)
  if (det.some(r => !r.passed)) process.exitCode = 1
}

await main()
