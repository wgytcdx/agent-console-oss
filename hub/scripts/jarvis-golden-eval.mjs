#!/usr/bin/env node
import {GOLDEN_EVAL_SUITES, runGoldenEvalSuite} from '../src/jarvis/golden-eval.mjs'

function parseArgs(argv) {
  const opts = {json: false, suites: null}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') {
      opts.json = true
    } else if (arg === '--suite' || arg === '--suites') {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        opts.suites = next.split(',').map(s => s.trim()).filter(Boolean)
        i += 1
      }
    } else if (arg.startsWith('--suite=')) {
      opts.suites = arg.slice('--suite='.length).split(',').map(s => s.trim()).filter(Boolean)
    } else if (arg === '--help' || arg === '-h') {
      console.log([
        'Jarvis Golden Task Evaluation Gate (Offline · Zero External Calls · Zero Quota)',
        '',
        'Usage:',
        '  npm --prefix hub run eval:golden',
        '  node hub/scripts/run-node22.mjs hub/scripts/jarvis-golden-eval.mjs [--json] [--suite routing,memory]',
        '',
        `Available suites: ${GOLDEN_EVAL_SUITES.join(', ')}`
      ].join('\n'))
      process.exit(0)
    }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const report = await runGoldenEvalSuite({suites: opts.suites})

if (opts.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  const statusTag = report.passed ? 'PASS' : 'FAIL'
  console.log(`[jarvis-golden-eval] ${statusTag} | ${report.passed_cases}/${report.total_cases} cases (${(report.overall_pass_rate * 100).toFixed(1)}%) | ${report.total_duration_ms}ms | offline=true zero_quota=true`)
  for (const [suiteName, st] of Object.entries(report.suites)) {
    const ok = st.passed_threshold ? 'OK' : 'BREACH'
    console.log(`  - suite:${suiteName} [${ok}] ${st.passed}/${st.total} (${(st.pass_rate * 100).toFixed(1)}% >= ${(st.min_pass_rate * 100).toFixed(1)}%) ${st.duration_ms}ms`)
  }
  if (report.failed_cases.length > 0) {
    console.error('\nFailed contract cases:')
    for (const fc of report.failed_cases) {
      console.error(`  x [${fc.suite}] ${fc.id} (${fc.severity})`)
      console.error(`    contract: ${fc.contract}`)
      console.error(`    error:    ${fc.error}`)
      if (fc.expected !== undefined || fc.actual !== undefined) {
        console.error(`    expected: ${JSON.stringify(fc.expected)} | actual: ${JSON.stringify(fc.actual)}`)
      }
    }
  }
  if (report.threshold_breaches.length > 0) {
    console.error('\nThreshold breaches:')
    for (const b of report.threshold_breaches) {
      console.error(`  ! ${b.rule}: ${b.detail}`)
    }
  }
}

process.exit(report.passed ? 0 : 1)
