import {HarvesterConsoleLedgerBridge} from './console-ledger-bridge.mjs'
import {HarvesterLlmClient, parseJsonFromLlmText} from './llm-client.mjs'
import {
  DualBlindPrPublisher,
  buildConsensusFingerprint,
  formatDualBlindAuditPrMarkdown,
  formatStructuredFourSectionPrMarkdown,
  parseGithubRepoSlug
} from './pr-publisher.mjs'
import {IdleQuotaHarvester, localDateKey} from './scheduler.mjs'
import {createCodeAuditPlugin, mergeDualBlindFindings} from './plugins/code-audit.mjs'
import {createDebateResearchPlugin, DEFAULT_RESEARCH_TOPICS} from './plugins/debate-research.mjs'
import {createMemoryDistillPlugin} from './plugins/memory-distill.mjs'
import {createModelBenchmarkPlugin, NIGHTLY_BENCHMARK_CASES} from './plugins/model-benchmark.mjs'
import {createUxEvolutionPlugin} from './plugins/ux-evolution.mjs'

export function createDefaultHarvester({
  db,
  personalPolicyStore = null,
  quotaGuard = null,
  jarvisLedger = null,
  hubLedger = null,
  rootDir = null,
  memoryCandidateStore = null,
  assetInventoryFn = null,
  onMorningDigestReady = null,
  llmClient = null,
  prPublisher = null,
  consoleLedgerBridge = null,
  completeFn = null,
  fetchImpl = globalThis.fetch,
  scrubber = null,
  runCommandFn = undefined,
  homeDir = undefined,
  nowFn = () => Date.now()
} = {}) {
  const client = llmClient || new HarvesterLlmClient({
    completeFn,
    fetchImpl,
    scrubber
  })

  const publisher = prPublisher || new DualBlindPrPublisher({
    ...(homeDir ? {homeDir} : {}),
    ...(runCommandFn ? {runCommandFn} : {})
  })

  const bridge = consoleLedgerBridge || (hubLedger ? new HarvesterConsoleLedgerBridge({hubLedger, rootDir}) : null)

  const harvester = new IdleQuotaHarvester({
    db,
    personalPolicyStore,
    llmClient: client,
    quotaGuard,
    jarvisLedger,
    hubLedger,
    memoryCandidateStore,
    assetInventoryFn,
    prPublisher: publisher,
    consoleLedgerBridge: bridge,
    onMorningDigestReady,
    homeDir,
    nowFn
  })

  harvester
    .registerPlugin(createCodeAuditPlugin(runCommandFn ? {runCommandFn} : {}))
    .registerPlugin(createMemoryDistillPlugin())
    .registerPlugin(createDebateResearchPlugin({fetchImpl}))
    .registerPlugin(createUxEvolutionPlugin())
    .registerPlugin(createModelBenchmarkPlugin())

  if (bridge) {
    try { bridge.backfillFromHarvester(harvester) } catch {}
  }

  return harvester
}

export {
  DEFAULT_RESEARCH_TOPICS,
  DualBlindPrPublisher,
  HarvesterConsoleLedgerBridge,
  HarvesterLlmClient,
  IdleQuotaHarvester,
  NIGHTLY_BENCHMARK_CASES,
  buildConsensusFingerprint,
  createCodeAuditPlugin,
  createDebateResearchPlugin,
  createMemoryDistillPlugin,
  createModelBenchmarkPlugin,
  createUxEvolutionPlugin,
  formatDualBlindAuditPrMarkdown,
  formatStructuredFourSectionPrMarkdown,
  localDateKey,
  mergeDualBlindFindings,
  parseGithubRepoSlug,
  parseJsonFromLlmText
}
