import { randomUUID } from 'node:crypto'
import { resolveBinary, binaryVersion, isSupported, meetsFloor, MIN_VERSION, UNSUPPORTED_FROM } from './opencode.mjs'
import { envProviderHints } from './credentials.mjs'
import { resolveDefaultModel } from './config.mjs'
import { ensureBroker, addRef, releaseRef } from './broker-lifecycle.mjs'
import { baseUrlFor, readEndpoint } from './broker-endpoint.mjs'
import { isAlive } from './process.mjs'
import { OpencodeClient } from './server.mjs'

export const REVIEW_AGENT = 'general'

// opencode answers with empty lists until it has loaded a project's config.
const CATALOG_WAIT_MS = 8000
const CATALOG_SETTLED_MS = 2000

export class CompanionError extends Error {
  constructor(message, exitCode = 1) {
    super(message)
    this.name = 'CompanionError'
    this.exitCode = exitCode
  }
}

function initialReport() {
  const notChecked = 'not checked'
  return {
    ok: false,
    gaps: [],
    binary: { ok: false, path: null, source: null, error: null, detail: notChecked },
    version: { ok: false, value: null, floor: MIN_VERSION, unsupportedFrom: UNSUPPORTED_FROM, detail: notChecked },
    auth: { ok: false, providers: [], envHints: [], detail: notChecked },
    model: { ok: false, value: null, source: null, path: null, detail: notChecked },
    server: { ok: false, detail: notChecked, broker: brokerReport('not checked') },
  }
}

function finish(report) {
  report.ok = report.gaps.length === 0
  return report
}

async function inspectBroker(env) {
  let endpoint
  try {
    endpoint = await readEndpoint(env)
  } catch (error) {
    return { state: 'unknown', detail: `could not inspect the broker endpoint: ${error.message}` }
  }

  if (!endpoint || !Number.isInteger(endpoint.pid) || !Number.isInteger(endpoint.port)) {
    return { state: 'absent', endpoint: null }
  }

  let alive
  try {
    alive = isAlive(endpoint.pid)
  } catch (error) {
    return {
      state: 'unknown',
      endpoint,
      baseUrl: baseUrlFor(endpoint),
      detail: `could not inspect broker process ${endpoint.pid}: ${error.message}`,
    }
  }
  if (!alive) return { state: 'absent', endpoint }

  const baseUrl = baseUrlFor(endpoint)
  const client = new OpencodeClient(baseUrl, { password: endpoint.password })
  if (await client.health({ timeoutMs: 2000 })) return { state: 'running', endpoint, baseUrl }
  return {
    state: 'uncertain',
    endpoint,
    baseUrl,
    detail: `process ${endpoint.pid} owns the recorded broker endpoint but did not answer a health check`,
  }
}

function brokerLocation(broker, observed) {
  return broker?.baseUrl || observed?.baseUrl || 'the recorded broker endpoint'
}

function brokerReport(observation, location) {
  return {
    disposition: 'session refcounted',
    observation,
    refcount: 'not attempted',
    shutdown: 'not attempted',
    ...(location ? { location } : {}),
  }
}

const bareModel = (model) => model?.split('#', 1)[0]

async function readCatalog({ broker, cwd, reviewAgent, model }) {
  const client = broker.client ?? new OpencodeClient(broker.baseUrl, { password: broker.password })
  const wanted = bareModel(model)
  const deadline = Date.now() + CATALOG_WAIT_MS
  let previous = ''
  let changedAt = Date.now()
  while (true) {
    const [agents, providers, models] = (await Promise.all([
      client.agents(cwd), client.providers(cwd), client.models(cwd),
    ])).map((entries) => Array.isArray(entries) ? entries : [])
    const catalog = {
      agents: agents.map((agent) => agent.id),
      providers: providers.filter((provider) => provider.activation !== 'disabled').map((provider) => provider.id),
      models: models.filter((entry) => entry.enabled !== false).map((entry) => `${entry.providerID}/${entry.id}`),
    }
    const complete = catalog.agents.includes(reviewAgent)
      && (wanted ? catalog.models.includes(wanted) : catalog.providers.length > 0)
    const current = JSON.stringify(catalog)
    if (current !== previous) changedAt = Date.now()
    previous = current
    const settled = catalog.providers.length > 0 && Date.now() - changedAt >= CATALOG_SETTLED_MS
    if (complete || settled || Date.now() >= deadline) return catalog
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

// opencode lists a provider only once it can use it: a login, a key in the
// environment, its own config entry, or the free models that need neither.
function checkProvider(report, { providers, models }) {
  const model = bareModel(report.model.value)
  const provider = model?.split('/', 1)[0]
  const ok = provider ? providers.includes(provider) : providers.length > 0
  report.auth = {
    ...report.auth,
    ok,
    providers,
    detail: ok
      ? (provider ? `${provider} is ready to use` : `${providers.length} provider${providers.length === 1 ? '' : 's'} ready to use`)
      : (provider ? `opencode has no usable ${provider} provider` : 'no usable provider'),
  }
  if (!ok) {
    addGap(report, `${report.auth.detail}; its credentials or config entry are missing`)
  } else if (model && !models.includes(model)) {
    report.model.ok = false
    report.model.detail = `${provider} does not offer ${model}`
    addGap(report, `the default model ${model} is not offered by ${provider}`)
  }
}

function addGap(report, gap) {
  if (!report.gaps.includes(gap)) report.gaps.push(gap)
}

function referenceSummary(remaining) {
  const plural = remaining !== 1
  return `${remaining} other session reference${plural ? 's' : ''} ${plural ? 'remain' : 'remains'}`
}

function recordRelease(report, outcome, location) {
  report.server.broker.refcount = outcome

  if (!outcome || typeof outcome !== 'object'
    || typeof outcome.released !== 'boolean'
    || !Number.isInteger(outcome.remaining) || outcome.remaining < 0
    || typeof outcome.shutdown !== 'boolean') {
    const detail = `doctor's broker reference release returned an invalid result at ${location}; the server may still be running there`
    report.server.ok = false
    report.server.broker.shutdown = { ok: false, detail }
    report.server.detail += `; ${detail}`
    addGap(report, detail)
    return
  }

  if (outcome.released === false) {
    const detail = `doctor's broker reference was not released at ${location}; the server may still be running there`
    report.server.ok = false
    report.server.broker.shutdown = { ok: false, detail }
    report.server.detail += `; ${detail}`
    addGap(report, detail)
    return
  }

  if (outcome.shutdown) {
    report.server.broker.shutdown = 'completed (doctor released the last broker reference)'
    report.server.detail += '; doctor released its broker reference and stopped the broker'
    return
  }

  if (outcome.detail) {
    const detail = `${outcome.detail} at ${location}`
    report.server.ok = false
    report.server.broker.shutdown = { ok: false, detail }
    report.server.detail += `; ${detail}`
    addGap(report, detail)
    return
  }

  report.server.broker.shutdown = `not attempted (${referenceSummary(outcome.remaining)})`
  report.server.detail += `; doctor released its broker reference; the broker remains running because ${referenceSummary(outcome.remaining)}`
}

export async function runDoctor({
  env = process.env,
  cwd = process.cwd(),
  checkServer = true,
  ensureBrokerFn = ensureBroker,
  addRefFn = addRef,
  releaseRefFn = releaseRef,
  readCatalogFn = readCatalog,
  reviewAgent = REVIEW_AGENT,
  inspectBrokerFn = inspectBroker,
  envProviderHintsFn = envProviderHints,
  resolveDefaultModelFn = resolveDefaultModel,
} = {}) {
  const report = initialReport()

  try {
    try {
      const bin = await resolveBinary({ env })
      report.binary = {
        ok: true,
        path: bin.path,
        source: bin.source,
        error: null,
        detail: `found ${bin.path} via ${bin.source}`,
      }
    } catch (error) {
      report.binary.error = errorMessage(error)
      report.binary.detail = errorMessage(error)
      addGap(report, 'the opencode binary was not found')
      return finish(report)
    }

    try {
      const value = await binaryVersion(report.binary.path, { env })
      const ok = isSupported(value)
      const problem = meetsFloor(value)
        ? `is not supported yet; this plugin needs an opencode release from ${MIN_VERSION} up to, but not including, ${UNSUPPORTED_FROM} (OPENCODE_BIN can point at one)`
        : `is older than the required ${MIN_VERSION}`
      report.version = {
        ...report.version,
        ok,
        value,
        detail: ok ? `meets the required ${MIN_VERSION}` : `opencode ${value} ${problem}`,
      }
      if (!ok) addGap(report, report.version.detail)
    } catch (error) {
      report.version.detail = errorMessage(error)
      addGap(report, `could not read the opencode version: ${errorMessage(error)}`)
      return finish(report)
    }

    // Only a running server knows which providers work, so null, not a gap.
    report.auth = { ...report.auth, ok: null, envHints: await envProviderHintsFn(env), detail: 'checked only with the server' }

    try {
      const model = await resolveDefaultModelFn({ env, cwd })
      if (model) {
        report.model = {
          ok: true,
          value: model.model,
          source: model.source,
          path: model.path,
          detail: `configured in ${model.source} config`,
        }
      } else {
        report.model.detail = 'no default model configured'
        addGap(report, 'no default model is configured')
      }
    } catch (error) {
      report.model.detail = `could not resolve the default model: ${errorMessage(error)}`
      addGap(report, `could not resolve the default model: ${errorMessage(error)}`)
      return finish(report)
    }

    // An unsupported server cannot pass; starting one only costs a timeout.
    if (checkServer && report.version.ok) {
      let observed
      let broker
      let referenceHeld = false
      let probeFailed = false
      const doctorIdentity = `doctor:${process.pid}:${randomUUID()}`

      try {
        // Doctor participates in the session refcount, which is R12.2's
        // permitted alternative to guessing whether it owns the broker.
        await addRefFn(doctorIdentity, env)
        referenceHeld = true
        observed = await inspectBrokerFn(env)
        broker = await ensureBrokerFn({ env })
        const location = brokerLocation(broker, observed)
        const observation = observed?.state ?? 'not observed'
        const observationDetail = observed?.detail ? ` (${observed.detail})` : ''
        const catalog = await readCatalogFn({ broker, cwd, reviewAgent, model: report.model.value })
        checkProvider(report, catalog)
        const availableAgents = catalog.agents
        const reviewAgentAvailable = availableAgents.includes(reviewAgent)
        report.server = {
          ok: reviewAgentAvailable,
          detail: reviewAgentAvailable
            ? `reachable at ${location}; broker observation was ${observation}${observationDetail}; review agent ${reviewAgent} is available`
            : `reachable at ${location}, but configured review agent ${reviewAgent} is absent; server offers: ${availableAgents.join(', ') || '(none)'}`,
          broker: brokerReport(observation, location),
          reviewAgent: {
            configured: reviewAgent,
            available: availableAgents,
            ok: reviewAgentAvailable,
            detail: reviewAgentAvailable
              ? `${reviewAgent} is available`
              : `${reviewAgent} is absent; available agents: ${availableAgents.join(', ') || '(none)'}`,
          },
        }
        if (!reviewAgentAvailable) {
          addGap(
            report,
            `configured review agent ${reviewAgent} is absent on the opencode server; available agents: ${availableAgents.join(', ') || '(none)'}`,
          )
        }
      } catch (error) {
        probeFailed = referenceHeld
        const location = brokerLocation(broker, observed)
        const observation = observed?.state ?? (referenceHeld ? 'probe failed' : 'reference not acquired')
        const detail = errorMessage(error)
        report.server = {
          ok: false,
          detail,
          broker: brokerReport(observation, location),
        }
        addGap(report, `the opencode server would not start: ${detail}`)
      } finally {
        const location = brokerLocation(broker, observed)
        // If addRef failed, no reference was taken, so there is nothing to release.
        if (referenceHeld) {
          try {
            const outcome = await releaseRefFn(doctorIdentity, env)
            recordRelease(report, outcome, location)
          } catch (error) {
            const detail = `could not release doctor's broker reference at ${location}: ${errorMessage(error)}; the server may still be running there`
            report.server.ok = false
            report.server.broker.refcount = { ok: false, detail }
            report.server.broker.shutdown = { ok: false, detail }
            report.server.detail += `; ${detail}`
            addGap(report, detail)
          }
        }

        if (probeFailed && !broker) {
          try {
            const after = await inspectBrokerFn(env)
            if (after.state !== 'absent') {
              const afterLocation = brokerLocation(null, after)
              const detail = `the broker may still be running at ${afterLocation} after the failed probe`
              report.server.detail += `; ${detail}`
              report.server.broker.observation = after.state
              report.server.broker.location = afterLocation
              addGap(report, detail)
            }
          } catch (error) {
            const detail = `could not re-inspect the broker at ${location} after the failed probe: ${errorMessage(error)}; it may still be running there`
            report.server.ok = false
            report.server.detail += `; ${detail}`
            report.server.broker.shutdown = { ok: false, detail }
            addGap(report, detail)
          }
        }
      }
    }

    return finish(report)
  } catch (error) {
    // Every doctor path is a report, including an unexpected pre-server
    // helper exception. The CLI can then render the gap instead of crashing.
    const detail = `doctor could not complete all checks: ${errorMessage(error)}`
    addGap(report, detail)
    return finish(report)
  }
}

export function requireReady(report, { need = ['binary', 'version', 'auth', 'model'] } = {}) {
  for (const key of need) {
    if (report[key]?.ok || (key === 'auth' && report.auth?.ok === null)) continue
    const gap = report.gaps[0] ?? `the ${key} check did not pass`
    throw new CompanionError(`opencode is not ready: ${gap}. Run /opencode:setup.`)
  }
}
