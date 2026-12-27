import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { run, terminate, isAlive } from '../../../src/lib/process.mjs'
import { spawnTracked } from '../helpers/process-cleanup.mjs'

const bin = fileURLToPath(new URL('../fixture-bin/opencode', import.meta.url))

const loopbackAvailable = await new Promise((resolve) => {
  const server = createServer()
  server.once('error', () => resolve(false))
  server.listen(0, '127.0.0.1', () => server.close(() => resolve(true)))
})

async function waitForPort(child) {
  return (await waitForServer(child)).port
}

async function waitForServer(child) {
  return new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error(`fixture never printed a port: ${output}`)), 10000)
    const onData = (data) => {
      output += String(data)
      const match = output.match(/listening on http:\/\/([^:]+):(\d+)/)
      if (match) {
        clearTimeout(timer)
        child.stdout.off('data', onData)
        resolve({ hostname: match[1], port: Number(match[2]) })
      }
    }
    child.stdout.on('data', onData)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      reject(new Error(`fixture exited before listening (code ${code}): ${output}`))
    })
  })
}

async function availablePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  return port
}

async function collectEvents(response, stop) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events = []
  const deadline = Date.now() + 10000

  try {
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now()
      let timer
      const result = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out reading SSE')), remaining)
        }),
      ]).finally(() => clearTimeout(timer))
      if (result.done) break
      buffer += decoder.decode(result.value, { stream: true })
      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = frame.split('\n').find((line) => line.startsWith('data: '))
        if (!data) continue
        const event = JSON.parse(data.slice('data: '.length))
        events.push(event)
        if (stop(event)) return events
      }
    }
    throw new Error('timed out waiting for the requested SSE event')
  } finally {
    await reader.cancel()
  }
}

test('fixture reports a version', async () => {
  const r = await run(bin, ['--version'])
  assert.equal(r.stdout.trim(), '2.6.7')
})

test('fixture honours the old-version fault', async () => {
  const r = await run(bin, ['--version'], { env: { ...process.env, FAKE_OPENCODE_FAULT: 'old-version' } })
  assert.equal(r.stdout.trim(), '2.6.6')
})

test('fixture lists models', async () => {
  const r = await run(bin, ['models'], { env: { ...process.env, FAKE_OPENCODE_MODELS: 'a/b,c/d' } })
  assert.deepEqual(r.stdout.trim().split('\n'), ['a/b', 'c/d'])
})

test('fixture gives identical results for space and equals-valued serve flags', { skip: !loopbackAvailable }, async (t) => {
  const port = await availablePort()
  const results = []
  const invocations = [
    ['serve', '--port', String(port), '--hostname', '0.0.0.0'],
    ['serve', `--port=${port}`, '--hostname=0.0.0.0'],
  ]

  for (const args of invocations) {
    const child = spawnTracked(t, bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    try {
      const listening = await waitForServer(child)
      assert.deepEqual(listening, { hostname: '0.0.0.0', port })
      const doc = await fetch(`http://127.0.0.1:${port}/api/info`)
      results.push({ status: doc.status, version: (await doc.json()).version })
    } finally {
      await terminate(child.pid)
      assert.equal(isAlive(child.pid), false)
    }
  }

  assert.deepEqual(results[1], results[0])
})

test('fixture does not silently ignore an equals-form port value', async () => {
  const r = await run(bin, ['serve', '--port=65536', '--hostname=0.0.0.0'], { timeoutMs: 1000 })
  assert.equal(r.timedOut, false)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /ERR_SOCKET_BAD_PORT/)
})

async function prompted(base) {
  const post = (path, body) => fetch(base + path, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json())
  const eventResponse = await fetch(`${base}/api/event`)
  const session = (await post('/api/session', { title: 't' })).data
  const queued = (await post(`/api/session/${session.id}/prompt`, { text: 'review' })).data
  assert.equal(queued.id, 'msg_fake_user')
  return collectEvents(eventResponse, (event) => event.type === 'session.execution.succeeded')
}

test('fixture serve answers /api/info and replays typed SSE events', { skip: !loopbackAvailable }, async (t) => {
  const child = spawnTracked(t, bin, ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const base = `http://127.0.0.1:${await waitForPort(child)}`
    assert.equal((await (await fetch(`${base}/api/info`)).json()).pid, child.pid)

    const events = await prompted(base)
    const types = events.map((event) => event.type)
    assert.equal(types[0], 'server.connected')
    assert.equal(types[1], 'session.execution.started')
    assert.equal(types.at(-1), 'session.execution.succeeded')
    assert.ok(types.indexOf('session.reasoning.delta') < types.indexOf('session.text.delta'))
    const answer = events.find((event) => event.type === 'session.text.ended').data
    assert.equal(answer.sessionID, 'ses_fake_1')
    assert.equal(JSON.parse(answer.text).findings[0].body, 'Null deref.')
    const deltas = events.filter((event) => event.type === 'session.text.delta').map((event) => event.data.delta)
    assert.equal(deltas.join(''), answer.text)
  } finally {
    await terminate(child.pid)
    assert.equal(isAlive(child.pid), false)
  }
})

test('fixture reports nonzero and port-bound faults', async () => {
  const failed = await run(bin, ['anything'], { env: { ...process.env, FAKE_OPENCODE_FAULT: 'nonzero-exit' } })
  assert.equal(failed.code, 3)
  assert.match(failed.stderr, /fake opencode failed/)

  const bound = await run(bin, ['serve', '--port', '0'], { env: { ...process.env, FAKE_OPENCODE_FAULT: 'port-bound' } })
  assert.equal(bound.code, 1)
  assert.match(bound.stderr, /EADDRINUSE/)
})

test('fixture malformed-json fault changes assistant text deltas', { skip: !loopbackAvailable }, async (t) => {
  const child = spawnTracked(t, bin, ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
    env: { ...process.env, FAKE_OPENCODE_FAULT: 'malformed-json' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const events = await prompted(`http://127.0.0.1:${await waitForPort(child)}`)
    const deltas = events.filter((event) => event.type === 'session.text.delta').map((event) => event.data.delta)
    assert.ok(deltas.includes('not json at all'))
  } finally {
    await terminate(child.pid)
    assert.equal(isAlive(child.pid), false)
  }
})
