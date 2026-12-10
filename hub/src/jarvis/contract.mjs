import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  isContractVersionCompatible,
  parseContractVersion,
  validateSchemaSyntax,
  validateValueAgainstSchema
} from '../contract-v2.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const JARVIS_CONTRACT_DIR = path.resolve(__dirname, '..', '..', 'contract', 'jarvis-v1')
export const JARVIS_VERSION_PATH = path.join(JARVIS_CONTRACT_DIR, 'CONTRACT_VERSION')
export const JARVIS_SCHEMA_PATH = path.join(JARVIS_CONTRACT_DIR, 'jarvis-v1.schema.json')
export const JARVIS_FIXTURES_DIR = path.join(JARVIS_CONTRACT_DIR, 'fixtures')

export const JARVIS_CONTRACT_VERSION = '1.0'
export const JARVIS_CONTRACT_HEADER = 'X-Jarvis-Contract-Version'

export const JARVIS_PRIMARY_DEFS = Object.freeze([
  'JarvisTask',
  'HubStatusMappingRecord',
  'PermissionPolicyMatrix',
  'ConfirmationTokenEnvelope',
  'AuditEvent',
  'OrchestrationDirectiveSpec',
  'OrchestrationTransparentView',
  'ExecutorCapabilityManifest',
  'ExecutorRpcRequest',
  'ExecutorRpcResponse',
  'JarvisEventFrame',
  'JarvisErrorResponse'
])

let cachedJarvisSchema = null

export function loadJarvisSchema({reload = false} = {}) {
  if (!cachedJarvisSchema || reload) {
    cachedJarvisSchema = JSON.parse(fs.readFileSync(JARVIS_SCHEMA_PATH, 'utf8'))
  }
  return cachedJarvisSchema
}

export function readJarvisContractVersionFile() {
  return fs.readFileSync(JARVIS_VERSION_PATH, 'utf8').trim()
}

export function isJarvisContractVersionCompatible(clientVersion, serverVersion = JARVIS_CONTRACT_VERSION) {
  return isContractVersionCompatible(clientVersion, serverVersion)
}

export {parseContractVersion}

export function validateJarvisSchemaSyntax(schema = loadJarvisSchema()) {
  return validateSchemaSyntax(schema)
}

export function validateAgainstJarvisSchema(defName, value, {schema = loadJarvisSchema()} = {}) {
  if (typeof defName !== 'string' || !defName.trim()) {
    return {
      ok: false,
      errors: [{path: '$', keyword: '$ref', message: 'Definition name must be a non-empty string'}]
    }
  }
  const defs = schema?.$defs
  if (!defs || typeof defs !== 'object' || !Object.hasOwn(defs, defName)) {
    return {
      ok: false,
      errors: [{path: '$', keyword: '$ref', message: `Unknown jarvis-v1 schema definition "${defName}"`}]
    }
  }
  return validateValueAgainstSchema(defs[defName], value, schema)
}

export function findNonSnakeCaseProperties(schema = loadJarvisSchema()) {
  const violations = []
  function walk(node, nodePath) {
    if (!node || typeof node !== 'object') return
    if (node.properties && typeof node.properties === 'object' && !Array.isArray(node.properties)) {
      for (const [propKey, propSchema] of Object.entries(node.properties)) {
        if (!/^[a-z][a-z0-9_]*$/.test(propKey)) {
          violations.push(`${nodePath}.properties.${propKey}`)
        }
        walk(propSchema, `${nodePath}.properties.${propKey}`)
      }
    }
    if (node.$defs && typeof node.$defs === 'object') {
      for (const [defKey, defSchema] of Object.entries(node.$defs)) {
        walk(defSchema, `${nodePath}.$defs.${defKey}`)
      }
    }
    for (const kw of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
      if (Array.isArray(node[kw])) {
        node[kw].forEach((sub, idx) => walk(sub, `${nodePath}.${kw}[${idx}]`))
      }
    }
    for (const kw of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains']) {
      if (node[kw] && typeof node[kw] === 'object') {
        walk(node[kw], `${nodePath}.${kw}`)
      }
    }
  }
  walk(schema, '$')
  return violations
}

export function jarvisErrorResponse(code, message, {category = 'unknown', details = null, retryOptions = []} = {}) {
  const safeCode = typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(code.trim())
    ? code.trim()
    : 'INTERNAL_ERROR'
  const safeMessage = typeof message === 'string' && message.trim()
    ? message.trim()
    : '未知错误'
  const normalizedDetails = details && typeof details === 'object' && !Array.isArray(details)
    ? details
    : details === null || details === undefined
      ? null
      : {value: details}
  return {
    contract_version: JARVIS_CONTRACT_VERSION,
    ok: false,
    error: {
      code: safeCode,
      category,
      message: safeMessage,
      details: normalizedDetails,
      retry_options: Array.isArray(retryOptions) ? retryOptions : []
    }
  }
}
