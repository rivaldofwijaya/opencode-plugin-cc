import { test } from 'node:test'
import assert from 'node:assert/strict'
import { envProviderHints } from '../../../src/lib/credentials.mjs'

test('envProviderHints names providers whose key is set, never the key', async () => {
  const hints = await envProviderHints({ ANTHROPIC_API_KEY: 'sk-secret', GROQ_API_KEY: '', PATH: '/bin' })
  assert.deepEqual(hints, [{ provider: 'anthropic', envVar: 'ANTHROPIC_API_KEY' }])
})
