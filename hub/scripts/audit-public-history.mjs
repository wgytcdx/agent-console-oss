import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const DIGEST_SALT = 'ac-public-audit-v1:'

// Salted SHA-256 digests of instance-specific custom names, nicknames, handles, and synthetic test canaries.
// Using irreversible digests prevents the public audit script itself from carrying custom names in plain text.
const FORBIDDEN_DIGESTS = new Set([
  '4fcd26adba9fbb977ae4c3184591652ba6f6bc0f6cbb9c1784d57733cd80d388',
  'fc2c57131823a083d98bbfd2927dd4b901ea62ac706f066ce6032f05fb26e0ee',
  'c08dadb26fd0dff68803fd3c6418bd5991b18b5059734423e73a45fad2725705',
  '087b5d6a9622066c465a176129ccdd81d3ce405320159c0196010cccb9468ded',
  'a6dd6e3a50a4f55c654e88d39fec1dab5b02ae2737b748b67c521184eedbf911',
  '29a50e5f61c2626ab731365f764f57e192a404c2cfcb226891c2524e7253642a',
  'b262e3ffe16de0d46d51dd0d55dd79c471e2f7a5f7de64c2ef4573fe6e9d17bd',
  '263e0844ff290cc8562c0009830dd2f3e2c3ce31770cc22fac78a8535e6ba141',
  '8ff17db9e0580d0562d49507f95ac554d24b8f4b01294a76ffd392da9f1ae448',
  '17f8cc472c0b7d15eb3e56ba38d75a734674d5be7e12ec87e510ff979c6457bd',
  'a0b3c3e98881c30aaa765e2b55fe889ca2e2fe07ffe0fb45e017c6d7f710e61b',
  'c2e016eab6379a8ea707e4180b41b218564292bf17ed629eba110f6da060c7c0',
  'a3ba5ce2675c4d522b7ce58b9750bf2b90b777113c0bc59af82ded88f7cab846',
  '0cd4c1844bfa29218630dfa7695c8e1e8e92b3e0bb7edf6bed184451d4b7dc94',
  'b70caff5eb558e2cb5308fa1d3a1366463cd259a37174a2a9a732c6491c1c220',
  'f259e426f1d788784e65a289d7418cdfd174fb1fb16d0699eb289beb8c02e020',
  '0d0e6f73c4da08f40c3cc53a16bafdad3fbae9c389a4392008475219376a87bc',
  '3b59ab753329fc40c5d11842d83e94e500b83060997ab9d97a2e8adf4fd8c4ab',
  '97790443e83fe846678ec6784712d5e4ce8ad7789a4bc17c407b5e32c8921527',
  'b0dd31398dc04a9c7e00172eb41468f173c2b7fca82c5e5b5334e696b1c48717',
  'e3f56b0d77d39ad46c18813cae79b64da3019dbc12b6e060797d90988df0a16c',
  'b56e5535896c5ace46eb83628183dd19585ded6db9f4c2627453e91acd35adf5',
  '306b737378bf73e2c60b96a4ce48342349432fabaab8479d5e62d42c57d7feac',
  '809e33cfa6b000370de40ba2698950d14137575aa0ef234ed8ebad48555fca1c'
])

const FORBIDDEN_QUOTED_DIGESTS = new Set([
  '454edb053a145fd487e1b30e35c744231f27e6accfa452230cb63aea9581d969',
  'f2c88f5ce3ae914207244e33fac82589dcfb84cd484cf967ac95e8fce024df1e',
  '4c344da6fc9d2a6d65b871ff7fccb28e5ab225d4e28335198b8a84f398218751'
])

const BINARY_EXT_RE = /\.(?:png|jpe?g|webp|gif|ico|jar|keystore|apk|zip|gz|pdf|mp4|mov|woff2?|ttf)$/i

function digestCache() {
  const memo = new Map()
  return raw => {
    const key = raw.toLowerCase()
    let val = memo.get(key)
    if (val === undefined) {
      val = createHash('sha256').update(DIGEST_SALT + key).digest('hex')
      if (memo.size > 50000) memo.clear()
      memo.set(key, val)
    }
    return val
  }
}

function loadLocalOssIgnore(repoDir) {
  const ignoreFile = path.join(repoDir, '.ossignore')
  if (!fs.existsSync(ignoreFile)) return []
  return fs.readFileSync(ignoreFile, 'utf8')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
}

function matchesOssIgnore(relPath, entries) {
  for (const p of entries) {
    if (p.endsWith('/') ? relPath.startsWith(p) : relPath === p) return true
  }
  return false
}

function scanPathCustomNames(filePath, hashFn) {
  for (const tok of filePath.split(/[^a-zA-Z0-9]+/)) {
    if (tok.length >= 3 && FORBIDDEN_DIGESTS.has(hashFn(tok))) return true
  }
  for (const m of filePath.matchAll(/[\u4e00-\u9fff]{3,}/g)) {
    const run = m[0]
    for (let i = 0; i <= run.length - 3; i++) {
      if (FORBIDDEN_DIGESTS.has(hashFn(run.slice(i, i + 3)))) return true
      if (i <= run.length - 4 && FORBIDDEN_DIGESTS.has(hashFn(run.slice(i, i + 4)))) return true
    }
  }
  return false
}

function scanTextCustomNames(filePath, text, hashFn) {
  const hits = []
  const lines = text.split('\n')
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    let matched = false
    for (const m of line.matchAll(/[a-z0-9]+(?:-[a-z0-9]+)*/gi)) {
      const full = m[0]
      if (full.length >= 3 && FORBIDDEN_DIGESTS.has(hashFn(full))) {
        matched = true
        break
      }
      if (full.includes('-')) {
        for (const part of full.split('-')) {
          if (part.length >= 3 && FORBIDDEN_DIGESTS.has(hashFn(part))) {
            matched = true
            break
          }
        }
        if (matched) break
      }
    }
    if (!matched) {
      for (const m of line.matchAll(/\b([a-z]{3,12})\s*[（(]\s*([a-z]{3,12})/gi)) {
        if (FORBIDDEN_DIGESTS.has(hashFn(`${m[1]}(${m[2]}`))) {
          matched = true
          break
        }
      }
    }
    if (!matched) {
      for (const m of line.matchAll(/[\u4e00-\u9fff]{3,}/g)) {
        const run = m[0]
        for (let i = 0; i <= run.length - 3; i++) {
          if (FORBIDDEN_DIGESTS.has(hashFn(run.slice(i, i + 3))) ||
              (i <= run.length - 4 && FORBIDDEN_DIGESTS.has(hashFn(run.slice(i, i + 4))))) {
            matched = true
            break
          }
        }
        if (matched) break
      }
    }
    if (!matched) {
      for (const m of line.matchAll(/['"`>]([\u4e00-\u9fff]{1,2})['"`<]/g)) {
        if (FORBIDDEN_QUOTED_DIGESTS.has(hashFn(m[1]))) {
          matched = true
          break
        }
      }
    }
    if (matched) {
      hits.push(`${filePath}:${idx + 1}`)
      if (hits.length >= 8) break
    }
  }
  return hits
}

function readGitBlobsBatch(repoDir, shas) {
  const result = new Map()
  if (!shas.length) return result
  const out = execFileSync('git', ['-C', repoDir, 'cat-file', '--batch'], {
    input: shas.join('\n') + '\n',
    maxBuffer: 128 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let offset = 0
  while (offset < out.length) {
    const nl = out.indexOf(0x0a, offset)
    if (nl < 0) break
    const header = out.subarray(offset, nl).toString('utf8')
    offset = nl + 1
    const parts = header.trim().split(' ')
    const sha = parts[0]
    if (parts[1] === 'missing') continue
    const size = Number(parts[2]) || 0
    const body = out.subarray(offset, offset + size)
    offset += size + 1
    result.set(sha, body)
  }
  return result
}

export function auditPublicRepository({repoDir = process.cwd(), worktreeOnly = false} = {}) {
  const run = args => execFileSync('git', ['-C', repoDir, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const hashFn = digestCache()
  const forbiddenPath = /^(?:outputs(?:\/|$)|hub\/(?:data|logs|workspaces)(?:\/|$)|(?:^|\/)(?:config|local|credentials|secrets?)\.json$|(?:^|\/)\.env(?:\..+)?$|(?:^|\/).*\.(?:sqlite|sqlite-wal|sqlite-shm|db|db-wal|db-shm|log|pem|key|p12|jks|keystore))$/i
  const secretText = /(?:\b(?:sk-(?!synthetic-|mock-|fake-|test-|badge-|magpie-|demo-|example-|fixture-)|ghp_|github_pat_|xox[baprs]-)[-_A-Za-z0-9]{12,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bya29\.(?!a0AfH6SM_FAKE_SECRET_TOKEN_|secret_oauth_token_)[0-9A-Za-z_-]{20,}\b|\bLTAI[0-9A-Za-z]{16,24}\b|\bAKID[0-9A-Za-z]{20,36}\b|\beyJ(?!hbGciOiJIUzI1NiJ9\.(?:eyJzdWIiOiJ0ZXN0In0\.sig1234567890|eyJzdWIiOiIxMjM0NTY3ODkwIn0\.sig9988776655)\b)[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b|https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[0-9a-f-]{20,}|\bBearer\s+(?!forbidden\b|<|eyJhbGciOiJIUzI1NiJ9\.(?:eyJzdWIiOiJ0ZXN0In0\.sig1234567890|eyJzdWIiOiIxMjM0NTY3ODkwIn0\.sig9988776655)\b)[A-Za-z0-9._~+/=-]{20,}\b|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*["'`](?!sk-(?:synthetic|mock|fake|test|badge|magpie|demo|example|fixture))[A-Za-z0-9._~+/=-]{16,}["'`]|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i
  const markdownHighConfidenceSecretText = /(?:\b(?:sk-(?!synthetic-|mock-|fake-|test-|badge-|magpie-|demo-|example-|fixture-|xxx|\.\.\.)[-_A-Za-z0-9]{20,}|ghp_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{24,}|xox[baprs]-[-0-9A-Za-z]{20,})\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bya29\.(?!a0AfH6SM_FAKE_SECRET_TOKEN_|secret_oauth_token_)[0-9A-Za-z_-]{24,}\b|\bLTAI[0-9A-Za-z]{16,24}\b|\bAKID[0-9A-Za-z]{20,36}\b|\beyJ(?!hbGciOiJIUzI1NiJ9\.(?:eyJzdWIiOiJ0ZXN0In0\.sig1234567890|eyJzdWIiOiIxMjM0NTY3ODkwIn0\.sig9988776655)\b)[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[0-9a-f-]{20,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/
  const privacyText = /(?:\b(?:oc|ou|cli)_(?!1234567890abcdef\b)[0-9a-f]{16,}\b|\b100\.(?!100\.100\.200\b)(?:64\.(?!0\.)\d{1,3}|6[5-9]\.\d{1,3}|[7-9][0-9]\.\d{1,3}|1[01][0-9]\.\d{1,3}|12[0-7]\.\d{1,3})\.\d{1,3}\b|\/Users\/(?!example\b|demo\b|foo\b|user\b|mac-only\b|other\b|worker\b|runner\b)[A-Za-z0-9_-]{3,}\/|\/home\/(?!example\b|demo\b|foo\b|user\b|worker\b|runner\b|ubuntu\b|debian\b|vscode\b|node\b|git\b)[A-Za-z0-9_-]{3,}\/|[A-Za-z]:\\+Users\\+(?!example\b|demo\b|foo\b|user\b|worker\b|runner\b|Public\b|Default\b|Administrator\b)[A-Za-z0-9_-]{3,}\\+|(?:^|[/"'\s])\.[a-z]{3,8}\/feishu\/|(?<![a-z0-9._%+-])(?!fixture|someone\.else|example|demo|user|noreply)[a-z0-9._%+-]{3,}@(?:gmail|outlook|hotmail|qq|163|126|icloud|foxmail|yeah)\.com\b)/i

  const requiredFiles = [
    'LICENSE',
    'SECURITY.md',
    'CONTRIBUTING.md',
    'CODE_OF_CONDUCT.md',
    'THIRD_PARTY_NOTICES.md',
    'hub/config.example.json',
    'win-worker/config.example.json',
    '.github/workflows/ci.yml'
  ]

  const findings = []

  for (const reqFile of requiredFiles) {
    if (!fs.existsSync(path.join(repoDir, reqFile))) {
      findings.push({revision: 'WORKTREE', type: 'missing-governance-file', file: reqFile})
    }
  }

  if (worktreeOnly) {
    const ossIgnore = loadLocalOssIgnore(repoDir)
    const tracked = run(['ls-files', '-z'])
      .split('\0')
      .filter(f => f && !matchesOssIgnore(f, ossIgnore))

    const secretHits = []
    const privacyHits = []
    const customHits = []

    for (const file of tracked) {
      const fullPath = path.join(repoDir, file)
      if (!fs.existsSync(fullPath)) continue
      if (forbiddenPath.test(file)) {
        findings.push({revision: 'WORKTREE', type: 'path', file})
      }
      if (scanPathCustomNames(file, hashFn)) {
        customHits.push(`${file}:path`)
      }
      if (BINARY_EXT_RE.test(file)) continue
      let text = ''
      try {
        const buf = fs.readFileSync(fullPath)
        if (buf.includes(0)) continue
        text = buf.toString('utf8')
      } catch {
        continue
      }
      const hasFileSecret = file.endsWith('.md') ? markdownHighConfidenceSecretText.test(text) : secretText.test(text)
      if (secretHits.length < 8 && hasFileSecret) {
        secretHits.push(file)
      }
      if (privacyHits.length < 8 && privacyText.test(text)) {
        privacyHits.push(file)
      }
      if (customHits.length < 8) {
        customHits.push(...scanTextCustomNames(file, text, hashFn))
      }
    }

    if (secretHits.length) findings.push({revision: 'WORKTREE', type: 'secret-pattern', detail: secretHits.slice(0, 8)})
    if (privacyHits.length) findings.push({revision: 'WORKTREE', type: 'privacy-pattern', detail: privacyHits.slice(0, 8)})
    if (customHits.length) findings.push({revision: 'WORKTREE', type: 'custom-identity-digest', detail: customHits.slice(0, 8)})
    return {ok: findings.length === 0, revisions: 1, findings}
  }

  const revisions = run(['rev-list', '--all']).trim().split(/\s+/).filter(Boolean)
  if (revisions.length > 0) {
    const metaLines = run(['log', '--all', '--format=%x1e%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%B']).split('\x1e').filter(Boolean)
    for (const row of metaLines) {
      const [rev = '', authorMeta = '', committerMeta = '', commitBody = ''] = row.trim().split('\x1f')
      const combined = `${authorMeta} ${committerMeta}`
      if (privacyText.test(combined)) {
        findings.push({revision: rev, type: 'commit-author-privacy', detail: combined})
      }
      if (privacyText.test(commitBody) || markdownHighConfidenceSecretText.test(commitBody)) {
        findings.push({revision: rev, type: 'commit-message-privacy-or-secret', detail: commitBody.slice(0, 160)})
      }
    }
  }
  const auditedBlobs = new Map()

  for (const revision of revisions) {
    const entries = run(['ls-tree', '-r', '-z', revision]).split('\0').filter(Boolean)
    const revSecretHits = []
    const revPrivacyHits = []
    const revCustomHits = []
    const parsedEntries = []
    const missingShas = new Set()

    for (const entry of entries) {
      const tabIdx = entry.indexOf('\t')
      if (tabIdx < 0) continue
      const meta = entry.slice(0, tabIdx).trim().split(/\s+/)
      const blobSha = meta[2]
      const file = entry.slice(tabIdx + 1)
      parsedEntries.push({blobSha, file})
      if (!BINARY_EXT_RE.test(file) && !auditedBlobs.has(blobSha)) missingShas.add(blobSha)
    }

    if (missingShas.size > 0) {
      const batchBuffers = readGitBlobsBatch(repoDir, [...missingShas])
      for (const sha of missingShas) {
        const buf = batchBuffers.get(sha)
        const text = buf && !buf.includes(0) ? buf.toString('utf8') : null
        auditedBlobs.set(sha, text === null
          ? {binary: true}
          : {
              binary: false,
              hasSecret: secretText.test(text),
              hasMdSecret: markdownHighConfidenceSecretText.test(text),
              hasPrivacy: privacyText.test(text),
              customLines: scanTextCustomNames('blob', text, hashFn)
            })
      }
    }

    for (const {blobSha, file} of parsedEntries) {
      if (forbiddenPath.test(file)) {
        findings.push({revision, type: 'path', file})
      }
      if (scanPathCustomNames(file, hashFn)) {
        revCustomHits.push(`${file}:path`)
      }
      if (BINARY_EXT_RE.test(file)) continue
      const cached = auditedBlobs.get(blobSha)
      if (!cached || cached.binary) continue
      const blobHasSecret = file.endsWith('.md') ? cached.hasMdSecret : cached.hasSecret
      if (blobHasSecret && revSecretHits.length < 8) revSecretHits.push(file)
      if (cached.hasPrivacy && revPrivacyHits.length < 8) revPrivacyHits.push(file)
      if (cached.customLines.length && revCustomHits.length < 8) {
        revCustomHits.push(...cached.customLines.map(loc => loc.replace(/^[^:]+:/, `${file}:`)))
      }
    }

    if (revSecretHits.length) findings.push({revision, type: 'secret-pattern', detail: revSecretHits.slice(0, 8)})
    if (revPrivacyHits.length) findings.push({revision, type: 'privacy-pattern', detail: revPrivacyHits.slice(0, 8)})
    if (revCustomHits.length) findings.push({revision, type: 'custom-identity-digest', detail: revCustomHits.slice(0, 8)})
  }

  return {ok: findings.length === 0, revisions: revisions.length, findings}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const worktreeOnly = args.includes('--worktree-only')
  const repoIdx = args.indexOf('--repo')
  const repoDir = repoIdx >= 0 && args[repoIdx + 1] ? path.resolve(args[repoIdx + 1]) : process.cwd()
  const result = auditPublicRepository({repoDir, worktreeOnly})
  if (!result.ok) {
    console.error(JSON.stringify(result, null, 2))
    process.exitCode = 1
  } else {
    console.log(JSON.stringify(result, null, 2))
  }
}
