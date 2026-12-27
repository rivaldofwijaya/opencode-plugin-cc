#!/usr/bin/env node
// An OpenAI-compatible endpoint that plays back a fixed list of turns, so the
// real opencode server can be tested without a provider or tokens.
//   scripted-model.mjs <turns.json> <request-log.jsonl>
// A turn is { text }, { tool, args }, { status } for an HTTP error, or
// { hang: true }. `when` limits a turn to requests containing that string.
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [, , turnsPath, logPath] = process.argv
const turns = JSON.parse(readFileSync(turnsPath, 'utf8'))
let calls = 0

function reply(res, turn) {
  if (turn.hang) return
  if (turn.status) {
    res.writeHead(turn.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'scripted failure' } }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (choices, extra = {}) => res.write(`data: ${JSON.stringify({
    id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices, ...extra,
  })}\n\n`)
  const delta = (value, finish = null) => send([{ index: 0, delta: value, finish_reason: finish }])
  if (turn.tool) {
    calls += 1
    const fn = { name: turn.tool, arguments: JSON.stringify(turn.args) }
    delta({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${calls}`, type: 'function', function: fn }] })
    delta({}, 'tool_calls')
  } else {
    delta({ role: 'assistant', content: turn.text })
    delta({}, 'stop')
  }
  send([], { usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } })
  res.end('data: [DONE]\n\n')
}

const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    const request = JSON.parse(body || '{}')
    const tools = (request.tools ?? []).map((tool) => tool.function?.name)
    appendFileSync(logPath, JSON.stringify({ tools, messages: request.messages }) + '\n')
    // opencode also asks for a session title, without offering tools.
    if (!tools.length) return reply(res, { text: 'A title' })
    const text = JSON.stringify(request.messages)
    const index = turns.findIndex((turn) => !turn.when || text.includes(turn.when))
    reply(res, index === -1 ? { text: 'nothing left to say' } : turns.splice(index, 1)[0])
  })
})
server.listen(0, '127.0.0.1', () => console.log(server.address().port))
