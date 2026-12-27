import { createHash, randomBytes } from 'node:crypto'
import { resolveScope, sizeChange, collectDiff, repoRoot } from './git.mjs'
import { loadPrompt } from './prompts.mjs'
import { readJob, readResult } from './tracked-jobs.mjs'
import { parseReviewOutput } from './review-schema.mjs'
import { renderReview } from './render.mjs'
import { CompanionError, REVIEW_AGENT } from './doctor.mjs'

export { REVIEW_AGENT }

// Session rules are applied after the agent's and the repository's own, so a
// reviewed project cannot grant itself more. Later rules win; a denied tool is
// not even offered to the model.
export const REVIEW_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  ...['read', 'grep', 'glob'].map((action) => ({ action, resource: '*', effect: 'allow' })),
  { action: 'read', resource: '*.env', effect: 'deny' },
  { action: 'read', resource: '*.env.*', effect: 'deny' },
  { action: 'read', resource: '*.env.example', effect: 'allow' },
]

export function neutralizePromptDelimiters(value) {
  return String(value).replaceAll('<', '＜').replaceAll('>', '＞')
}

export async function prepareReview({
  cwd,
  scope = 'auto',
  base,
  adversarial = false,
  focus = '',
  promptName = 'review',
}) {
  const root = await repoRoot(cwd).catch(() => { throw new CompanionError(`not a git repository: ${cwd}`) })
  const resolved = await resolveScope({ cwd: root, scope, base })
  const size = await sizeChange({ cwd: root, scope: resolved.scope, base: resolved.base })
  if (size.empty) {
    throw new CompanionError(
      `There is nothing to review: the ${resolved.scope === 'branch' ? `branch diff against ${resolved.base}` : 'working tree'} is empty.`,
    )
  }
  const diff = await collectDiff({ cwd: root, scope: resolved.scope, base: resolved.base })
  const nonce = randomBytes(16).toString('hex')
  const openDelimiter = `<change-${nonce}>`
  const closeDelimiter = `</change-${nonce}>`
  const vars = {
    CWD: neutralizePromptDelimiters(root),
    SCOPE: neutralizePromptDelimiters(resolved.scope),
    BASE_NOTE: neutralizePromptDelimiters(resolved.base ? ` (against ${resolved.base})` : ''),
    DIFF: `${openDelimiter}\n${diff.text}\n${closeDelimiter}`,
  }
  const focusText = typeof focus === 'string' ? focus.trim() : String(focus ?? '').trim()
  const prompt = await loadPrompt(adversarial ? 'adversarial-review' : promptName, {
      ...vars,
      ...(adversarial ? { FOCUS: neutralizePromptDelimiters(focusText || '(none given)') } : {}),
    })
  // The prompt differs on every run because of its nonce; the fingerprint only
  // changes when the reviewed change does.
  const fingerprint = createHash('sha256').update(`${root}\0${diff.text}`).digest('hex')
  return { prompt, fingerprint, root, scope: resolved.scope, base: resolved.base, size, truncated: diff.truncated }
}

export async function finishReview({ jobId, env, scope, base, truncated }) {
  return (await finishReviewResult({ jobId, env, scope, base, truncated })).rendered
}

export async function finishReviewResult({ jobId, env, scope, base, truncated }) {
  const text = await readResult(jobId, env)
  const job = await readJob(jobId, env)
  const parsed = parseReviewOutput(text ?? '')
  const metadata = job?.meta ?? {}
  const effectiveScope = scope ?? metadata.scope ?? 'working-tree'
  const effectiveBase = base ?? metadata.base ?? null
  const effectiveTruncated = truncated ?? metadata.truncated ?? false
  return {
    rendered: renderReview(parsed, {
      scope: effectiveScope,
      base: effectiveBase,
      truncated: effectiveTruncated,
      jobId,
    }),
    ok: parsed.ok,
  }
}
