function redact(text, secrets) {
  let result = String(text)
  for (const secret of secrets) {
    if (secret) result = result.split(String(secret)).join('[REDACTED]')
  }
  return result
}

export class HttpError extends Error {
  constructor(status, body, url, secrets = []) {
    const safeBody = redact(body, secrets)
    const safeUrl = redact(url, secrets)
    super(`HTTP ${status} from ${safeUrl}: ${safeBody.slice(0, 400)}`)
    this.name = 'HttpError'
    this.status = status
    this.body = safeBody
  }
}

export function parseSseChunk(buffer) {
  const events = []
  let rest = buffer
  while (true) {
    const idx = rest.indexOf('\n\n')
    if (idx === -1) break
    const frame = rest.slice(0, idx)
    rest = rest.slice(idx + 2)
    for (const line of frame.split('\n')) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data) continue
      try { events.push(JSON.parse(data)) } catch { /* ignore malformed frames */ }
    }
  }
  return { events, rest }
}

const sessionPath = (sessionID, suffix = '') => `/api/session/${encodeURIComponent(sessionID)}${suffix}`

const textOf = (message) => (message.content ?? [])
  .map((part) => part.type === 'text' ? part.text ?? '' : '')
  .join('')

// One message can hold several text parts; separate messages get a blank line.
export const joinReplies = (texts) => texts.filter((text) => text).join('\n\n')

export class OpencodeClient {
  constructor(baseUrl, { password, username = 'opencode', fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.password = password
    this.username = username
    this.fetch = fetchImpl
  }

  headers(extra = {}) {
    const headers = { ...extra }
    if (this.password) {
      headers.authorization = 'Basic ' + Buffer.from(`${this.username}:${this.password}`).toString('base64')
    }
    return headers
  }

  async request(method, path, body, { timeoutMs = 60000, signal } = {}) {
    const url = this.baseUrl + path
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const abort = () => controller.abort()
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    try {
      const response = await this.fetch(url, {
        method,
        signal: controller.signal,
        headers: this.headers(body === undefined ? {} : { 'content-type': 'application/json' }),
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await response.text()
      if (!response.ok) {
        const credentials = [
          this.username,
          this.password,
          `${this.username}:${this.password}`,
          Buffer.from(`${this.username}:${this.password}`).toString('base64'),
        ]
        throw new HttpError(response.status, text, url, credentials)
      }
      return text ? JSON.parse(text) : null
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', abort)
    }
  }

  info(options) { return this.request('GET', '/api/info', undefined, options) }

  // Unknown paths answer 200 with the web app's HTML, so only a well-formed
  // info document counts as a healthy server.
  async health({ timeoutMs = 2000 } = {}) {
    try { return Number.isInteger((await this.info({ timeoutMs }))?.pid) } catch { return false }
  }

  async list(path, directory) {
    const query = directory ? `?${new URLSearchParams({ 'location[directory]': directory })}` : ''
    return (await this.request('GET', path + query))?.data ?? []
  }

  agents(directory) { return this.list('/api/agent', directory) }

  providers(directory) { return this.list('/api/provider', directory) }

  models(directory) { return this.list('/api/model', directory) }

  async createSession(body = {}) { return (await this.request('POST', '/api/session', body))?.data }

  async session(sessionID) { return (await this.request('GET', sessionPath(sessionID)))?.data }

  updateSession(sessionID, patch) { return this.request('PATCH', sessionPath(sessionID), patch) }

  selectModel(sessionID, model) { return this.request('POST', sessionPath(sessionID, '/model'), { model }) }

  selectAgent(sessionID, agent) { return this.request('POST', sessionPath(sessionID, '/agent'), { agent }) }

  // Returns once the message is queued. resume: false leaves it queued, without
  // starting the agent, until the next message.
  async prompt(sessionID, body) { return (await this.request('POST', sessionPath(sessionID, '/prompt'), body))?.data }

  replyPermission(sessionID, requestID, body) {
    return this.request('POST', sessionPath(sessionID, `/permission/${encodeURIComponent(requestID)}/reply`), body)
  }

  async activeSessions() {
    return new Set(Object.keys((await this.request('GET', '/api/session/active'))?.data ?? {}))
  }

  // The session and every subagent session below it, parents first.
  async sessionTree(sessionID) {
    const ids = [sessionID]
    for (const id of ids) {
      const children = (await this.request('GET', `/api/session?${new URLSearchParams({ parentID: id, limit: '100' })}`))?.data ?? []
      for (const child of children) if (!ids.includes(child.id)) ids.push(child.id)
    }
    return ids
  }

  // Interrupting a session leaves its subagents running, and a subagent that
  // stops wakes its parent, so repeat until the whole tree is quiet.
  async abort(sessionID) {
    let quiet = 0
    for (let round = 0; round < 20 && quiet < 2; round += 1) {
      const active = await this.activeSessions()
      const running = (await this.sessionTree(sessionID)).filter((id) => active.has(id)).reverse()
      if (running.length === 0) quiet += 1
      else quiet = 0
      for (const id of running) await this.request('POST', sessionPath(id, '/interrupt'), {})
      if (quiet < 2) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (quiet < 2) throw new Error(`opencode session ${sessionID} is still running after an interrupt`)
  }

  // Assistant text written after one user message, oldest first.
  async assistantTextAfter(sessionID, messageID) {
    const replies = []
    let cursor
    do {
      const query = new URLSearchParams(cursor ? { limit: '100', cursor } : { limit: '100', order: 'desc' })
      const page = await this.request('GET', sessionPath(sessionID, `/message?${query}`))
      const messages = page?.data ?? []
      for (const message of messages) {
        if (message.id === messageID) return joinReplies(replies)
        if (message.type === 'assistant') replies.unshift(textOf(message))
      }
      cursor = messages.length ? page.cursor?.next : null
    } while (cursor)
    return joinReplies(replies)
  }

  async events({ signal, onEvent }) {
    if (signal?.aborted) return

    const url = this.baseUrl + '/api/event'
    let reader
    try {
      const response = await this.fetch(url, {
        headers: this.headers({ accept: 'text/event-stream' }),
        signal,
      })
      if (!response.ok) {
        const credentials = [
          this.username,
          this.password,
          `${this.username}:${this.password}`,
          Buffer.from(`${this.username}:${this.password}`).toString('base64'),
        ]
        throw new HttpError(response.status, await response.text(), url, credentials)
      }
      reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseSseChunk(buffer)
        buffer = parsed.rest
        for (const event of parsed.events) if (event?.type) onEvent(event)
      }
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError') return
      throw error
    } finally {
      if (reader) await reader.cancel().catch(() => {})
    }
  }
}
