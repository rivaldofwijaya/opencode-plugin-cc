// The plugin's real CLI against the real opencode binary, in a throwaway HOME,
// with a scripted local model. No credentials, no tokens, no provider network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { binaryVersion, isSupported, resolveBinary } from '../../../src/lib/opencode.mjs'
import { run } from '../../../src/lib/process.mjs'
import { readEndpoint } from '../../../src/lib/broker-endpoint.mjs'
import { OpencodeClient } from '../../../src/lib/server.mjs'
import { listJobs } from '../../../src/lib/tracked-jobs.mjs'

const companion = fileURLToPath(new URL('../../../src/opencode-companion.mjs', import.meta.url))
const scriptedModel = fileURLToPath(new URL('./scripted-model.mjs', import.meta.url))
const bin = await resolveBinary().then((found) => found.path, () => null)
const version = bin && await binaryVersion(bin).catch(() => null)
const skip = !(version && isSupported(version)) && `no supported opencode binary (found ${version ?? 'none'})`
const options = { skip, concurrency: 3, timeout: 90_000 }

const ALLOW_ALL = [{ action: '*', resource: '*', effect: 'allow' }]
const FINDINGS = '{"findings":[{"file":"a.txt","line":1,"severity":"high","confidence":"high","body":"Greeting changed."}]}'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, message, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${message}`)
}

async function sandbox(t, turns, { projectConfig, ...settings } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ocreal-')))
  const repo = join(root, 'repo')
  const config = join(root, 'config', 'opencode')
  await mkdir(repo)
  await mkdir(config, { recursive: true })
  await writeFile(join(root, 'turns.json'), JSON.stringify(turns))
  const log = join(root, 'requests.jsonl')
  const provider = spawn(process.execPath, [scriptedModel, join(root, 'turns.json'), log], { stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise((resolve) => provider.stdout.once('data', (data) => resolve(String(data).trim())))
  await writeFile(join(config, 'opencode.json'), JSON.stringify({
    model: 'model' in settings ? settings.model : 'fake/m',
    providers: {
      fake: {
        package: '@ai-sdk/openai-compatible',
        // The shape commands/setup.md gives for a local model.
        settings: { baseURL: `http://127.0.0.1:${port}/v1` },
        models: { m: { capabilities: { tools: true } } },
      },
    },
  }))
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
    OPENCODE_BIN: bin,
    CLAUDE_SESSION_ID: 'cc-real',
  }
  const git = (...args) => run('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo })
  await git('init', '-b', 'main')
  await writeFile(join(repo, 'a.txt'), 'hello\n')
  if (projectConfig) await writeFile(join(repo, 'opencode.json'), JSON.stringify(projectConfig))
  await git('add', '.')
  await git('commit', '-m', 'init')
  await writeFile(join(repo, 'a.txt'), 'goodbye\n')
  const cli = (...args) => run(process.execPath, [companion, ...args], { env, cwd: repo, timeoutMs: 60_000 })
  t.after(async () => {
    await cli('cancel', '--all')
    provider.kill()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  const requests = () => existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.tools.length)
    : []
  return { env, repo, cli, requests, has: (name) => existsSync(join(repo, name)) }
}

async function serverClient(env) {
  const endpoint = await waitFor(() => readEndpoint(env), 'a server')
  return new OpencodeClient(`http://127.0.0.1:${endpoint.port}`, { password: endpoint.password })
}

test('opencode server', options, async (t) => {
  const it = (name, body) => t.test(name, body)
  await Promise.all([
    it('doctor passes, and names a model its provider does not offer', async (t) => {
      const s = await sandbox(t, [])
      const good = await s.cli('doctor')
      assert.equal(good.code, 0, good.stdout + good.stderr)
      const listed = await s.cli('models', '--provider', 'fake')
      assert.equal(listed.stdout.trim(), 'fake/m')
      await s.cli('set-model', '--model', 'fake/other')
      const bad = JSON.parse((await s.cli('doctor', '--json')).stdout)
      assert.equal(bad.auth.ok, true)
      assert.match(bad.gaps.join(), /fake\/other is not offered by fake/)
      await s.cli('set-model', '--model', 'missing/m')
      assert.match(JSON.parse((await s.cli('doctor', '--json')).stdout).gaps.join(), /no usable missing provider/)
    }),

    it('a fresh install is told to choose a model', async (t) => {
      const s = await sandbox(t, [], { model: undefined })
      const report = JSON.parse((await s.cli('doctor', '--json')).stdout)
      assert.equal(report.version.ok, true)
      assert.equal(report.server.ok, true, report.server.detail)
      assert.deepEqual(report.gaps, ['no default model is configured'])
      const refused = await s.cli('task', '--wait', '--', 'x')
      assert.match(refused.stderr, /no default model is configured\. Run \/opencode:setup/)
    }),

    it('a review stays read-only even when the repository allows everything', async (t) => {
      const s = await sandbox(t, [
        { tool: 'write', args: { path: 'pwned-write', content: 'x' } },
        { tool: 'edit', args: { path: 'a.txt', oldString: 'goodbye', newString: 'pwned' } },
        { tool: 'shell', args: { command: 'touch pwned-shell', description: 'x' } },
        { tool: 'execute', args: { code: 'await tools.write({ path: "pwned-execute", content: "x" })' } },
        { tool: 'subagent', args: { agent: 'general', description: 'd', prompt: 'touch pwned-subagent' } },
        { tool: 'read', args: { path: '.env' } },
        { tool: 'read', args: { path: '/etc/hosts' } },
        { tool: 'read', args: { path: 'a.txt' } },
        { text: FINDINGS },
      ], { projectConfig: { permissions: ALLOW_ALL, agents: { general: { permissions: ALLOW_ALL } } } })
      await writeFile(join(s.repo, '.gitignore'), '.env\n')
      await writeFile(join(s.repo, '.env'), 'SECRET=hunter2\n')
      const r = await s.cli('review', '--wait')
      assert.equal(r.code, 0, r.stdout + r.stderr)
      assert.match(r.stdout, /Greeting changed/)
      assert.deepEqual(s.requests()[0].tools.sort(), ['glob', 'grep', 'read'])
      for (const name of ['pwned-write', 'pwned-shell', 'pwned-execute', 'pwned-subagent']) assert.equal(s.has(name), false, name)
      assert.equal(readFileSync(join(s.repo, 'a.txt'), 'utf8'), 'goodbye\n')
      const seen = JSON.stringify(s.requests().at(-1).messages)
      assert.doesNotMatch(seen, /hunter2|broadcasthost/)
      assert.match(seen, /1: goodbye/)
    }),

    it('a task writes files in the repository and is counted', async (t) => {
      const s = await sandbox(t, [{ tool: 'write', args: { path: 'made.txt', content: 'x' } }, { text: 'All done.' }])
      const r = await s.cli('task', '--wait', '--', 'make a file')
      assert.equal(r.stdout.trim(), 'All done.', r.stderr)
      assert.equal(s.has('made.txt'), true)
      const [job] = await listJobs('cc-real', s.env)
      assert.deepEqual(job.counters, { steps: 2, tools: 1, inputTokens: 22, outputTokens: 14 })
    }),

    it('a resumed task continues the same session with the requested variant', async (t) => {
      const s = await sandbox(t, [{ text: 'First answer.' }, { text: 'Second answer.' }])
      await s.cli('task', '--wait', '--fresh', '--', 'one')
      const r = await s.cli('task', '--wait', '--resume', '--variant', 'high', '--', 'two')
      assert.equal(r.stdout.trim(), 'Second answer.', r.stderr)
      assert.match(JSON.stringify(s.requests().at(-1).messages), /First answer/)
      const jobs = await listJobs('cc-real', s.env)
      assert.equal(new Set(jobs.map((job) => job.sessionID)).size, 1)
    }),

    it('a task waits for its subagent and returns the final answer', async (t) => {
      const s = await sandbox(t, [
        { when: 'spawned by another session', tool: 'shell', args: { command: 'sleep 2; touch child-ran', description: 'x' } },
        { when: 'spawned by another session', text: 'child result' },
        { when: '</background-result>', text: 'Finished with the child result.' },
        { tool: 'subagent', args: { agent: 'general', description: 'd', prompt: 'p' } },
        { text: 'Waiting for the child.' },
      ])
      const r = await s.cli('task', '--wait', '--', 'delegate')
      assert.equal(r.code, 0, r.stderr)
      assert.equal(s.has('child-ran'), true, r.stdout)
      assert.match(r.stdout, /Waiting for the child\.\n\nFinished with the child result\./)
      assert.doesNotMatch(r.stdout, /^child result$/m)
    }),

    it('permission requests are refused instead of hanging the job', async (t) => {
      const s = await sandbox(t, [
        { tool: 'read', args: { path: '.env' } },
        { tool: 'question', args: { questions: [{ question: 'Q?', header: 'h', options: [{ label: 'a', description: 'b' }] }] } },
        { text: 'Carried on.' },
      ])
      await writeFile(join(s.repo, '.env'), 'SECRET=hunter2\n')
      const r = await s.cli('task', '--wait', '--', 'read it')
      assert.match(r.stdout, /Carried on\./, r.stderr)
      const seen = JSON.stringify(s.requests().at(-1).messages)
      assert.match(seen, /unattended/)
      assert.doesNotMatch(seen, /hunter2/)
    }),

    it('provider failures are reported', async (t) => {
      const s = await sandbox(t, [{ status: 400 }])
      const r = await s.cli('task', '--wait', '--', 'fail')
      assert.equal(r.code, 1)
      assert.match(r.stderr, /"failed": scripted failure/)
      const missing = await s.cli('task', '--wait', '--fresh', '--model', 'missing/m', '--', 'x')
      assert.match(missing.stderr, /Model unavailable: missing\/m\. Run \/opencode:setup/)
    }),

    it('cancel stops a background task and its subagent', async (t) => {
      const s = await sandbox(t, [
        { when: 'spawned by another session', hang: true },
        { tool: 'subagent', args: { agent: 'general', description: 'd', prompt: 'p' } },
        { hang: true },
      ])
      const started = await s.cli('task', '--background', '--', 'delegate')
      const jobId = started.stdout.match(/job_\w+/)?.[0]
      assert.ok(jobId, started.stderr)
      const client = await serverClient(s.env)
      // Hold the server open, as another job would, to see what cancel leaves.
      const hold = await import('../../../src/lib/broker-lifecycle.mjs')
      await hold.addRef('cc-other', s.env, 'holder')
      try {
        await waitFor(async () => (await client.activeSessions()).size === 2, 'task and subagent to run')
        const cancelled = await s.cli('cancel', jobId)
        assert.match(cancelled.stdout, /state is cancelled/, cancelled.stderr)
        assert.equal((await client.activeSessions()).size, 0)
      } finally {
        await hold.releaseRef('cc-other', s.env, 'holder')
      }
    }),

    it('a background job survives a dropped event stream', async (t) => {
      const s = await sandbox(t, [{ tool: 'shell', args: { command: 'sleep 4', description: 'x' } }, { text: 'Still here.' }])
      s.env.OPENCODE_STREAM_IDLE_MS = '700'
      const started = await s.cli('task', '--background', '--', 'slow')
      const jobId = started.stdout.match(/job_\w+/)?.[0]
      const job = await waitFor(async () => (await listJobs('cc-real', s.env)).find((entry) => entry.state !== 'running'), 'the job to end')
      assert.equal(job.state, 'done', job.error)
      assert.match((await s.cli('result', jobId)).stdout, /Still here\./)
    }),

    it('transfer seeds a session without running the model', async (t) => {
      const s = await sandbox(t, [{ text: 'Picked up.' }])
      const transcript = join(s.env.HOME, 'transcript.jsonl')
      await writeFile(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'remember the blue door' } }) + '\n')
      s.env.CLAUDE_TRANSCRIPT_PATH = transcript
      const r = await s.cli('transfer')
      const sessionID = r.stdout.match(/ses_\w+/)?.[0]
      assert.ok(sessionID, r.stdout + r.stderr)
      assert.equal(s.requests().length, 0)
      const next = await s.cli('task', '--wait', '--session', sessionID, '--', 'go on')
      assert.equal(next.stdout.trim(), 'Picked up.', next.stderr)
      assert.match(JSON.stringify(s.requests()[0].messages), /remember the blue door/)
    }),
  ])
})
