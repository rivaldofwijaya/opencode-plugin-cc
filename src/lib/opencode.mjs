import { access, constants } from 'node:fs/promises'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// The release this client was written and tested against. opencode 1 has a
// different HTTP API, and a new major version may change it again.
export const MIN_VERSION = '2.6.7'
export const UNSUPPORTED_FROM = '3.0.0'

const SYSTEM_PATHS = [
  { path: '/opt/homebrew/bin/opencode', source: 'homebrew' },
  { path: '/usr/local/bin/opencode', source: 'usr-local' },
]

const cache = new Map()
export function clearBinaryCache() { cache.clear() }

async function isExecutable(p) {
  try { await access(p, constants.X_OK); return true } catch { return false }
}

function candidates(env, systemPaths) {
  const home = env.HOME || ''
  const out = []
  for (const dir of (env.PATH || '').split(':').filter(Boolean)) {
    out.push({ path: join(dir, 'opencode'), source: 'path' })
  }
  if (home) {
    out.push({ path: join(home, '.opencode', 'bin', 'opencode'), source: 'home' })
    out.push({ path: join(home, '.local', 'bin', 'opencode'), source: 'local-bin' })
  }
  out.push(...systemPaths)
  if (home) out.push({ path: join(home, '.bun', 'bin', 'opencode'), source: 'bun' })
  return out
}

export async function resolveBinary({ env = process.env, systemPaths = SYSTEM_PATHS } = {}) {
  // An explicit override never falls back: silently running some other
  // installed binary is worse than saying the override is broken.
  if (env.OPENCODE_BIN) {
    if (await isExecutable(env.OPENCODE_BIN)) return { path: env.OPENCODE_BIN, source: 'env' }
    throw new Error(`opencode binary not found: OPENCODE_BIN is set to ${env.OPENCODE_BIN}, which is not executable`)
  }

  const key = `${env.PATH || ''}|${env.HOME || ''}|${systemPaths.map((c) => c.path).join(':')}`
  if (cache.has(key)) return cache.get(key)
  for (const c of candidates(env, systemPaths)) {
    if (await isExecutable(c.path)) { cache.set(key, c); return c }
  }
  throw new Error('opencode binary not found')
}

export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0, y = pb[i] || 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

export const meetsFloor = (version) => compareVersions(version, MIN_VERSION) >= 0
export const isSupported = (version) => meetsFloor(version) && compareVersions(version, UNSUPPORTED_FROM) < 0

export async function binaryVersion(binPath, { env = process.env } = {}) {
  const { stdout } = await execFileAsync(binPath, ['--version'], { timeout: 20000, env })
  const m = stdout.match(/(\d+\.\d+\.\d+)/)
  if (!m) throw new Error(`could not parse opencode version from: ${stdout.trim()}`)
  return m[1]
}

export function buildServeArgs({ port = 0, hostname = '127.0.0.1' } = {}) {
  return ['serve', '--port', String(port), '--hostname', hostname]
}
