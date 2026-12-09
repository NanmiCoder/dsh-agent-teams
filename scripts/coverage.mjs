/**
 * Lightweight native Node V8 coverage gate over compiled `lib/` modules.
 * Zero external dependencies — uses `node:test`'s built-in V8 coverage collector.
 */
import { run } from 'node:test'
import { readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPTS_DIR = join(ROOT, 'scripts')

// Exclude tests that require a separate desktop pnpm binary or spawn nested
// source-checkout builds; keep all fast deterministic unit/integration suites.
const EXCLUDED_TESTS = new Set([
  'check-install-channel.test.mjs',
  'harness-source-verify.test.mjs',
  'git-artifacts.test.mjs',
  'update-skills.test.mjs',
])

const MIN_LINES_PCT = 65
const MIN_FUNCTIONS_PCT = 65
const MIN_BRANCHES_PCT = 60

const files = readdirSync(SCRIPTS_DIR)
  .filter((name) => name.endsWith('.test.mjs') && !EXCLUDED_TESTS.has(name))
  .sort()
  .map((name) => join(SCRIPTS_DIR, name))

let passed = 0
let failed = 0
let coverageSummary = null

const stream = run({
  files,
  coverage: true,
  coverageIncludeGlobs: ['lib/**/*.js'],
  coverageExcludeGlobs: ['lib/client.js'],
})

for await (const event of stream) {
  if (event.type === 'test:pass' && event.data.nesting === 0) {
    passed += 1
  } else if (event.type === 'test:fail' && event.data.nesting === 0) {
    failed += 1
    console.error(`FAIL ${event.data.file ?? ''}: ${event.data.name}`)
    if (event.data.details?.error) console.error(event.data.details.error)
  } else if (event.type === 'test:coverage') {
    coverageSummary = event.data.summary
  }
}

if (failed > 0) {
  console.error(`Coverage run failed: ${failed} test(s) failed (${passed} passed).`)
  process.exit(1)
}
if (coverageSummary === null) {
  console.error('Coverage run did not produce a V8 coverage summary.')
  process.exit(1)
}

const { totals } = coverageSummary
const rows = [...coverageSummary.files]
  .map((file) => ({
    rel: relative(ROOT, file.path).replaceAll('\\', '/'),
    lines: file.coveredLinePercent,
    branches: file.coveredBranchPercent,
    functions: file.coveredFunctionPercent,
  }))
  .filter((row) => row.rel.startsWith('lib/') && row.rel !== 'lib/client.js')
  .sort((a, b) => a.rel.localeCompare(b.rel))

console.log(`dsh-agent-teams coverage (${files.length} test files, ${passed} suites passed)`)
for (const row of rows) {
  console.log(
    `  ${row.rel.padEnd(42)} lines ${row.lines.toFixed(1).padStart(5)}% | branches ${row.branches.toFixed(1).padStart(5)}% | funcs ${row.functions.toFixed(1).padStart(5)}%`,
  )
}
console.log(
  `TOTAL: lines ${totals.coveredLinePercent.toFixed(2)}% (min ${MIN_LINES_PCT}%) | branches ${totals.coveredBranchPercent.toFixed(2)}% (min ${MIN_BRANCHES_PCT}%) | funcs ${totals.coveredFunctionPercent.toFixed(2)}% (min ${MIN_FUNCTIONS_PCT}%)`,
)

const failures = []
if (totals.coveredLinePercent < MIN_LINES_PCT) {
  failures.push(`line coverage ${totals.coveredLinePercent.toFixed(2)}% < ${MIN_LINES_PCT}%`)
}
if (totals.coveredBranchPercent < MIN_BRANCHES_PCT) {
  failures.push(`branch coverage ${totals.coveredBranchPercent.toFixed(2)}% < ${MIN_BRANCHES_PCT}%`)
}
if (totals.coveredFunctionPercent < MIN_FUNCTIONS_PCT) {
  failures.push(`function coverage ${totals.coveredFunctionPercent.toFixed(2)}% < ${MIN_FUNCTIONS_PCT}%`)
}
if (failures.length > 0) {
  console.error(`Coverage floor check failed: ${failures.join('; ')}`)
  process.exit(1)
}
