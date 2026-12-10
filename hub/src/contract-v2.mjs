import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const V2_CONTRACT_DIR = path.resolve(__dirname, '..', 'contract', 'v2')
export const V2_VERSION_PATH = path.join(V2_CONTRACT_DIR, 'CONTRACT_VERSION')
export const V2_SCHEMA_PATH = path.join(V2_CONTRACT_DIR, 'v2.schema.json')
export const V2_FIXTURES_DIR = path.join(V2_CONTRACT_DIR, 'fixtures')

export const HUB_CONTRACT_VERSION = '2.0'
export const CONTRACT_HEADER = 'X-Hub-Contract-Version'

export const V2_PRIMARY_DEFS = Object.freeze([
  'V2StateResponse',
  'TaskBundleResponse',
  'WsV2EventFrame',
  'WsV2PtyControlFrame',
  'DiffFilesResponse',
  'DiffFileResponse',
  'QuotaSamplesResponse',
  'PtySession',
  'SessionLandResponse',
  'SessionPushResponse',
  'SessionSandboxResponse',
  'V2ErrorResponse'
])

const VALID_JSON_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'object',
  'array'
])

const RFC3339_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

let cachedSchema = null

export function loadV2Schema({reload = false} = {}) {
  if (!cachedSchema || reload) {
    cachedSchema = JSON.parse(fs.readFileSync(V2_SCHEMA_PATH, 'utf8'))
  }
  return cachedSchema
}

export function readContractVersionFile() {
  return fs.readFileSync(V2_VERSION_PATH, 'utf8').trim()
}

export function parseContractVersion(version) {
  const match = String(version ?? '').trim().match(/^(\d+)\.(\d+)(?:\.(\d+))?$/)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    raw: match[0]
  }
}

export function isContractVersionCompatible(clientVersion, serverVersion = HUB_CONTRACT_VERSION) {
  const client = parseContractVersion(clientVersion)
  const server = parseContractVersion(serverVersion)
  if (!client || !server) return false
  return client.major === server.major
}

export function v2ErrorResponse(code, message, details = null) {
  const safeCode = typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(code.trim())
    ? code.trim()
    : 'internal_error'
  const safeMessage = typeof message === 'string' && message.trim()
    ? message.trim()
    : 'Unknown error'
  let normalizedDetails = null
  if (details !== undefined && details !== null) {
    if (typeof details === 'object' && !Array.isArray(details)) {
      normalizedDetails = details
    } else {
      normalizedDetails = {value: details}
    }
  }
  return {
    contract_version: HUB_CONTRACT_VERSION,
    ok: false,
    error: {
      code: safeCode,
      message: safeMessage,
      details: normalizedDetails
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function deepEqual(a, b) {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false
    }
    return true
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    if (keysA.length !== keysB.length) return false
    for (const key of keysA) {
      if (!Object.hasOwn(b, key) || !deepEqual(a[key], b[key])) return false
    }
    return true
  }
  return false
}

function matchesSingleType(value, expectedType) {
  switch (expectedType) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isPlainObject(value)
    default:
      return false
  }
}

function isValidRfc3339DateTime(value) {
  const m = RFC3339_DATE_TIME_RE.exec(value)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  if (month < 1 || month > 12) return false
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
  if (day < 1 || day > daysInMonth) return false
  if (hour > 23 || minute > 59 || second > 60) return false
  if (m[7]) {
    const tzHour = Number(m[8])
    const tzMin = Number(m[9])
    if (tzHour > 23 || tzMin > 59) return false
  }
  return true
}

function matchesFormat(value, format) {
  switch (format) {
    case 'date-time':
      return isValidRfc3339DateTime(value)
    case 'uuid':
      return UUID_RE.test(value)
    case 'ipv4':
      return IPV4_RE.test(value)
    case 'uri':
      try {
        // eslint-disable-next-line no-new
        new URL(value)
        return true
      } catch {
        return false
      }
    default:
      return true
  }
}

function resolveJsonPointer(rootSchema, ref) {
  if (typeof ref !== 'string') return {ok: false, error: `Invalid $ref value: ${String(ref)}`}
  if (ref === '#') return {ok: true, target: rootSchema}
  if (!ref.startsWith('#/')) {
    return {ok: false, error: `Unsupported external or non-pointer $ref: ${ref}`}
  }
  const parts = ref
    .slice(2)
    .split('/')
    .map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cur = rootSchema
  for (const part of parts) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, part)) {
      return {ok: false, error: `Unresolved $ref pointer: ${ref}`}
    }
    cur = cur[part]
  }
  return {ok: true, target: cur}
}

function validateNode(schema, value, rootSchema, instancePath, errors, activeRefs) {
  if (typeof schema === 'boolean') {
    if (!schema) {
      errors.push({path: instancePath, keyword: 'false', message: 'Value rejected by false schema'})
    }
    return
  }
  if (!isPlainObject(schema)) {
    errors.push({path: instancePath, keyword: 'schema', message: 'Schema node must be an object or boolean'})
    return
  }

  if (typeof schema.$ref === 'string') {
    const refKey = `${schema.$ref}@${instancePath}`
    if (!activeRefs.has(refKey)) {
      const resolved = resolveJsonPointer(rootSchema, schema.$ref)
      if (!resolved.ok) {
        errors.push({path: instancePath, keyword: '$ref', message: resolved.error})
        return
      }
      activeRefs.add(refKey)
      try {
        validateNode(resolved.target, value, rootSchema, instancePath, errors, activeRefs)
      } finally {
        activeRefs.delete(refKey)
      }
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type]
    const matched = allowedTypes.some(t => matchesSingleType(value, t))
    if (!matched) {
      const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
      errors.push({
        path: instancePath,
        keyword: 'type',
        message: `Expected type ${allowedTypes.join('|')}, got ${actual}`
      })
    }
  }

  if (Object.hasOwn(schema, 'const')) {
    if (!deepEqual(value, schema.const)) {
      errors.push({
        path: instancePath,
        keyword: 'const',
        message: `Expected constant ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`
      })
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some(candidate => deepEqual(value, candidate))) {
      errors.push({
        path: instancePath,
        keyword: 'enum',
        message: `Value ${JSON.stringify(value)} is not in enum [${schema.enum.map(v => JSON.stringify(v)).join(', ')}]`
      })
    }
  }

  if (typeof value === 'string') {
    const codePointLen = [...value].length
    if (typeof schema.minLength === 'number' && codePointLen < schema.minLength) {
      errors.push({
        path: instancePath,
        keyword: 'minLength',
        message: `String length ${codePointLen} is less than minLength ${schema.minLength}`
      })
    }
    if (typeof schema.maxLength === 'number' && codePointLen > schema.maxLength) {
      errors.push({
        path: instancePath,
        keyword: 'maxLength',
        message: `String length ${codePointLen} exceeds maxLength ${schema.maxLength}`
      })
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern)
      if (!re.test(value)) {
        errors.push({
          path: instancePath,
          keyword: 'pattern',
          message: `String ${JSON.stringify(value)} does not match pattern /${schema.pattern}/`
        })
      }
    }
    if (typeof schema.format === 'string' && !matchesFormat(value, schema.format)) {
      errors.push({
        path: instancePath,
        keyword: 'format',
        message: `String ${JSON.stringify(value)} does not match format "${schema.format}"`
      })
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({
        path: instancePath,
        keyword: 'minimum',
        message: `Number ${value} is less than minimum ${schema.minimum}`
      })
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({
        path: instancePath,
        keyword: 'maximum',
        message: `Number ${value} exceeds maximum ${schema.maximum}`
      })
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push({
        path: instancePath,
        keyword: 'exclusiveMinimum',
        message: `Number ${value} must be greater than ${schema.exclusiveMinimum}`
      })
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push({
        path: instancePath,
        keyword: 'exclusiveMaximum',
        message: `Number ${value} must be less than ${schema.exclusiveMaximum}`
      })
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push({
          path: instancePath,
          keyword: 'multipleOf',
          message: `Number ${value} is not a multiple of ${schema.multipleOf}`
        })
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({
        path: instancePath,
        keyword: 'minItems',
        message: `Array length ${value.length} is less than minItems ${schema.minItems}`
      })
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({
        path: instancePath,
        keyword: 'maxItems',
        message: `Array length ${value.length} exceeds maxItems ${schema.maxItems}`
      })
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push({
              path: `${instancePath}[${j}]`,
              keyword: 'uniqueItems',
              message: `Duplicate array item at index ${j} (matches index ${i})`
            })
            break
          }
        }
      }
    }
    let prefixLen = 0
    if (Array.isArray(schema.prefixItems)) {
      prefixLen = schema.prefixItems.length
      for (let i = 0; i < Math.min(value.length, prefixLen); i++) {
        validateNode(schema.prefixItems[i], value[i], rootSchema, `${instancePath}[${i}]`, errors, activeRefs)
      }
    }
    if (schema.items !== undefined) {
      for (let i = prefixLen; i < value.length; i++) {
        validateNode(schema.items, value[i], rootSchema, `${instancePath}[${i}]`, errors, activeRefs)
      }
    }
    if (schema.contains !== undefined) {
      const anyMatch = value.some((item, idx) => {
        const subErrors = []
        validateNode(schema.contains, item, rootSchema, `${instancePath}[${idx}]`, subErrors, new Set(activeRefs))
        return subErrors.length === 0
      })
      if (!anyMatch) {
        errors.push({
          path: instancePath,
          keyword: 'contains',
          message: 'Array does not contain any item matching "contains" schema'
        })
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push({
        path: instancePath,
        keyword: 'minProperties',
        message: `Object has ${keys.length} properties, fewer than minProperties ${schema.minProperties}`
      })
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      errors.push({
        path: instancePath,
        keyword: 'maxProperties',
        message: `Object has ${keys.length} properties, more than maxProperties ${schema.maxProperties}`
      })
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey)) {
          errors.push({
            path: `${instancePath}.${reqKey}`,
            keyword: 'required',
            message: `Missing required property "${reqKey}"`
          })
        }
      }
    }
    if (isPlainObject(schema.dependentRequired)) {
      for (const [triggerKey, depKeys] of Object.entries(schema.dependentRequired)) {
        if (Object.hasOwn(value, triggerKey) && Array.isArray(depKeys)) {
          for (const dep of depKeys) {
            if (!Object.hasOwn(value, dep)) {
              errors.push({
                path: `${instancePath}.${dep}`,
                keyword: 'dependentRequired',
                message: `Property "${dep}" is required when "${triggerKey}" is present`
              })
            }
          }
        }
      }
    }
    const props = isPlainObject(schema.properties) ? schema.properties : null
    const patternProps = isPlainObject(schema.patternProperties)
      ? Object.entries(schema.patternProperties).map(([pat, sub]) => [new RegExp(pat), sub])
      : []

    for (const key of keys) {
      const propPath = `${instancePath}.${key}`
      if (schema.propertyNames !== undefined) {
        validateNode(schema.propertyNames, key, rootSchema, propPath, errors, activeRefs)
      }
      let matchedProp = false
      if (props && Object.hasOwn(props, key)) {
        matchedProp = true
        validateNode(props[key], value[key], rootSchema, propPath, errors, activeRefs)
      }
      for (const [re, sub] of patternProps) {
        if (re.test(key)) {
          matchedProp = true
          validateNode(sub, value[key], rootSchema, propPath, errors, activeRefs)
        }
      }
      if (!matchedProp && schema.additionalProperties !== undefined) {
        if (schema.additionalProperties === false) {
          errors.push({
            path: propPath,
            keyword: 'additionalProperties',
            message: `Additional property "${key}" is not allowed`
          })
        } else if (schema.additionalProperties !== true) {
          validateNode(schema.additionalProperties, value[key], rootSchema, propPath, errors, activeRefs)
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateNode(sub, value, rootSchema, instancePath, errors, activeRefs)
    }
  }

  if (Array.isArray(schema.anyOf)) {
    let matched = false
    const branchErrors = []
    for (const sub of schema.anyOf) {
      const subErrs = []
      validateNode(sub, value, rootSchema, instancePath, subErrs, new Set(activeRefs))
      if (subErrs.length === 0) {
        matched = true
        break
      }
      branchErrors.push(subErrs)
    }
    if (!matched) {
      errors.push({
        path: instancePath,
        keyword: 'anyOf',
        message: `Value did not match any branch of anyOf (${branchErrors.map(e => e[0]?.message || 'mismatch').join('; ')})`
      })
    }
  }

  if (Array.isArray(schema.oneOf)) {
    let matchedCount = 0
    let bestBranchErrors = null
    for (const sub of schema.oneOf) {
      const subErrs = []
      validateNode(sub, value, rootSchema, instancePath, subErrs, new Set(activeRefs))
      if (subErrs.length === 0) {
        matchedCount++
      } else if (!bestBranchErrors || subErrs.length < bestBranchErrors.length) {
        bestBranchErrors = subErrs
      }
    }
    if (matchedCount !== 1) {
      const detail = matchedCount === 0 && bestBranchErrors?.length
        ? ` (closest branch: ${bestBranchErrors.slice(0, 3).map(e => `${e.path}: ${e.message}`).join('; ')})`
        : ''
      errors.push({
        path: instancePath,
        keyword: 'oneOf',
        message: `Expected value to match exactly 1 schema in oneOf, matched ${matchedCount}${detail}`
      })
    }
  }

  if (schema.not !== undefined) {
    const subErrs = []
    validateNode(schema.not, value, rootSchema, instancePath, subErrs, new Set(activeRefs))
    if (subErrs.length === 0) {
      errors.push({
        path: instancePath,
        keyword: 'not',
        message: 'Value must not match schema in "not"'
      })
    }
  }

  if (schema.if !== undefined) {
    const ifErrs = []
    validateNode(schema.if, value, rootSchema, instancePath, ifErrs, new Set(activeRefs))
    if (ifErrs.length === 0 && schema.then !== undefined) {
      validateNode(schema.then, value, rootSchema, instancePath, errors, activeRefs)
    } else if (ifErrs.length > 0 && schema.else !== undefined) {
      validateNode(schema.else, value, rootSchema, instancePath, errors, activeRefs)
    }
  }
}

export function validateValueAgainstSchema(schema, value, rootSchema = schema) {
  const errors = []
  validateNode(schema, value, rootSchema, '$', errors, new Set())
  return {
    ok: errors.length === 0,
    errors
  }
}

export function validateAgainstV2Schema(defName, value, {schema = loadV2Schema()} = {}) {
  if (typeof defName !== 'string' || !defName.trim()) {
    return {
      ok: false,
      errors: [{path: '$', keyword: '$ref', message: 'Definition name must be a non-empty string'}]
    }
  }
  const defs = schema?.$defs
  if (!isPlainObject(defs) || !Object.hasOwn(defs, defName)) {
    return {
      ok: false,
      errors: [{path: '$', keyword: '$ref', message: `Unknown v2 schema definition "${defName}"`}]
    }
  }
  return validateValueAgainstSchema(defs[defName], value, schema)
}

export function validateSchemaSyntax(schema = loadV2Schema()) {
  const errors = []
  if (!isPlainObject(schema)) {
    return {ok: false, errors: [{path: '$', message: 'Root schema must be a JSON object'}]}
  }
  if (schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') {
    errors.push({
      path: '$.$schema',
      message: `Expected Draft 2020-12 meta-schema URI, got ${JSON.stringify(schema.$schema)}`
    })
  }
  if (!isPlainObject(schema.$defs)) {
    errors.push({path: '$.$defs', message: 'Root schema must contain a "$defs" object'})
  }

  function walk(node, nodePath) {
    if (typeof node === 'boolean') return
    if (!isPlainObject(node)) {
      errors.push({path: nodePath, message: 'Schema node must be an object or boolean'})
      return
    }
    if (node.$ref !== undefined) {
      const res = resolveJsonPointer(schema, node.$ref)
      if (!res.ok) errors.push({path: `${nodePath}.$ref`, message: res.error})
    }
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type]
      if (types.length === 0) {
        errors.push({path: `${nodePath}.type`, message: 'type array must not be empty'})
      }
      for (const t of types) {
        if (!VALID_JSON_SCHEMA_TYPES.has(t)) {
          errors.push({path: `${nodePath}.type`, message: `Invalid JSON Schema type "${t}"`})
        }
      }
    }
    if (node.required !== undefined) {
      if (!Array.isArray(node.required) || !node.required.every(k => typeof k === 'string' && k.length > 0)) {
        errors.push({path: `${nodePath}.required`, message: 'required must be an array of non-empty strings'})
      } else if (new Set(node.required).size !== node.required.length) {
        errors.push({path: `${nodePath}.required`, message: 'required array contains duplicate property names'})
      }
    }
    if (node.enum !== undefined) {
      if (!Array.isArray(node.enum) || node.enum.length === 0) {
        errors.push({path: `${nodePath}.enum`, message: 'enum must be a non-empty array'})
      }
    }
    if (node.pattern !== undefined) {
      if (typeof node.pattern !== 'string') {
        errors.push({path: `${nodePath}.pattern`, message: 'pattern must be a string'})
      } else {
        try {
          // eslint-disable-next-line no-new
          new RegExp(node.pattern)
        } catch (err) {
          errors.push({path: `${nodePath}.pattern`, message: `Invalid regex pattern: ${err.message}`})
        }
      }
    }
    for (const kw of ['properties', 'patternProperties', '$defs']) {
      if (node[kw] !== undefined) {
        if (!isPlainObject(node[kw])) {
          errors.push({path: `${nodePath}.${kw}`, message: `${kw} must be an object`})
        } else {
          for (const [k, v] of Object.entries(node[kw])) {
            walk(v, `${nodePath}.${kw}.${k}`)
          }
        }
      }
    }
    for (const kw of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) {
      if (node[kw] !== undefined) {
        if (!Array.isArray(node[kw]) || node[kw].length === 0) {
          errors.push({path: `${nodePath}.${kw}`, message: `${kw} must be a non-empty array`})
        } else {
          node[kw].forEach((sub, idx) => walk(sub, `${nodePath}.${kw}[${idx}]`))
        }
      }
    }
    for (const kw of ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']) {
      if (node[kw] !== undefined) {
        walk(node[kw], `${nodePath}.${kw}`)
      }
    }
  }

  walk(schema, '$')
  return {ok: errors.length === 0, errors}
}
