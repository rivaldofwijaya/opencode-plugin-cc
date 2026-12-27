import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  classifyExecution,
  createEventAccumulator,
  modelRef,
  streamIdleTimeoutMs,
} from '../../../src/lib/job-control.mjs'

const capturePath = fileURLToPath(new URL('../captures/opencode-2.6.7-task-stream.jsonl', import.meta.url))

const event = (type, data) => ({ type: `session.${type}`, data: { sessionID: 'ses_root', assistantMessageID: 'msg_1', ...data } })

test('only answer text reaches the result', () => {
  const accumulator = createEventAccumulator('ses_root')
  accumulator.apply(event('inbox.enqueued', { item: { type: 'user', payload: { text: 'private prompt' } } }))
  accumulator.apply(event('reasoning.delta', { ordinal: 0, delta: 'private reasoning' }))
  accumulator.apply(event('reasoning.ended', { ordinal: 0, text: 'private reasoning' }))
  accumulator.apply(event('text.ended', { sessionID: 'ses_child', assistantMessageID: 'msg_c', ordinal: 0, text: 'subagent chatter' }))
  accumulator.apply(event('text.ended', { ordinal: 1, text: 'ready' }))
  assert.equal(accumulator.resultText(), 'ready')
})

test('final text replaces deltas, and deltas stand in when it never arrives', () => {
  const accumulator = createEventAccumulator('ses_root')
  accumulator.apply(event('text.delta', { ordinal: 0, delta: 'dra' }))
  accumulator.apply(event('text.delta', { ordinal: 0, delta: 'ft' }))
  accumulator.apply(event('text.ended', { ordinal: 0, text: 'final' }))
  accumulator.apply(event('text.delta', { assistantMessageID: 'msg_2', ordinal: 0, delta: 'cut o' }))
  assert.equal(accumulator.resultText(), 'final\n\ncut o')
})

test('steps, tools and tokens are counted once each, subagents included', () => {
  const accumulator = createEventAccumulator('ses_root')
  const step = event('step.ended', { tokens: { input: 12, output: 7 } })
  accumulator.apply(event('tool.called', { id: 'call_1' }))
  accumulator.apply(event('tool.called', { id: 'call_1' }))
  accumulator.apply(step)
  accumulator.apply(step)
  accumulator.apply(event('step.ended', { sessionID: 'ses_child', tokens: { input: 1, output: 1 } }))
  assert.deepEqual(accumulator.counters(), { steps: 2, tools: 1, inputTokens: 13, outputTokens: 8 })
})

test('classifyExecution maps every way a run can end', () => {
  const ended = (how, data) => classifyExecution(event(`execution.${how}`, data))
  assert.deepEqual(ended('succeeded'), { state: 'done', error: null })
  assert.deepEqual(ended('interrupted', { reason: 'user' }), { state: 'cancelled', error: 'interrupted' })
  assert.deepEqual(ended('interrupted', { reason: 'shutdown' }), { state: 'failed', error: 'opencode stopped the run (shutdown)' })
  assert.deepEqual(ended('failed', { error: { type: 'unknown', message: 'Agent not found' } }), { state: 'failed', error: 'Agent not found' })
  assert.match(ended('failed', { error: { type: 'provider.no-route', message: 'Model unavailable: x/y' } }).error, /x\/y\. Run \/opencode:setup/)
  assert.equal(classifyExecution(event('step.failed', {})), null)
})

test('modelRef splits provider, model and variant', () => {
  assert.equal(modelRef(undefined, 'high'), undefined)
  assert.deepEqual(modelRef('a/b/c:free'), { providerID: 'a', id: 'b/c:free' })
  assert.deepEqual(modelRef('a/b#low'), { providerID: 'a', id: 'b', variant: 'low' })
  assert.deepEqual(modelRef('a/b#low', 'high'), { providerID: 'a', id: 'b', variant: 'high' })
  assert.throws(() => modelRef('nomodel'), /provider\/model/)
})

test('stream idle timeout accepts a positive finite integer override', () => {
  assert.equal(streamIdleTimeoutMs({ OPENCODE_STREAM_IDLE_MS: '3750' }), 3750)
})

test('stream idle timeout rejects invalid overrides and keeps the default', () => {
  for (const value of ['', '0', '-1', '1.5', 'NaN', 'Infinity', 'not-a-number']) {
    assert.equal(streamIdleTimeoutMs({ OPENCODE_STREAM_IDLE_MS: value }), 120_000, value)
  }
})

test('replaying a real capture produces exactly the assistant answer', async () => {
  const events = (await readFile(capturePath, 'utf8')).trim().split(/\r?\n/).map((line) => JSON.parse(line))
  const accumulator = createEventAccumulator(events[0].data.sessionID)
  for (const entry of events) accumulator.apply(entry)
  assert.equal(accumulator.resultText(), 'ready')
  assert.deepEqual(accumulator.counters(), { steps: 2, tools: 1, inputTokens: 22, outputTokens: 14 })
  assert.equal(classifyExecution(events.at(-1)).state, 'done')
})
