# Cloudflare Resource Patterns for Alchemy v2 and `cf`

## Contents

- Bootstrap Worker and Workflows
- D1 databases and migrations
- SQLite Durable Objects
- AI Gateway
- R2 buckets
- Cloudflare Access applications and policies
- Cloudflare Cache Rules (`http_request_cache_settings`)

## Bootstrap Worker and Workflows

- **DO** use `provisionBootstrapWorker(...)` from `@adrianhall/alchemy-cloudflare-utilities` in preference to raw `@alchemy.run/cloudflare` `Worker(...)` to declare the static throwaway bootstrap `Worker` shell in `infra/alchemy.run.ts`. It always sets `workersDev: false`, never declares `domain`, generates a deterministic inline ESM `script` returning HTTP `503` (`'Bootstrapping'`), exports stub `WorkflowEntrypoint` subclasses for any declared `workflows`, emits an `async queue(batch) { batch.retryAll({ delaySeconds: 60 }); }` handler when `hasQueueConsumers: true` (omitted when disabled) so unprocessed Queue batches are delayed for redelivery instead of acknowledged, and wires every stateful binding (D1, R2, Queues, DLQs, AI Gateway, etc.) plus `Workflow(...)` entries onto `env`:

```ts
import { provisionBootstrapWorker } from '@adrianhall/alchemy-cloudflare-utilities';

yield
  * provisionBootstrapWorker({
    id: 'MyDemoWorker',
    name: 'my-demo',
    bindings: {
      DB: database,
      STORAGE: bucket,
      WORK_QUEUE: queue
    },
    workflows: {
      MY_WORKFLOW: {
        id: 'MyWorkflow',
        className: 'MyWorkflow',
        workflowName: 'my-demo-workflow'
      }
    },
    hasQueueConsumers: true
  });
```

- **DO** pass explicit `id` (and `workflows.<BINDING>.id` when it differs from `className`) when adopting `provisionBootstrapWorker` on an existing stack so Alchemy updates in place instead of replacing the Worker or Workflows.
- **DO** declare Workflows in `workflows` (never raw `Workflow(...)` inside `bindings`) and set `hasQueueConsumers: true` whenever `cloudflare.config.ts` attaches Queue consumer triggers so the generated bootstrap script exports matching `WorkflowEntrypoint` stubs and an `async queue(batch) { batch.retryAll({ delaySeconds: 60 }); }` handler (the `queue` handler is omitted when `hasQueueConsumers` is `false` or omitted).
- **DO** supersede the bootstrap script immediately during `pnpm run deploy` using `deploy:worker`: `cf deploy --prebuilt --force` (`--force` overrides the Scripts-API conflict prompt on the first deploy after Alchemy creates the bootstrap script).
- **DO** review the teardown graph before `alchemy destroy`: Workflow registrations, Worker and then bound resources. Confirm retention requirements for all persistent data first.
- **DON'T** mutate the bootstrap Worker inputs after initial deploy unless necessary. Note that **changing the stub script itself** (either via `provisionBootstrapWorker` props or by upgrading `@adrianhall/alchemy-cloudflare-utilities` to a release that modifies the generated bootstrap script) causes Alchemy to plan an `update` on the bootstrap `Worker` and temporarily replace the live `cf`-deployed application. Always inspect `pnpm run plan:infra` and run `deploy:worker` (`cf deploy --prebuilt --force`) immediately after any `alchemy drift --repair` or bootstrap Worker update so the real bundle is restored.
- **DO** protect live Queue consumers before any disruptive repair (`alchemy drift --repair`) or stack update / package upgrade that plans a bootstrap `Worker` update:
  1. **Pause delivery** on every consumed Queue first (`cf queues edit <queue-id> --settings-delivery-paused=true`, or in the Cloudflare dashboard; paused queues keep accepting writes within their retention window).
  2. Run the repair or `deploy:infra`.
  3. **Restore application code** with `pnpm run deploy:worker` (`cf deploy --prebuilt --force`).
  4. **Verify** the restored Worker and consumer bindings are healthy.
  5. **Resume delivery** on each Queue (`cf queues edit <queue-id> --settings-delivery-paused=false`).
- **DO** understand finite retry budgets and DLQ handling for the bootstrap `queue(batch)` stub: `batch.retryAll({ delaySeconds: 60 })` (`BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS`) avoids acknowledging unprocessed messages and slows retry churn, but every redelivery still counts against the consumer's finite `max_retries` limit (default `3`, giving roughly 3 minutes before exhaustion at 60 seconds per retry). Messages that exhaust `max_retries` are sent to the configured dead-letter queue (`deadLetterQueue` / `dead_letter_queue`) — where they remain until manually inspected/replayed or until the DLQ retention period expires (4 days default on Workers Paid, 24 hours on Workers Free) — or are **permanently discarded** if no DLQ is configured. Configure a DLQ for production queues and pause delivery before planned disruptive repairs rather than relying solely on retry delays.

## D1 Databases and Migrations

- **DO** use Effect helpers in `@adrianhall/alchemy-cloudflare-utilities` in preference to the default ones from `@alchemy.run/cloudflare` where available (`provisionD1` over raw `D1.Database`).
- **DO** set `readReplication: { mode: 'disabled' }` whenever read-your-writes, authorization, optimistic concurrency, or idempotency matters (the default in `provisionD1` from `@adrianhall/alchemy-cloudflare-utilities`).
- **DO** keep a single `./migrations/*.sql` directory and let Alchemy apply migrations remotely via `provisionD1`:

```ts
import { provisionD1 } from '@adrianhall/alchemy-cloudflare-utilities';

const database =
  yield
  * provisionD1({
    id: 'AppDb',
    name: 'my-demo-db',
    migrations: './migrations'
  });
```

- **DO** pass an explicit `id` matching any existing `.alchemy/state` logical resource ID when adopting `provisionD1` on an existing stack so Alchemy updates in place instead of replacing the database.

- **DO** apply the same `./migrations` directory locally with `cf d1 migrations apply <LOCAL_ID> --local --mode development --dir ./migrations`, using a non-nil RFC 4122 UUID v4 placeholder (for example `11111111-1111-4111-8111-111111111111`; `cf` rejects all-zero UUIDs).
- **DON'T** mix local seed data into production `./migrations/*.sql`.

## SQLite Durable Objects

- **DO** declare SQLite Durable Objects in `cloudflare.config.ts` via `exports.durableObject({ storage: 'sqlite' })` and bind them with `bindings.durableObject({ worker: '<worker-name>', exportName: '<ClassName>' })`.
- **DO** always pass `worker` to `bindings.durableObject(...)` even for self-bound Durable Objects (`cf` schema validation rejects omitting `worker`).
- **DON'T** create a separate Alchemy resource for Durable Objects; `cf deploy --prebuilt --force` reconciles creation idempotently on top of the Alchemy bootstrap Worker while preserving SQLite state, and `alchemy destroy` deletes the Worker, custom domain/DNS record, and Durable Object namespace together.

## AI Gateway

- **DO** provision AI Gateway declaratively in Alchemy with authentication, Standard Billing (`workersAiBillingMode: 'postpaid'`), rate limiting, and sliding daily spend caps:

```ts
const gateway =
  yield
  * AI.Gateway('AppGateway', {
    id: 'my-demo',
    authentication: true,
    workersAiBillingMode: 'postpaid',
    cacheTtl: 0,
    collectLogs: true,
    logManagement: 100_000,
    logManagementStrategy: 'DELETE_OLDEST',
    rateLimitingInterval: 60,
    rateLimitingLimit: 100,
    rateLimitingTechnique: 'sliding',
    spendLimits: {
      enabled: true,
      rules: [{ limitType: 'cost', limit: 1, window: '1 day', technique: 'sliding' }]
    }
  });
```

- **DO** route supported AI calls through AI Gateway (enforced by `cf/require-ai-gateway`).

## R2 Buckets

- **DO** keep R2 private by default and consider an `abortMultipartUploadsTransition` lifecycle rule for incomplete uploads. Only use `forceDestroy: true` for explicitly disposable data; it permits deleting stored objects during teardown.

## Cloudflare Access Applications and Policies

- **DO** provision Access applications in Alchemy **before** deploying the real Worker (`deploy:infra` runs before `deploy:worker`), and tear them down together with the bootstrap Worker during `alchemy destroy`.
- **DO** use a `bypass` policy (`appLauncherVisible: false`, `include: ['everyone']`) only for intentionally public HTML/CSS front doors or public endpoints.
- **DO** use the environment and Access helpers from `@adrianhall/alchemy-cloudflare-utilities` inside `infra/alchemy.run.ts`:
  - `provisionPublicAccess({ prefix, name, hostname, paths?, policyName?, appLauncherVisible?, ids? })` creates `<prefix>-policy` (`decision: 'bypass'`, `include: ['everyone']`) and `<prefix>-application` (`appLauncherVisible: false` by default).
  - `provisionPrivateAccess({ prefix, name, hostname, paths?, accessConfig | (allowedIdps + emailDomain), policyName?, sessionDuration?, appLauncherVisible?, ids? })` creates `<prefix>-policy` (`decision: 'allow'`) and `<prefix>-application` with `allowedIdps`, `autoRedirectToIdentity` (`true` for one IdP, `false` for multiple IdPs), `httpOnlyCookieAttribute: true`, `sameSiteCookieAttribute: 'lax'`, and a bounded `sessionDuration` (default `'8h'`).
  - Both return `{ application, policy, applicationId, audience, policyId }`, so stacks compose public-only, private-only, or split public/private topologies cleanly:

```ts
const publicAccess =
  yield
  * provisionPublicAccess({
    prefix: 'my-demo-public',
    name: 'My Demo (Public Front Door)',
    policyName: 'My Demo Public Bypass',
    hostname
  });

const privateAccess =
  yield
  * provisionPrivateAccess({
    prefix: 'my-demo-private',
    name: 'My Demo',
    policyName: 'My Demo Authorized Users',
    hostname,
    paths: ['/app', '/app/*', '/api', '/api/*'],
    accessConfig
  });
```

- **DO** pass explicit `ids` (`{ application, policy }`) when adopting `provisionPublicAccess` or `provisionPrivateAccess` on an existing deployed stack whose logical IDs differ from `<prefix>-application` and `<prefix>-policy`.
- **DO** keep the domain-scoped default (`{ emailDomain: { domain } }`) and nonempty non-OTP `allowedIdps` requirement, and fail closed before provisioning whenever `CLOUDFLARE_IDP_LIST` is missing/empty or `CLOUDFLARE_IDP_DOMAIN` is missing (`undefined`), whitespace-only, or invalid.
- **DON'T** hardcode `include: ['everyone']` on an `allow` policy, leave `allowedIdps` empty, or disable `cf/no-overprovisioned-access-policy` repository-wide. Emit an authenticated `allow` policy with `include: ['everyone']` strictly via `resolvePrivateAccessConfig` when `process.env.CLOUDFLARE_IDP_DOMAIN === ''` (explicitly blank after `pnpm run setup` confirmation) AND paired with a validated, nonempty, non-OTP `allowedIdps` list.
- **DO** attach a reusable `Access.Policy` to the private `Access.Application` and keep it separate from the public front-page `bypass` application.
- **DO** use two Access applications when splitting a public front door from a protected app/API: one hostname-level `bypass` app and one path-specific `allow` app using `destinations` (default `${hostname}/app`, `${hostname}/app/*`, `${hostname}/api`, `${hostname}/api/*`).
- **DO** verify the Access JWT signature, issuer, audience, and expiry in Worker middleware before trusting identity claims.

## Cloudflare Cache Rules (`http_request_cache_settings`)

- **DO** provision demo Cache Rules via `provisionCacheRules(...)` and `cloudflareProviders()` from `@adrianhall/alchemy-cloudflare-utilities`, passing `zoneId = resolveCloudflareZoneId(process.env)` and the deployed `hostname = resolveAppHostname(workerName, process.env)`.
- **DON'T** use raw `@alchemy.run/cloudflare` `Ruleset.Ruleset` for `http_request_cache_settings` on a shared demo zone (`CLOUDFLARE_DOMAIN`): `Ruleset.Ruleset` calls `PUT` on the zone phase entrypoint and overwrites rules owned by other demos or operators.
- **DO** rely on `CacheRuleProvider` (wired automatically by `cloudflareProviders()`), which bootstraps the `http_request_cache_settings` entrypoint only if missing (`POST /zones/{zone_id}/rulesets`) and otherwise performs serialized single-rule `POST`, `PATCH`, and `DELETE` calls keyed by rule ID / deterministic `ref` (`demos-<prefix>-cache-bypass`, `demos-<prefix>-cache-allow`).
- **DO** scope every Cache Rule strictly to `http.host eq "<hostname>"`:
  - **Bypass `/api` and `/api/*`:** `action: "set_cache_settings"` with `action_parameters: { cache: false }`.
  - **Cache `/`, `/app`, and `/app/*`:** `action: "set_cache_settings"` with `action_parameters: { cache: true, edge_ttl: { mode: "bypass_by_default" }, browser_ttl: { mode: "respect_origin" } }`.
- **DO** keep `edge_ttl.mode` on `bypass_by_default` (or `respect_origin`) and **DON'T** set `edge_ttl.mode: 'override_origin'` on Access-protected paths (`/app`, `/app/*`): `override_origin` ignores `Cache-Control: no-store` / `private` and `Set-Cookie`, which would risk caching Access redirects or authenticated responses across sessions. With `bypass_by_default` + `browser_ttl: { mode: 'respect_origin' }`, static assets with `Cache-Control: public, ...` cache safely while Access `302` redirects and Worker `Cache-Control: no-store` responses are never cached.
- **DO** ensure the account API token has **Zone -> Cache & Performance -> Cache Settings -> Edit** (API permission group `Cache Settings Write`, referred to as `Zone -> Cache Rules -> Edit` in older Cloudflare docs), declared in `cloudflare.permissions.jsonc` and checked by `pnpm run setup`.
- **DO** export `cacheRulesetId`, `cacheBypassRuleId`, and `cacheAllowRuleId` in stack outputs and verify during teardown that the demo's rules are absent from the shared zone entrypoint without disturbing other rules:

```bash
cf rulesets entrypoint get http_request_cache_settings --zone "$CLOUDFLARE_ZONE_ID"
```

- **DO** recover Cache Rules deleted out-of-band (dashboard edits, manual API calls) with `alchemy drift --repair --config infra/alchemy.run.ts --stage prod --no-input`, followed immediately by `pnpm run deploy:worker` (`cf deploy --prebuilt --force`) because `alchemy drift --repair` also sees the `cf`-deployed Worker as drifted from the throwaway bootstrap script. If the Worker has live Queue consumers, pause Queue delivery first, run drift repair, restore and verify the application Worker, then resume delivery. `deploy` converges only the props in the stack program, so a rule deleted behind Alchemy's back reports `noop` until a drift check observes it (`CacheRuleProvider.read` reports the rule missing and drift re-creates just that rule). The next `deploy` refreshes `__stack_output__.json` with the replacement rule ID.
- **DO** expect teardown to leave the zone's `http_request_cache_settings` entrypoint ruleset in place with zero demo rules: the entrypoint is shared zone infrastructure, so `delete` removes only the rules this stack created.
