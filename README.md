# Handrail Lease SDK

Use a project’s Agent Runtime capability to acquire capacity from the inference gateway. The capability injects `HANDRAIL_AGENT_RUNTIME_URL` and `HANDRAIL_AGENT_RUNTIME_TOKEN` into the worker. Enable it for the consuming project and install the SDK in the worker image.

## Use it from another project

```sh
# Run inside the worker with the Agent Runtime capability enabled.
set -eu
export PATH="$PWD/node_modules/.bin:$PATH"
handrail-lease doctor
handrail-lease providers
handrail-lease capacity
handrail-lease exec codex --slots 1 \
  --consumer-ref "build/$CI_JOB_ID" \
  --purpose "Review the current diff" \
  -- codex exec "Summarize the current diff"
```

## Install in an image

Requires Node 22 or newer and Git. In the image’s npm project, replace FULL_COMMIT_SHA with the selected 40-character revision.

```sh
npm pkg set 'dependencies.@handrail/lease=git+https://git@github.com/c0x65o/handrail-lease-sdk.git#FULL_COMMIT_SHA'
npm install --package-lock-only
```

The literal username `git` keeps npm 10’s resolved URL on HTTPS. Leave the password absent. Check in the consuming package.json and package-lock.json. The Docker build copies both, runs `npm ci` and adds the installation’s `node_modules/.bin` to PATH. The SDK compiles as part of npm’s Git dependency preparation. It has zero runtime npm dependencies. Run `npm pack` in the SDK checkout to inspect the distribution.

For Python 3.9+ in a virtual environment, pin the same revision in the consuming requirements file:

```sh
python -m pip install 'handrail-lease @ git+https://github.com/c0x65o/handrail-lease-sdk.git@FULL_COMMIT_SHA'
```

## Node client

```js
import { createLeaseClient } from '@handrail/lease'
const client = createLeaseClient() // or { url, token }
const lease = await client.lease({
  provider: ['codex', 'claude_code'], model: 'auto', slots: 1,
  consumerRef: 'worker/build-123', purpose: 'review', ttlSeconds: 3600
})
try {
  const { provider, model, slots_granted } = lease.current
  console.log(provider, model, slots_granted)
  await lease.get()
} finally {
  await lease.release({ exitCode: 0 })
}
```

Use a distinct consumerRef per logical acquisition. Repeating it reuses its idempotency key. The client generates a random key when omitted. Both a gateway origin and a base ending in /v1 are accepted. `capacity()` and `providers()` return gateway metadata.

The handle renews near renew_after with jitter, retries transient failures before expiry, and exposes the latest grant through `current`. Call `renew({slots})` to request a change. A second argument to `client.lease(options, {onRenew, onLost})` receives renewal updates and signals loss of the lease. Read credentials only where needed. Release accepts optional usage with input_tokens, output_tokens and usd. Gateway errors expose status and code. SlotsUnavailableError carries maxSlots. ProviderQuotaExhaustedError and ProjectBudgetExhaustedError carry retryAt when supplied. ProviderNotAllowedError identifies policy rejection.

## CLI adapters

`handrail-lease exec <provider|active> [--model M] [--slots N] [--consumer-ref R] [--purpose P] -- <command...>` runs the supplied argv directly. Omit the command to start the selected CLI. Exec requests either delivery and follows the gateway’s selected provider. It checks the provider binary even for a custom command.

| Provider | Binary and built-in minimum | Child configuration |
| --- | --- | --- |
| codex | codex 0.172.0 | Writes private CODEX_HOME/config.toml selecting the granted model and model_providers.handrail. Uses OPENAI_BASE_URL, HANDRAIL_LEASE_TOKEN and the Responses wire API. |
| claude_code | claude 2.1.332 | Sets ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN and ANTHROPIC_MODEL. |
| grok_build | grok 1.0.41 | Sets XAI_BASE_URL and XAI_API_KEY from the lease. |
| antigravity | agy 1.5.15 | Supplies GOOGLE_GEMINI_BASE_URL and GEMINI_API_KEY for relay delivery. Direct delivery uses the gateway-provided GEMINI_API_KEY when available. |

The built-in minimums match the initial runtime image pins. Doctor uses the higher of these and the gateway’s per-provider floors. With both capability variables absent, doctor reports an offline check against built-in minimums. A configured but unreachable gateway fails the check. Doctor runs only version probes.

Exec creates a private temporary home, removes inherited provider settings, and excludes the project capability credential from the child. No login files are copied. It forwards termination signals to the child process group, reports the child’s exit code on release and removes the temporary home. Child stdout and stderr are piped through literal credential redaction. Programs requiring a terminal on stdout should use their headless mode in workers.

A running process cannot replace its environment. If renewal changes credentials, model or provider, or reduces the slot grant, exec signals the command to stop. The caller can start a new exec with a new consumer reference. Commands are never replayed automatically.

## Python

```python
from handrail_lease import create_lease_client
client = create_lease_client()
capacity = client.capacity()
grant = client.lease("active", slots=1, consumer_ref="worker/build-124")
try:
    grant = client.renew(grant["lease_id"])
finally:
    client.release(grant["lease_id"], exit_code=0)
```

Python uses the standard library, wire-format field names and explicit renewal. Schedule renewal using the grant’s renew_after timestamp for long-running work.

## Development

Run `npm ci --include=dev` and `npm test` with Node 22 and Python 3 on PATH. Tests launch a loopback gateway and temporary CLI executables.

### Pinned gateway workloads (Node)

Use `await client.workload('review')` to read configured provider, model,
slot availability, quota windows, retry time and reason without acquiring a
lease or issuing an inference request. Readiness describes gateway capacity
only. A provider entitlement requires separate evidence.

Pass `workload`, an explicit provider and an exact model to `client.lease`.
The gateway chooses the account according to its project policy. The SDK
requires a matching gateway grant on acquisition and renewal. Stop work on
`onLost` and release the lease in a finally block. Treat an unavailable
workload as unavailable even if the general provider pool has capacity.
