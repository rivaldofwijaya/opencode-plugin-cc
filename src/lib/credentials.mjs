// opencode keeps credentials in its own store, which `opencode auth login`
// manages. This only spots provider keys already present in the environment.
const ENV_HINTS = [
  ['ANTHROPIC_API_KEY', 'anthropic'],
  ['OPENAI_API_KEY', 'openai'],
  ['OPENROUTER_API_KEY', 'openrouter'],
  ['GEMINI_API_KEY', 'google'],
  ['GROQ_API_KEY', 'groq'],
  ['DEEPSEEK_API_KEY', 'deepseek'],
]

export async function envProviderHints(env = process.env) {
  return ENV_HINTS.filter(([envVar]) => env[envVar])
    .map(([envVar, provider]) => ({ provider, envVar }))
}
