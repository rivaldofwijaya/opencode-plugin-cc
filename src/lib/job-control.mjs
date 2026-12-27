import { randomBytes } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { addRef, ensureBroker, releaseRef } from './broker-lifecycle.mjs'
import { atomicWrite } from './fs.mjs'
import { joinReplies } from './server.mjs'
import { spawnDetached, terminate, isAlive, run, TERMINATE_GRACE_MS } from './process.mjs'
import { jobDir } from './state.mjs'
import { refsPath } from './broker-endpoint.mjs'
import {
  createJob,
  updateJob,
  readJob,
  appendEvent,
  writeResult,
  listJobs,
  rememberOpencodeSession,
} from './tracked-jobs.mjs'
import { readJson } from './state.mjs'

const RECONNECT_DELAYS_MS = [250, 500, 1000, 2000, 4000]
// A quiet stream is reopened after this long. That only ends the job when the
// server says the session is no longer running, so slow models are safe.
const STREAM_IDLE_TIMEOUT_MS = 120_000
// A positive finite integer OPENCODE_STREAM_IDLE_MS is a diagnostic/test
// override; every other value deliberately falls back to the safe default.
export function streamIdleTimeoutMs(env = process.env) {
  const configured = Number(env?.OPENCODE_STREAM_IDLE_MS)
  return Number.isFinite(configured) && Number.isInteger(configured) && configured > 0
    ? configured
    : STREAM_IDLE_TIMEOUT_MS
}
// A finished subagent wakes its parent within milliseconds.
const SUBAGENT_WAKE_MS = 1000
const CONNECT_WAIT_MS = 5000
const WORKER_HANDOFF_TIMEOUT_MS = 10_000
const WORKER_FLAG = '--opencode-job-worker'
const WORKER_MODULE = fileURLToPath(import.meta.url)
const TERMINAL_JOB_STATES = new Set(['done', 'failed', 'cancelled'])
const foregroundJobIds = new Set()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

class LazyJobPromise extends Promise {
  static get [Symbol.species]() {
    return Promise
  }

  constructor(start) {
    let trigger
    super((resolve, reject) => {
      let started = false
      trigger = () => {
        if (started) return
        started = true
        void Promise.resolve().then(start).then(resolve, reject)
      }
    })
    this.start = trigger
  }

  then(onFulfilled, onRejected) {
    this.start()
    return super.then(onFulfilled, onRejected)
  }
}

function errorText(error) {
  if (typeof error === 'string') return error
  const name = error?.name
  const message = error?.message
  if (name && message) return `${name}: ${message}`
  return message || name || String(error)
}

// How a finished execution maps onto a job state, or null while it runs.
export function classifyExecution(event) {
  if (event.type === 'session.execution.succeeded') return { state: 'done', error: null }
  if (event.type === 'session.execution.interrupted') {
    const reason = event.data?.reason ?? 'unknown'
    return reason === 'user'
      ? { state: 'cancelled', error: 'interrupted' }
      : { state: 'failed', error: `opencode stopped the run (${reason})` }
  }
  if (event.type === 'session.execution.failed') {
    const { type = '', message } = event.data?.error ?? {}
    const hint = /^provider\.(no-route|auth)/.test(type) ? '. Run /opencode:setup to check the model and its provider' : ''
    return { state: 'failed', error: `${message || type || 'unknown error'}${hint}` }
  }
  return null
}

export function createEventAccumulator(rootSessionID) {
  const texts = new Map()
  const steps = new Set()
  const tools = new Set()
  const tokens = { inputTokens: 0, outputTokens: 0 }

  const textParts = (messageID) => {
    if (!texts.has(messageID)) texts.set(messageID, new Map())
    return texts.get(messageID)
  }

  const apply = ({ type, data = {} }) => {
    const step = `${data.sessionID}/${data.assistantMessageID}`
    if (type === 'session.tool.called') tools.add(`${step}/${data.id}`)
    if (type === 'session.step.ended' && !steps.has(step)) {
      steps.add(step)
      tokens.inputTokens += data.tokens?.input ?? 0
      tokens.outputTokens += data.tokens?.output ?? 0
    }
    // A subagent's text reaches the user only through its parent's answer.
    if (rootSessionID && data.sessionID !== rootSessionID) return
    if (type === 'session.text.delta') {
      const parts = textParts(data.assistantMessageID)
      parts.set(data.ordinal, (parts.get(data.ordinal) ?? '') + (data.delta ?? ''))
    }
    if (type === 'session.text.ended') textParts(data.assistantMessageID).set(data.ordinal, data.text ?? '')
  }

  return {
    apply,
    resultText: () => joinReplies([...texts.values()].map((parts) => [...parts.values()].join(''))),
    counters: () => ({ steps: steps.size, tools: tools.size, ...tokens }),
  }
}

// Nobody is there to answer a question while a job runs.
export const TASK_PERMISSIONS = [{ action: 'question', resource: '*', effect: 'deny' }]

// provider/model, with opencode's own optional #variant suffix.
export function modelRef(model, variant) {
  if (!model) return undefined
  const [, providerID, id, suffix] = String(model).match(/^([^/]+)\/([^#]+)(?:#(.+))?$/) ?? []
  if (!providerID) throw new Error(`invalid model ${JSON.stringify(String(model))}; expected provider/model form`)
  const chosen = variant ?? suffix
  return { providerID, id, ...(chosen ? { variant: chosen } : {}) }
}

async function validWorkerCwd(cwd) {
  if (!cwd) return undefined
  try {
    return (await stat(cwd)).isDirectory() ? cwd : undefined
  } catch {
    return undefined
  }
}

async function failJob(jobId, error, env) {
  const current = await readJob(jobId, env)
  if (!current || current.state !== 'running') return current
  const next = await updateJob(jobId, {
    state: 'failed',
    endedAt: Date.now(),
    error: errorText(error),
  }, env)
  await writeResult(jobId, '', env).catch(() => {})
  return next
}

async function holdBrokerRef(ccSessionId, env, holderToken = randomBytes(24).toString('hex')) {
  await addRef(ccSessionId, env, holderToken)
  let releasePromise
  return async () => {
    releasePromise ??= releaseRef(ccSessionId, env, holderToken)
    await releasePromise
  }
}

async function processCommand(pid) {
  try {
    const result = await run('ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 1000 })
    if (result.code !== 0 || result.timedOut) return null
    return result.stdout.trim()
  } catch {
    return null
  }
}

async function ownedWorkerToken(job, env) {
  if (!job || !Number.isInteger(job.pid) || job.pid <= 0) return false
  const owner = await readJson(join(jobDir(job.id, env), 'worker-owner.json'), null)
  if (!owner
    || owner.jobId !== job.id
    || owner.pid !== job.pid
    || typeof owner.workerToken !== 'string'
    || !owner.workerToken) return false
  if (!isAlive(owner.pid)) return false
  const command = await processCommand(owner.pid)
  if (!command
    || !command.includes(WORKER_FLAG)
    || !command.includes(job.id)
    || !command.includes(owner.workerToken)) return false
  return owner.workerToken
}

async function terminateWorkerAndRelease(ccSessionId, workerPid, workerToken, env, graceMs) {
  try {
    await terminate(workerPid, { graceMs })
  } finally {
    // A killed worker may never run its finally; release its exact token here.
    // releaseRef is idempotent when the worker released it before termination.
    await releaseRef(ccSessionId, env, workerToken)
  }
}

async function writeWorkerOwner(jobId, pid, workerToken, env) {
  await atomicWrite(
    join(jobDir(jobId, env), 'worker-owner.json'),
    JSON.stringify({ jobId, pid, workerToken, startedAt: Date.now() }) + '\n',
    { mode: 0o600 },
  )
}

function beginExecution({ broker, jobId, sessionID, prompt, env, releaseBrokerRef }) {
  const { client } = broker
  let controller = null
  let terminal = null
  let persistence = Promise.resolve()
  let persistenceError = null
  let promptID = null
  let promptedAt = 0
  let missedEvents = false
  let attempt = 0
  let settleTimer = null
  const accumulator = createEventAccumulator(sessionID)
  // The job's own session plus any subagent sessions opencode starts for it.
  const family = new Set([sessionID])
  const runningChildren = new Set()
  let rootFinished = false
  const idleTimeoutMs = streamIdleTimeoutMs(env)
  let resolveConnected
  const connected = new Promise((resolve) => { resolveConnected = resolve })

  const settle = (result) => {
    if (terminal) return
    clearTimeout(settleTimer)
    terminal = result
    controller?.abort()
  }

  const fail = (error) => {
    settle({ state: 'failed', error })
    void client.abort(sessionID).catch(() => {})
  }

  // Subagents run in the background: the session can succeed while one is still
  // working, and is woken again with its result. The job is over only once the
  // session has finished, no subagent runs, and nothing wakes it.
  const settleWhenQuiet = () => {
    clearTimeout(settleTimer)
    if (!rootFinished || runningChildren.size) return
    if (family.size === 1) settle({ state: 'done', error: null })
    else settleTimer = setTimeout(() => settle({ state: 'done', error: null }), SUBAGENT_WAKE_MS)
  }

  const track = (event, owner) => {
    const isRoot = owner === sessionID
    if (event.type === 'permission.asked') {
      void client.replyPermission(owner, event.data.id, {
        decision: 'reject',
        message: 'This run is unattended, so nobody can approve this. Continue without it.',
      }).catch((error) => fail(`could not answer a permission request: ${errorText(error)}`))
    }
    if (event.type === 'form.created') {
      fail('opencode asked for input, which an unattended run cannot give')
    }
    if (event.type === 'session.execution.started') {
      clearTimeout(settleTimer)
      if (isRoot) rootFinished = false
      else runningChildren.add(owner)
    }
    const outcome = classifyExecution(event)
    if (!outcome) return
    if (!isRoot) runningChildren.delete(owner)
    else if (outcome.state === 'done') rootFinished = true
    else {
      settle(outcome)
      void client.abort(sessionID).catch(() => {})
      return
    }
    settleWhenQuiet()
  }

  // After a gap in the stream, ask the server where things stand.
  const resync = async () => {
    missedEvents = true
    const [active, tree] = [await client.activeSessions(), await client.sessionTree(sessionID)]
    for (const id of tree) family.add(id)
    runningChildren.clear()
    for (const id of tree) if (id !== sessionID && active.has(id)) runningChildren.add(id)
    if (active.has(sessionID) || runningChildren.size) attempt = 0
    rootFinished = false
    if (active.has(sessionID)) return
    const { outcome, time } = await client.session(sessionID)
    // A resumed session still carries the outcome of its previous run.
    if (!(time?.idle >= promptedAt)) return
    if (outcome === 'failed') settle({ state: 'failed', error: 'the opencode run failed while the event stream was down' })
    if (outcome === 'interrupted') settle({ state: 'cancelled', error: 'interrupted' })
    if (outcome === 'succeeded') {
      rootFinished = true
      settleWhenQuiet()
    }
  }

  const consume = (async () => {
    for (; attempt <= RECONNECT_DELAYS_MS.length; attempt += 1) {
      const currentController = new AbortController()
      controller = currentController
      let idleTimer = setTimeout(() => currentController.abort(), idleTimeoutMs)
      let lostError = null
      const refreshIdleTimer = () => {
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => currentController.abort(), idleTimeoutMs)
      }

      try {
        await client.events({
          signal: currentController.signal,
          onEvent: (event) => {
            if (event.type === 'server.connected') {
              refreshIdleTimer()
              resolveConnected()
              if (promptID) void resync().catch(() => currentController.abort())
              return
            }
            const data = event.data ?? {}
            if (event.type === 'session.created' && family.has(data.parentID)) family.add(data.sessionID)
            const owner = data.sessionID ?? data.form?.sessionID
            if (!family.has(owner)) return
            refreshIdleTimer()

            persistence = persistence.then(async () => {
              await appendEvent(jobId, event, env)
              accumulator.apply(event)
            }).catch((error) => {
              persistenceError = error
              settle({ state: 'failed', error: errorText(error) })
            })
            track(event, owner)
          },
        })
      } catch (error) {
        lostError = error
      } finally {
        clearTimeout(idleTimer)
      }

      if (terminal || persistenceError) break
      if (attempt >= RECONNECT_DELAYS_MS.length) {
        settle({
          state: 'failed',
          error: lostError
            ? `event stream lost: ${errorText(lostError)}`
            : 'event stream ended before a terminal event',
        })
        break
      }
      await sleep(RECONNECT_DELAYS_MS[attempt])
    }

    try {
      await persistence
      let text = accumulator.resultText()
      if (missedEvents) {
        text = await client.assistantTextAfter(sessionID, promptID).catch(() => text) || text
      }
      const latest = await readJob(jobId, env)
      const state = latest?.state === 'cancelled' ? 'cancelled' : terminal.state
      await writeResult(jobId, text, env)
      await releaseBrokerRef?.()
      return updateJob(jobId, {
        state,
        endedAt: Date.now(),
        error: state === 'done' ? null : (latest?.state === 'cancelled' ? latest.error : terminal.error),
        counters: accumulator.counters(),
      }, env)
    } catch (error) {
      await releaseBrokerRef?.()
      throw error
    }
  })()

  const promptStarted = (async () => {
    const giveUp = setTimeout(resolveConnected, CONNECT_WAIT_MS)
    await connected
    clearTimeout(giveUp)
    if (terminal) return
    try {
      const queued = await client.prompt(sessionID, { text: prompt })
      promptedAt = queued.time?.created ?? 0
      promptID = queued.id
    } catch (error) {
      settle({ state: 'failed', error: `could not send the prompt to the opencode server: ${errorText(error)}` })
    }
  })()

  return { promptStarted, done: consume, cancel: () => settle({ state: 'cancelled', error: 'interrupted' }) }
}

// The model, agent and permissions belong to the session, so a resumed one is
// brought in line before it is prompted again.
async function openSession(client, { resumeSessionID, title, cwd, agent, model, variant, permissions }) {
  if (!resumeSessionID) {
    const selected = modelRef(model, variant)
    return (await client.createSession({
      title,
      permissions,
      ...(cwd ? { location: { directory: cwd } } : {}),
      ...(agent ? { agent } : {}),
      ...(selected ? { model: selected } : {}),
    })).id
  }
  const session = await client.session(resumeSessionID)
  const selected = model
    ? modelRef(model, variant)
    : (variant && session.model ? { ...session.model, variant } : undefined)
  await client.updateSession(resumeSessionID, { permissions })
  if (agent) await client.selectAgent(resumeSessionID, agent)
  if (selected) await client.selectModel(resumeSessionID, selected)
  return resumeSessionID
}

async function writeWorkerRequest(jobId, request, env) {
  await atomicWrite(
    join(jobDir(jobId, env), 'worker.json'),
    JSON.stringify(request, null, 2) + '\n',
    { mode: 0o600 },
  )
}

async function waitForWorkerRef(jobId, ccSessionId, workerToken, workerPid, env) {
  const deadline = Date.now() + WORKER_HANDOFF_TIMEOUT_MS
  while (Date.now() < deadline) {
    const refs = await readJson(refsPath(env), {})
    const holder = refs?.[ccSessionId]?.[workerToken]
    const owner = await readJson(join(jobDir(jobId, env), 'worker-owner.json'), null)
    if (holder?.pid === workerPid && owner?.pid === workerPid && owner.workerToken === workerToken) {
      return holder
    }
    if (!isAlive(workerPid)) {
      const job = await readJob(jobId, env)
      if (TERMINAL_JOB_STATES.has(job?.state)) return job
      throw new Error(`opencode job worker died without recording a result`)
    }
    await sleep(25)
  }
  const finalJob = await readJob(jobId, env)
  if (TERMINAL_JOB_STATES.has(finalJob?.state)) return finalJob
  if (!isAlive(workerPid)) throw new Error(`opencode job worker died without recording a result`)
  throw new Error(`timed out waiting for opencode job worker to acquire broker ref`)
}

async function spawnWorker(jobId, cwd, env, workerToken, onError) {
  const directory = jobDir(jobId, env)
  const stdout = await open(join(directory, 'worker.stdout.log'), 'a')
  let stderr
  try {
    stderr = await open(join(directory, 'worker.stderr.log'), 'a')
    const child = spawnDetached(process.execPath, [WORKER_MODULE, WORKER_FLAG, jobId, workerToken], {
      cwd: await validWorkerCwd(cwd),
      env,
      stdio: ['ignore', stdout.fd, stderr.fd],
    })
    child.once('error', (error) => { void onError(error) })
    return child
  } finally {
    await stderr?.close()
    await stdout.close()
  }
}

async function waitForJob(jobId, env) {
  while (true) {
    const job = await readJob(jobId, env)
    if (!job) throw new Error(`unknown job: ${jobId}`)
    if (job.state !== 'running') return job
    await sleep(50)
  }
}

export async function startJob({
  ccSessionId,
  verb,
  prompt,
  agent,
  model,
  variant,
  cwd,
  permissions = TASK_PERMISSIONS,
  resumeSessionID,
  meta,
  background = true,
  onBrokerRefAcquired,
  env = process.env,
}) {
  const job = await createJob({
    ccSessionId,
    verb,
    cwd,
    background,
    meta: { agent, model, variant, ...(meta ?? {}) },
  }, env)
  if (!background) foregroundJobIds.add(job.id)

  let releaseBrokerRef
  let workerOwnsRef = false
  let executionOwnsRef = false
  let launcherRefReleased = false
  const releaseLauncherRef = async () => {
    if (launcherRefReleased) return
    await releaseBrokerRef?.()
    launcherRefReleased = true
  }
  try {
    releaseBrokerRef = await holdBrokerRef(ccSessionId, env)
    onBrokerRefAcquired?.(releaseBrokerRef)
    const broker = await ensureBroker({ env })
    const sessionID = await openSession(broker.client, {
      resumeSessionID, title: `claude-code ${verb}`, cwd, agent, model, variant, permissions,
    })
    await updateJob(job.id, { sessionID }, env)
    await rememberOpencodeSession(ccSessionId, sessionID, env)

    if (background) {
      const workerToken = randomBytes(24).toString('hex')
      await writeWorkerRequest(job.id, { sessionID, workerToken, prompt }, env)
      let worker
      try {
        worker = await spawnWorker(job.id, cwd, env, workerToken, async (error) => {
          await failJob(job.id, error, env)
          if (!workerOwnsRef) await releaseLauncherRef()
        })
        await waitForWorkerRef(job.id, ccSessionId, workerToken, worker.pid, env)
        workerOwnsRef = true
        await releaseLauncherRef()
      } catch (error) {
        if (worker?.pid && !workerOwnsRef) {
          await terminateWorkerAndRelease(ccSessionId, worker.pid, workerToken, env, 1000)
        }
        throw error
      }
      return {
        jobId: job.id,
        sessionID,
        done: new LazyJobPromise(() => waitForJob(job.id, env)),
        release: () => releaseBrokerRef?.(),
      }
    }

    const execution = beginExecution({
      broker, jobId: job.id, sessionID, prompt, env, releaseBrokerRef,
    })
    executionOwnsRef = true
    void execution.done.then(
      () => foregroundJobIds.delete(job.id),
      () => foregroundJobIds.delete(job.id),
    )
    await execution.promptStarted
    return { jobId: job.id, sessionID, done: execution.done, release: () => releaseBrokerRef?.() }
  } catch (error) {
    foregroundJobIds.delete(job.id)
    if (!executionOwnsRef && (!workerOwnsRef || !launcherRefReleased)) await releaseLauncherRef()
    await failJob(job.id, error, env)
    throw error
  }
}

export async function runForeground(opts) {
  const { done } = await startJob({ ...opts, background: false })
  return done
}

export async function cancelJob(jobId, env = process.env, { ensureBrokerFn = ensureBroker } = {}) {
  const job = await readJob(jobId, env)
  if (!job) return 'unknown'
  // A record already marked cancelled can still have a live worker behind it.
  if (job.state !== 'running' && job.state !== 'cancelled') return 'already-finished'

  if (job.state === 'running') await updateJob(jobId, { state: 'cancelled', endedAt: Date.now() }, env)
  const workerToken = await ownedWorkerToken(job, env)
  if (job.state === 'cancelled' && !workerToken) return 'already-finished'
  // Foreground ownership is proven by this process's in-memory start registry.
  // Background jobs need the worker-owner record, a live PID, and a matching command line.
  // If neither proof is available, durable cancellation remains authoritative
  // and no broker session is signalled because it may belong to another job.
  const ownsExecution = foregroundJobIds.has(job.id) || Boolean(workerToken)
  if (job.sessionID && ownsExecution) {
    try {
      const broker = await ensureBrokerFn({ env })
      await broker.client.abort(job.sessionID)
    } catch {
      // The durable cancellation record is authoritative if the broker is gone.
    }
  }
  if (job.pid && job.pid !== process.pid && workerToken) {
    await terminateWorkerAndRelease(job.ccSessionId, job.pid, workerToken, env, TERMINATE_GRACE_MS)
  }
  return 'cancelled'
}

export async function cancelAll(ccSessionId, env = process.env) {
  const cancelled = []
  for (const job of await listJobs(ccSessionId, env)) {
    if (await cancelJob(job.id, env) === 'cancelled') cancelled.push(job.id)
  }
  return cancelled
}

async function runWorker(jobId, env, workerToken) {
  let releaseBrokerRef
  let executionOwnsRef = false
  let execution
  let terminationRequested = false
  const onSigterm = () => {
    terminationRequested = true
    execution?.cancel()
  }
  process.once('SIGTERM', onSigterm)

  try {
    const current = await readJob(jobId, env)
    if (!current) return current

    const request = await readJson(join(jobDir(jobId, env), 'worker.json'), null)
    if (!request || request.workerToken !== workerToken) {
      throw new Error(`missing or invalid worker request for ${jobId}`)
    }
    releaseBrokerRef = await holdBrokerRef(current.ccSessionId, env, request.workerToken)
    if (current.state !== 'running') return current
    await writeWorkerOwner(jobId, process.pid, workerToken, env)
    await updateJob(jobId, { pid: process.pid }, env)
    const claimed = await readJob(jobId, env)
    if (!claimed || claimed.state !== 'running') return claimed

    const broker = await ensureBroker({ env })
    execution = beginExecution({
      broker,
      jobId,
      sessionID: request.sessionID,
      prompt: request.prompt,
      env,
      releaseBrokerRef,
    })
    executionOwnsRef = true
    if (terminationRequested) execution.cancel()
    await execution.promptStarted
    return execution.done
  } catch (error) {
    await failJob(jobId, error, env)
    throw error
  } finally {
    process.removeListener('SIGTERM', onSigterm)
    if (!executionOwnsRef) await releaseBrokerRef?.()
  }
}

if (process.argv[2] === WORKER_FLAG && process.argv[3]) {
  try {
    await runWorker(process.argv[3], process.env, process.argv[4])
  } catch (error) {
    await failJob(process.argv[3], error, process.env).catch(() => {})
    console.error(error.stack || error)
    process.exitCode = 1
  }
}
