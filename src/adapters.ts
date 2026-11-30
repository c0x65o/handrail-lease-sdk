import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Grant, Provider, ProviderCatalog } from './index.js'

export const adapters = {
  codex: {bin: 'codex', minimum: '0.172.0'},
  claude_code: {bin: 'claude', minimum: '2.1.332'},
  grok_build: {bin: 'grok', minimum: '1.0.41'},
  antigravity: {bin: 'agy', minimum: '1.5.15'}
}
function version(value: string) {
  return /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?=\s|\+|$)/.exec(value.trim())
}
function compare(a: string, b: string) {
  const x = version(a), y = version(b)
  if (!x || !y) throw new Error('Unrecognized CLI version')
  for (const i of [1,2,3]) if (+x[i] !== +y[i]) return +x[i] - +y[i]
  if (!x[4] || !y[4]) return Number(!!y[4]) - Number(!!x[4])
  return x[4].localeCompare(y[4], 'en', {numeric: true})
}
export function check(provider: Provider, catalog: ProviderCatalog | undefined, env: NodeJS.ProcessEnv) {
  const {bin, minimum} = adapters[provider]
  const remote = catalog?.providers.find(row => row.provider === provider)?.min_cli_version ?? minimum
  if (!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(remote)) throw new Error(bin + ' has an invalid gateway minimum')
  const required = compare(minimum, remote) >= 0 ? minimum : remote
  let found
  try { found = execFileSync(bin, ['--version'], {env, encoding: 'utf8', timeout: 5000, stdio: ['ignore','pipe','pipe']}) }
  catch { throw new Error(bin + ' missing or --version failed (requires ' + required + ')') }
  const installed = version(found)?.[0].trim()
  if (!installed || compare(installed, required) < 0) throw new Error(bin + ' requires ' + required + ', found ' + (installed ?? 'unknown'))
  return bin + ' ' + installed + ' (requires ' + required + ')'
}
export function isolatedEnv(home: string): NodeJS.ProcessEnv {
  const env = {...process.env}
  for (const name of Object.keys(env)) {
    if (/^(HANDRAIL_|OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_|CLAUDECODE|XAI_|GROK_|AGY_|GEMINI_|GOOGLE_|CLOUDSDK_|XDG_)/.test(name)) delete env[name]
  }
  return {...env, HOME: home, XDG_CONFIG_HOME: join(home,'.config'), XDG_CACHE_HOME: join(home,'.cache'), XDG_DATA_HOME: join(home,'.local/share'), XDG_STATE_HOME: join(home,'.local/state')}
}
export async function configure(grant: Grant, home: string) {
  const {provider, credential, model} = grant
  const env = isolatedEnv(home)
  for (const [name, value] of Object.entries(credential.env ?? {})) {
    if (/^(OPENAI_|ANTHROPIC_|XAI_|GROK_|GEMINI_|GOOGLE_GEMINI_|HANDRAIL_LEASE_TOKEN$)/.test(name)) env[name] = value
  }
  if (provider === 'codex') {
    env.CODEX_HOME = join(home, '.codex')
    env.OPENAI_BASE_URL ??= credential.base_url
    env.HANDRAIL_LEASE_TOKEN ??= credential.token
    await mkdir(env.CODEX_HOME, {mode: 0o700})
    const config = ['model_provider = "handrail"', 'model = ' + JSON.stringify(model),
      '[model_providers.handrail]', 'name = "Handrail"', 'base_url = ' + JSON.stringify(env.OPENAI_BASE_URL),
      'env_key = "HANDRAIL_LEASE_TOKEN"', 'wire_api = "responses"'].join('\n')
    await writeFile(join(env.CODEX_HOME,'config.toml'), config + '\n', {mode: 0o600})
  } else if (provider === 'claude_code') {
    env.ANTHROPIC_BASE_URL ??= credential.base_url
    env.ANTHROPIC_AUTH_TOKEN ??= credential.token
    env.ANTHROPIC_MODEL ??= model
  } else if (provider === 'grok_build') {
    env.XAI_BASE_URL ??= credential.base_url
    env.XAI_API_KEY ??= credential.token
  } else {
    if (credential.delivery === 'gateway') env.GOOGLE_GEMINI_BASE_URL ??= credential.base_url
    env.GEMINI_API_KEY ??= credential.token
  }
  return env
}
