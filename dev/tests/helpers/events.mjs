// Event scripts for the fake opencode server, in the opencode 2 format.
export const answer = (text) => [
  { type: 'session.execution.started', data: {} },
  { type: 'session.text.delta', data: { ordinal: 0, delta: text } },
  { type: 'session.text.ended', data: { ordinal: 0, text } },
  { type: 'session.step.ended', data: { tokens: { input: 1, output: 1 } } },
  { type: 'session.execution.succeeded', data: {} },
]

export const failure = (message, type = 'unknown') => [
  { type: 'session.execution.failed', data: { error: { type, message } } },
]

export const script = (events) => events.map((event) => JSON.stringify(event)).join('\n') + '\n'
