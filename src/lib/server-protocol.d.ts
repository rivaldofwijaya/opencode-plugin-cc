// Wire types for the opencode 2 HTTP server, checked against opencode 2.6.7 on
// 2026-12-27. The server publishes its full schema at GET /openapi.json; only the
// parts this plugin uses are listed. Documentation only: never compiled or
// imported at runtime.

export interface PermissionRule {
  action: string // tool or capability, such as read, edit, shell, question, or *
  resource: string
  effect: 'allow' | 'deny' | 'ask' // the last matching rule wins
}
export interface ModelRef { providerID: string; id: string; variant?: string }

// POST /api/session. Responses wrap their payload in { data }.
export interface SessionCreateRequest {
  title?: string
  agent?: string
  model?: ModelRef
  location?: { directory: string }
  permissions?: PermissionRule[]
}
export interface Session {
  id: string
  parentID?: string // set on subagent sessions
  model?: ModelRef
  outcome?: 'succeeded' | 'failed' | 'interrupted' // of the latest run
  time: { created: number; updated: number; busy?: number; idle?: number }
}

// POST /api/session/:id/prompt returns once the message is queued.
export interface PromptRequest { text: string; resume?: boolean }

// GET /api/event, as server-sent events.
export interface Event<Type extends string, Data> { id: string; type: Type; created?: number; data: Data }
interface InMessage { sessionID: string; assistantMessageID: string }
interface StructuredError { type: string; message: string; status?: number }

export type ServerConnected = Event<'server.connected', object>
export type SessionCreated = Event<'session.created', { sessionID: string; parentID?: string }>
export type ExecutionStarted = Event<'session.execution.started', { sessionID: string }>
export type ExecutionSucceeded = Event<'session.execution.succeeded', { sessionID: string }>
export type ExecutionFailed = Event<'session.execution.failed', { sessionID: string; error: StructuredError }>
export type ExecutionInterrupted = Event<'session.execution.interrupted', {
  sessionID: string
  reason: 'user' | 'shutdown' | 'superseded' | 'inactivity'
}>
export type TextDelta = Event<'session.text.delta', InMessage & { ordinal: number; delta: string }>
export type TextEnded = Event<'session.text.ended', InMessage & { ordinal: number; text: string }>
export type ToolCalled = Event<'session.tool.called', InMessage & { id: string; input: object }>
export type StepEnded = Event<'session.step.ended', InMessage & { tokens: { input: number; output: number } }>
export type PermissionAsked = Event<'permission.asked', { id: string; sessionID: string; action: string; resources: string[] }>
export type FormCreated = Event<'form.created', { form: { id: string; sessionID: string } }>
