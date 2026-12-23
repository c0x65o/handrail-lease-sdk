import { randomUUID } from 'node:crypto'

export const providers = ['codex', 'claude_code', 'grok_build', 'antigravity'] as const
export type Provider = typeof providers[number]
export interface WorkloadStatus {
  workload: string
  provider: Provider
  model: string
  free_slots: number
  windows: Guidance['usage']
  retry_at: string | null
  reason: string | null
}
function workloadName(name: string) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name))
    throw new TypeError('Invalid workload name')
  return name
}
export interface LeaseOptions {
  workload?: string
  provider: Provider | 'active' | (Provider | 'active')[]
  model?: string | Partial<Record<Provider, string>>
  slots?: number
  consumerRef?: string
  purpose?: string
  ttlSeconds?: number
  delivery?: 'gateway' | 'direct' | 'either'
}
export interface Usage { input_tokens: number; output_tokens: number; usd?: number }
export interface Guidance {
  capacity: 'plenty' | 'limited' | 'exhausted'
  max_slots: number; recommended_slots: number; message: string
  usage: {window: string; remaining_percent: number; resets_at: string}[]
  retry_at: string | null
}
export interface Grant {
  workload?: string
  lease_id: string; provider: Provider; model: string; slots_granted: number
  expires_at: string; renew_after: string
  credential: {delivery: 'gateway' | 'direct'; base_url: string; token: string; env: Record<string,string>; cli_config: Partial<Record<Provider,object>>}
  guidance: Guidance
  limits: {max_slots: number; period: string; tokens_cap?: number; usd_cap?: number; used_tokens: number; used_usd: number}
}
export interface ProviderCatalog {
  active: Provider
  providers: {provider: Provider; models: string[]; active: boolean; min_cli_version: string | null}[]
}
export interface Capacity {
  allowed: boolean; accounts_ready: number; open_leases: number; free_slots: number
  windows: Guidance['usage']; guidance: Guidance
}
export class LeaseError extends Error {
  constructor(readonly code: string, readonly status: number, readonly maxSlots?: number, readonly retryAt?: string) {
    super('Lease gateway: ' + code + ' (HTTP ' + status + ')')
  }
}
export class SlotsUnavailableError extends LeaseError {}
export class ProviderQuotaExhaustedError extends LeaseError {}
export class ProjectBudgetExhaustedError extends LeaseError {}
export class ProviderNotAllowedError extends LeaseError {}
const errors = new Map<string, typeof LeaseError>([
  ['slots_unavailable', SlotsUnavailableError], ['provider_quota_exhausted', ProviderQuotaExhaustedError],
  ['project_budget_exhausted', ProjectBudgetExhaustedError], ['provider_not_allowed', ProviderNotAllowedError],
  ['workload_not_allowed', LeaseError], ['workload_unavailable', LeaseError], ['model_not_allowed', LeaseError], ['invalid_credential', LeaseError]
])
function fields({consumerRef, ttlSeconds, ...rest}: Partial<LeaseOptions>) {
  return {...rest, consumer_ref: consumerRef, ttl_seconds: ttlSeconds}
}
export interface ReleaseOptions {usage?: Usage; exitCode?: number}
type Request = <T>(path: string, body?: object, key?: string) => Promise<T>
export interface RenewalHooks {onRenew?: (grant: Grant) => void; onLost?: () => void}

export class Lease {
  #request: Request
  #hooks: RenewalHooks
  #timer?: NodeJS.Timeout
  #expiry?: NodeJS.Timeout
  #lost = false
  #pending?: Promise<Grant>
  #release?: Promise<{usage: Usage}>
  #closed = false
  #path: string
  constructor(public current: Grant, request: Request, hooks: RenewalHooks) {
    this.#request = request
    this.#hooks = hooks
    this.#path = '/leases/' + encodeURIComponent(current.lease_id)
    this.#schedule()
  }
  #lose() {
    if (this.#closed || this.#lost) return
    this.#lost = true
    clearTimeout(this.#timer)
    clearTimeout(this.#expiry)
    this.#hooks.onLost?.()
  }
  #schedule(retry = false) {
    clearTimeout(this.#timer)
    if (this.#closed || this.#lost) return
    clearTimeout(this.#expiry)
    const now = Date.now()
    const remaining = Date.parse(this.current.expires_at) - now
    const untilRenew = Date.parse(this.current.renew_after) - now
    if (!Number.isFinite(remaining + untilRenew) || remaining <= 0) {
      this.#lose()
      return
    }
    this.#expiry = setTimeout(() => this.#lose(), remaining).unref()
    const delay = retry ? Math.min(5000, Math.max(200, remaining / 4)) : Math.max(50, untilRenew)
    this.#timer = setTimeout(() => {
      if (Date.now() >= Date.parse(this.current.expires_at)) this.#lose()
      else void this.renew().catch(() => {})
    }, Math.min(remaining, delay * (0.9 + Math.random() * 0.1)))
    this.#timer.unref()
  }
  renew(options: Partial<LeaseOptions> = {}): Promise<Grant> {
    if (this.#closed || this.#lost) return Promise.reject(new Error('Lease closed'))
    if (this.#pending) return this.#pending
    clearTimeout(this.#timer)
    this.#pending = this.#request<Grant>(this.#path + '/renew', fields(options)).then(grant => {
      this.current = grant
      this.#hooks.onRenew?.(grant)
      this.#schedule()
      return grant
    }).catch(error => {
      if (error instanceof LeaseError && [401,403,404,410].includes(error.status)) this.#lose()
      else this.#schedule(true)
      throw error
    }).finally(() => { this.#pending = undefined })
    return this.#pending
  }
  get() { return this.#request<{state: 'active'|'released'|'expired'|'revoked'; usage: Usage}>(this.#path) }
  release({usage, exitCode}: ReleaseOptions = {}) {
    this.#closed = true
    clearTimeout(this.#expiry)
    clearTimeout(this.#timer)
    return this.#release ??= Promise.resolve(this.#pending).catch(() => {}).then(() =>
      this.#request<{usage: Usage}>(this.#path + '/release', {usage, exit_code: exitCode})
    ).catch(error => { this.#release = undefined; throw error })
  }
}
export function createLeaseClient({url = process.env.HANDRAIL_AGENT_RUNTIME_URL, token = process.env.HANDRAIL_AGENT_RUNTIME_TOKEN}: {url?: string; token?: string} = {}) {
  if (!url || !token) throw new Error('Set HANDRAIL_AGENT_RUNTIME_URL and HANDRAIL_AGENT_RUNTIME_TOKEN')
  const base = url.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1'
  const request: Request = async (path, body, key) => {
    let response: Response
    try {
      response = await fetch(base + path, {method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: {Authorization: 'Bearer ' + token, 'X-Handrail-Lease-Contract': '1', 'Content-Type': 'application/json', ...(key && {'Idempotency-Key': key})},
        body: body ? JSON.stringify(body) : undefined})
    } catch { throw new Error('Lease gateway connection failed') }
    const payload = await response.json().catch(() => null)
    if (!response.ok) {
      const code = errors.has(payload?.code) ? payload.code : 'gateway_error'
      const Type = errors.get(code) ?? LeaseError
      throw new Type(code, response.status, typeof payload?.max_slots === 'number' ? payload.max_slots : undefined,
        Number.isFinite(Date.parse(payload?.retry_at)) ? new Date(payload.retry_at).toISOString() : undefined)
    }
    if (!payload) throw new Error('Invalid gateway response')
    return payload
  }
  return {
    async workload(name: string) {
      const result = await request<WorkloadStatus>('/workloads/' + workloadName(name))
      if (result.workload !== name || !providers.includes(result.provider) ||
          typeof result.model !== 'string' || !result.model ||
          !Number.isSafeInteger(result.free_slots) || result.free_slots < 0 ||
          !Array.isArray(result.windows) ||
          (result.retry_at !== null && !Number.isFinite(Date.parse(result.retry_at))) ||
          (result.reason !== null && typeof result.reason !== 'string'))
        throw new Error('Invalid workload response')
      return result
    },
    async lease(options: LeaseOptions, hooks: RenewalHooks = {}) {
      const {workload, provider, model} = options
      const key = (options.consumerRef || randomUUID()) + '/lease'
      if (workload === undefined)
        return new Lease(await request<Grant>('/leases', fields(options), key), request, hooks)
      workloadName(workload)
      if (typeof provider !== 'string' || provider === 'active' ||
          typeof model !== 'string' || !model || model === 'auto' ||
          (options.delivery !== undefined && options.delivery !== 'gateway'))
        throw new TypeError('Workloads require a specific provider, model and gateway delivery')
      // Keep the original route even on timer-driven renewal. A previous gateway
      // which ignores workload must never supply a usable general-pool lease.
      const pinned: Request = async <T>(path: string, body?: object, idempotencyKey?: string) => {
        const renew = path.endsWith('/renew')
        if (!renew && path !== '/leases') return request<T>(path, body, idempotencyKey)
        const change = body as Partial<LeaseOptions>
        if ((change.workload !== undefined && change.workload !== workload) ||
            (change.provider !== undefined && change.provider !== provider) ||
            (change.model !== undefined && change.model !== model) ||
            (change.delivery !== undefined && change.delivery !== 'gateway'))
          throw new TypeError('Cannot change workload route')
        const grant = await request<Grant>(path, {...body, workload, provider, model, delivery:'gateway'}, idempotencyKey)
        if (grant.workload !== workload || grant.provider !== provider || grant.model !== model ||
            grant.credential?.delivery !== 'gateway')
          throw new LeaseError('workload_not_allowed', 403)
        return grant as T
      }
      const grant = await pinned<Grant>('/leases', fields(options), workload + '/' + key)
      return new Lease(grant, pinned, hooks)
    },
    providers: () => request<ProviderCatalog>('/providers'),
    capacity: () => request<Record<Provider,Capacity>>('/capacity')
  }
}
