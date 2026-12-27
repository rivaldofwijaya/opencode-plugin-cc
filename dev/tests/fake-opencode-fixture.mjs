#!/usr/bin/env node
import { createServer } from 'node:http'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const fault = process.env.FAKE_OPENCODE_FAULT || ''
const version = process.env.FAKE_OPENCODE_VERSION || '2.6.7'
const ASSISTANT_MESSAGE_ID = 'msg_fake_1'
const FINDINGS = '{"findings":[{"file":"src/a.js","line":10,"severity":"high","confidence":"high","body":"Null deref."}]}'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// opencode 2 events, as /api/event sends them. sessionID and
// assistantMessageID are filled in on replay.
const DEFAULT_SCRIPT = [
  { type: 'session.execution.started', data: {} },
  { type: 'session.step.started', data: {} },
  { type: 'session.reasoning.delta', data: { ordinal: 0, delta: 'checking the changed file' } },
  { type: 'session.reasoning.ended', data: { ordinal: 0, text: 'checking the changed file' } },
  { type: 'session.text.started', data: { ordinal: 1 } },
  { type: 'session.text.delta', data: { ordinal: 1, delta: FINDINGS.slice(0, 13) } },
  { type: 'session.text.delta', data: { ordinal: 1, delta: FINDINGS.slice(13, -2) } },
  { type: 'session.text.delta', data: { ordinal: 1, delta: FINDINGS.slice(-2) } },
  { type: 'session.text.ended', data: { ordinal: 1, text: FINDINGS } },
  { type: 'session.step.ended', data: { finish: 'stop', tokens: { input: 12, output: 8, reasoning: 3 } } },
  { type: 'session.execution.succeeded', data: {} },
]

function loadScript() {
  const path = process.env.FAKE_OPENCODE_SCRIPT
  if (!path) return DEFAULT_SCRIPT
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

function flag(name, fallback) {
  const inline = argv.find((argument) => argument.startsWith(`${name}=`))
  if (inline !== undefined) return inline.slice(name.length + 1)
  const index = argv.indexOf(name)
  return index !== -1 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

const list = (value) => value.split(',').map((entry) => entry.trim()).filter(Boolean)

const providerNames = () => list(process.env.FAKE_OPENCODE_PROVIDERS ?? 'openrouter,fake')

// An unset list offers whatever model the sandbox configured.
const anyModel = process.env.FAKE_OPENCODE_MODELS === undefined

function agentNames() {
  const configured = process.env.FAKE_OPENCODE_AGENTS
  return (configured === undefined ? 'build,explore,general,plan' : configured)
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
}

function configuredModel() {
  const base = process.env.XDG_CONFIG_HOME || join(process.env.HOME || '', '.config')
  for (const path of [
    ...['opencode.json', 'opencode.jsonc'].map((name) => join(process.env.HOME || '', name)),
    ...['opencode.json', 'opencode.jsonc'].map((name) => join(base, 'opencode', name)),
  ]) {
    try {
      const { model } = JSON.parse(readFileSync(path, 'utf8'))
      if (model) return [model]
    } catch { /* absent or not plain JSON */ }
  }
  return []
}

async function readBody(req) {
  let text = ''
  for await (const chunk of req) text += chunk
  return text ? JSON.parse(text) : {}
}

function recordRequest(request) {
  const path = process.env.FAKE_OPENCODE_REQUEST_LOG
  if (!path) return
  try {
    appendFileSync(path, JSON.stringify(request) + '\n')
  } catch {
    // The opt-in test affordance must not change fixture behavior.
  }
}

if (fault === 'missing-binary') process.exit(127)
if (fault === 'nonzero-exit') {
  process.stderr.write('fake opencode failed\n')
  process.exit(3)
}
if (fault === 'partial-then-fail') {
  const partial = (process.env.FAKE_OPENCODE_MODELS || 'stale/model').split(',')[0].trim()
  process.stdout.write(partial)
  process.stderr.write('fake opencode failed\n')
  process.exit(3)
}

if (argv.includes('--version')) {
  process.stdout.write((fault === 'old-version' ? '2.6.6' : version) + '\n')
  process.exit(0)
}

if (argv[0] === 'models') {
  const models = (process.env.FAKE_OPENCODE_MODELS || 'fake/model-a,fake/model-b,fake/model-c')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean)
  process.stdout.write(models.join('\n') + '\n')
  process.exit(0)
}

if (argv[0] === 'serve') {
  if (fault === 'port-bound') {
    process.stderr.write('EADDRINUSE: address already in use\n')
    process.exit(1)
  }

  const port = Number(flag('--port', '0'))
  const hostname = flag('--hostname', '127.0.0.1')
  const script = loadScript()
  const sessions = new Map()
  const listeners = new Set()
  let disconnectInjected = false

  function broadcast(payload) {
    const frame = `data: ${JSON.stringify({ id: 'evt_fake', ...payload })}\n\n`
    for (const response of listeners) {
      if (response.destroyed) continue
      if (fault === 'partial-line') {
        const midpoint = Math.max(1, Math.floor(frame.length / 2))
        response.write(frame.slice(0, midpoint))
        response.write(frame.slice(midpoint))
      } else {
        response.write(frame)
      }
    }
  }

  function finish(session, outcome) {
    session.running = false
    session.outcome = outcome
    session.idle = Date.now()
  }

  async function replay(sessionID) {
    const session = sessions.get(sessionID)
    if (!session || session.replaying) return
    session.replaying = true
    try {
      for (const event of script) {
        if (session.aborted) {
          finish(session, 'interrupted')
          broadcast({ type: 'session.execution.interrupted', data: { sessionID, reason: 'user' } })
          return
        }

        const data = { sessionID, assistantMessageID: ASSISTANT_MESSAGE_ID, ...event.data }
        if (fault === 'malformed-json' && event.type === 'session.text.delta') data.delta = 'not json at all'
        if (event.type === 'session.text.ended') session.text = data.text
        const outcome = event.type.match(/^session\.execution\.(succeeded|failed|interrupted)$/)?.[1]
        if (outcome) finish(session, outcome)
        broadcast({ type: event.type, data })

        if (fault === 'sse-disconnect' && !disconnectInjected && event.type === 'session.text.delta') {
          disconnectInjected = true
          for (const response of listeners) {
            response.destroy()
            listeners.delete(response)
          }
        }
        await sleep(Number(process.env.FAKE_OPENCODE_EVENT_DELAY_MS || 5))
      }
    } finally {
      session.replaying = false
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }

    if (url.pathname === '/api/info' && req.method === 'GET') {
      if (fault === 'no-health') return send(503, { error: 'health unavailable' })
      return send(200, { version, pid: process.pid, urls: [] })
    }

    if (url.pathname === '/api/agent') return send(200, { data: agentNames().map((id) => ({ id, name: id })) })
    if (url.pathname === '/api/provider') {
      return send(200, { data: providerNames().map((id) => ({ id, activation: 'enabled' })) })
    }
    if (url.pathname === '/api/model') {
      const models = anyModel ? configuredModel() : list(process.env.FAKE_OPENCODE_MODELS)
      return send(200, { data: models.map((name) => ({ providerID: name.split('/')[0], id: name.slice(name.indexOf('/') + 1), enabled: true })) })
    }

    if (url.pathname === '/api/event' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(`data: ${JSON.stringify({ id: 'evt_fake', type: 'server.connected', data: {} })}\n\n`)
      listeners.add(res)
      req.on('close', () => listeners.delete(res))
      return
    }

    if (url.pathname === '/api/session/active') {
      const running = [...sessions].filter(([, session]) => session.running).map(([id]) => [id, { type: 'running' }])
      return send(200, { data: Object.fromEntries(running) })
    }

    if (url.pathname === '/api/session' && req.method === 'GET') return send(200, { data: [] })

    if (url.pathname === '/api/session' && req.method === 'POST') {
      const id = `ses_fake_${sessions.size + 1}`
      sessions.set(id, {})
      return readBody(req).then((body) => {
        recordRequest({ type: 'session-create', sessionID: id, body })
        send(200, { data: { id, ...body } })
      })
    }

    const match = url.pathname.match(/^\/api\/session\/([^/]+)(?:\/(prompt|interrupt|message|model|agent))?$/)
    if (match) {
      const [, id, action] = match
      if (!sessions.has(id)) sessions.set(id, {})
      const session = sessions.get(id)
      if (req.method === 'GET' && !action) {
        return send(200, { data: { id, outcome: session.outcome, time: { idle: session.idle } } })
      }
      if (action === 'message') {
        const answer = { id: ASSISTANT_MESSAGE_ID, type: 'assistant', content: [{ type: 'text', text: session.text ?? '' }] }
        return send(200, { data: [answer, { id: 'msg_fake_user', type: 'user' }], cursor: {} })
      }
      return readBody(req).then((body) => {
        if (action === 'interrupt') {
          recordRequest({ type: 'abort', sessionID: id })
          session.aborted = true
          return send(200, { interrupted: Boolean(session.running) })
        }
        recordRequest({ type: action ?? 'session-update', sessionID: id, body })
        if (action !== 'prompt') {
          res.writeHead(204)
          return res.end()
        }
        if (body.resume !== false) {
          Object.assign(session, { running: true, aborted: false })
          void replay(id)
        }
        return send(200, { data: { id: 'msg_fake_user', time: { created: Date.now() } } })
      })
    }

    return send(404, { error: 'not found' })
  })

  const start = async () => {
    if (fault === 'slow-start') await sleep(Number(process.env.FAKE_OPENCODE_START_DELAY_MS || 3000))
    server.listen(port, hostname, () => {
      process.stdout.write(`server listening on http://${hostname}:${server.address().port}\n`)
    })
  }
  void start()
} else {
  process.stderr.write(`fake opencode: unsupported invocation: ${argv.join(' ')}\n`)
  process.exit(2)
}
