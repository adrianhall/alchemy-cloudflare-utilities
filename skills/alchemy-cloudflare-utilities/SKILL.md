---
name: alchemy-cloudflare-utilities
description: Authors, builds, deploys, and tears down Cloudflare Workers applications using Alchemy v2 stacks and the cf CLI. Use when creating or modifying infra/alchemy.run.ts, infra/stack-outputs.ts, cloudflare.config.ts, demo deploy or teardown scripts, or troubleshooting Alchemy and cf resource ownership, D1 migrations, Queues and dead-letter queues, Durable Objects, AI Gateway, R2, Access policies, Cache Rules, or Worker secrets.
---

# Deploying Workers with Alchemy v2 and `cf`

Use `@adrianhall/alchemy-cloudflare-utilities` with Alchemy v2 and the `cf` CLI. For the initial release, install `github:adrianhall/alchemy-cloudflare-utilities#0.0.1` as a development dependency alongside `alchemy`, `@alchemy.run/cloudflare`, `effect`, `@effect/platform-node`, `dotenv`, and `zod`. Check the package peer ranges first.

## Ownership Split

- **DO** split Cloudflare resource lifecycles cleanly between Alchemy and `cf`:
  - **Alchemy (`infra/alchemy.run.ts`)** owns stateful resources, Access policies, hostname-scoped Cache Rules, a static bootstrap Worker and Workflow registrations. Wire bindings through `env` for reverse dependency teardown. Preserve stored data by default. Only enable `forceDestroy` for explicitly disposable buckets.
  - **`cf` (`cloudflare.config.ts`)** owns Worker builds, production code/asset/binding/trigger/domain/SQLite Durable Object deployments (`cf deploy --prebuilt --force`, superseding the bootstrap Worker), local development (`cf dev`), and read-only account inventory.
- **DON'T** declare custom domains (`domain`), SQLite Durable Objects, Queue consumers, or real application bundles inside the Alchemy bootstrap `Worker` — keep the Alchemy Worker strictly a static, immutable throwaway stub (`workersDev: false`) so subsequent `alchemy deploy` runs stay `noop` and never fight `cf deploy --prebuilt --force`.
- **DON'T** introduce Wrangler (`wrangler` or `wrangler.jsonc`).

## Look Up Current APIs

- **DO** check live Cloudflare documentation via `cloudflare-docs:search_cloudflare_documentation` or `cf docs search` before using product APIs, bindings, or CLI flags.
- **DO** discover `cf` commands with `cf cli search "<task>"` and verify request shapes with `cf schema <command>`.
- **DO** verify Alchemy resource signatures against the installed `@alchemy.run/cloudflare` TypeScript types and [alchemy.run](https://alchemy.run/).

## Example Application Scripts

Use `run-s` from `npm-run-all2` (never `&&`) and always invoke via `pnpm run <script>`:

```jsonc
{
  "scripts": {
    "build": "vp build",
    "build:deploy": "<APP>_REQUIRE_STACK_OUTPUTS=true vp build",
    "plan:infra": "CI=true alchemy plan --config infra/alchemy.run.ts --stage prod --no-input",
    "deploy": "run-s deploy:infra build:deploy deploy:worker",
    "deploy:infra": "CI=true alchemy deploy --config infra/alchemy.run.ts --stage prod --yes --no-input",
    "deploy:worker": "cf deploy --prebuilt --force",
    "teardown": "run-s teardown:infra",
    "teardown:infra": "CI=true alchemy destroy --config infra/alchemy.run.ts --stage prod --yes --no-input"
  }
}
```

## Deploy and Teardown Workflows

Confirm scope and human authorization before running any remote plan, deploy, or teardown.

### Deploy Checklist

```text
Deploy Progress:
- [ ] Step 1: Confirm target account and baseline inventory (read-only `cf` commands)
- [ ] Step 2: Run `pnpm run check` and fix all errors
- [ ] Step 3: Run `deploy:infra` to provision stateful bindings, Access, Cache Rules, and the static bootstrap Worker (+ Workflows)
- [ ] Step 4: Run `build:deploy` so Zod validates persisted Alchemy stack outputs
- [ ] Step 5: Run `deploy:worker` (`cf deploy --prebuilt --force`, receiving Workers before calling Workers) to supersede the bootstrap script with the real bundle, assets, custom domain, triggers, and SQLite Durable Objects
```

### Teardown Checklist

```text
Teardown Progress:
- [ ] Step 1: Confirm backups, data retention, stack, stage and authorization before running `teardown` (`teardown:infra` / `alchemy destroy`). Drain active Queues (inspect backlog with `cf queues metrics get <queue-id>` and DLQ entries with `cf queues messages peek <queue-id>`; purge only if discarding messages is intended) and review dependent Workflows, Workers and bound resources.
- [ ] Step 2: Verify resource absence via read-only `cf` inventory — including Workers, Workflows, Queues (`cf queues list`), R2, D1, Access, and Cache Rules (`cf rulesets entrypoint get http_request_cache_settings --zone "$CLOUDFLARE_ZONE_ID"`) — never trust exit 0 alone
```

## Drift Recovery and Bootstrap Worker Hazard

- **DO** keep the bootstrap `Worker` props in `infra/alchemy.run.ts` static after initial deploy so subsequent `alchemy deploy` runs plan `noop` and never overwrite the live `cf`-deployed Worker.
- **DO** remember that **changing the bootstrap Worker stub itself** — whether by editing `provisionBootstrapWorker` inputs or upgrading `@adrianhall/alchemy-cloudflare-utilities` to a version whose generated stub script changed — causes `alchemy plan` / `alchemy deploy` to plan an `update` on the bootstrap `Worker` and temporarily replace the live `cf`-deployed application. Inspect `pnpm run plan:infra` before applying upgrades or stack edits.
- **DO** run `alchemy drift --repair --config infra/alchemy.run.ts --stage prod --no-input` to recover stateful/control-plane resources deleted or mutated out-of-band (such as Cache Rules). `deploy` converges only the stack program's props, so it reports `noop` for a resource that vanished behind Alchemy's back.
- **DO** immediately follow any `alchemy drift --repair` (or any stack change / package upgrade that triggers an `update` on the bootstrap `Worker`) with `pnpm run deploy:worker` (`cf deploy --prebuilt --force`): `alchemy drift` has no `--exclude` flag, so repairing drift can detect the live `cf`-deployed Worker as drifted from the throwaway bootstrap script and attempt to re-upload the stub.
- **DO** follow a safe pause-restore-verify-resume sequence whenever a Worker has live Queue consumers and you are about to run a disruptive repair (`alchemy drift --repair`) or any stack update / package upgrade that plans a bootstrap `Worker` update:
  1. **Pause delivery** on every Queue consumed by the Worker before running Alchemy (for example `cf queues edit <queue-id> --settings-delivery-paused=true` or via the Cloudflare dashboard; paused queues keep accepting new messages subject to their retention period).
  2. Run the repair or infrastructure update (`alchemy drift --repair` or `pnpm run deploy:infra`).
  3. **Restore application code** immediately with `pnpm run deploy:worker` (`cf deploy --prebuilt --force`).
  4. **Verify** the restored Worker is live and healthy (HTTP endpoints, bindings, and consumer configuration) before unpausing.
  5. **Resume delivery** on each paused Queue (`cf queues edit <queue-id> --settings-delivery-paused=false`).
- **DO** configure a dead-letter queue (`deadLetterQueue` / `dead_letter_queue`) and account for finite retry budgets: when `hasQueueConsumers: true`, the bootstrap stub runs `batch.retryAll({ delaySeconds: 60 })` so it never acknowledges unprocessed batches, **but** every redelivery still consumes the consumer's finite `max_retries` budget (default `3`, roughly 3 minutes at 60 seconds per retry). Messages that exhaust `max_retries` while the stub is active move to the configured DLQ — or are **permanently deleted** if no DLQ is configured. DLQ messages are not replayed automatically and expire after the DLQ's message retention period (4 days default on Workers Paid, 24 hours on Workers Free) unless inspected or replayed. Treat the 60-second retry delay as a safety net for brief windows, not a substitute for pausing delivery before planned repairs.
- **DON'T** assume `deploy` re-creates out-of-band deletions; providers implement `read` (Cache Rules, for example) specifically so `drift` can observe and repair them.

## Shared Infrastructure Utilities (`@adrianhall/alchemy-cloudflare-utilities`)

- **DO** use `@adrianhall/alchemy-cloudflare-utilities` in your project’s `devDependencies` for Node-only infrastructure helpers:
  - `loadRepoRootEnv(import.meta.dirname)` — locates and loads repository-root `.env` quietly.
  - `resolveAppHostname(workerName, process.env)` — builds `<workerName>.<CLOUDFLARE_DOMAIN>` and fails closed on missing or placeholder values.
  - `resolveCloudflareZoneId(process.env)` — validates and normalizes `CLOUDFLARE_ZONE_ID` (32-hex Cloudflare zone ID) and fails closed on missing or placeholder values.
  - `resolvePrivateAccessConfig(process.env)` — canonical fail-closed parser for `CLOUDFLARE_IDP_LIST` and `CLOUDFLARE_IDP_DOMAIN` (also shared with `scripts/` via `@adrianhall/alchemy-cloudflare-utilities/access`).
  - `cloudflareProviders()` — composes `@alchemy.run/cloudflare`'s `providers()` with `CacheRuleProvider()` so a `Stack` can provision standard Cloudflare resources alongside shared-zone-safe Cache Rules.
  - `createStackOutputsReader(...)` — Zod-validated `.alchemy/state/<stack>/<stage>/__stack_output__.json` reader factory.
- **DON'T** import `@adrianhall/alchemy-cloudflare-utilities` from `src/worker/*` or `src/client/*` (strictly `infra/*`, `cloudflare.config.ts`, and `scripts/*`).

## Optional Effect Helpers (`@adrianhall/alchemy-cloudflare-utilities`)

- **DO** use Effect helpers in `@adrianhall/alchemy-cloudflare-utilities` in preference to the default ones from `@alchemy.run/cloudflare` where available (`provisionBootstrapWorker` over raw `Worker(...)`, `provisionD1` over raw `D1.Database`, `provisionQueue` over raw `Queues.Queue`, `provisionPublicAccess` / `provisionPrivateAccess` over raw `Access.*`, and `provisionCacheRules` over raw `Ruleset.Ruleset`).
- **DO** fall back to raw `@alchemy.run/cloudflare` resource constructors (such as `AI.Gateway` or `R2.Bucket`) only for resources that do not yet have a helper in `@adrianhall/alchemy-cloudflare-utilities`.
- **DON'T** use raw `@alchemy.run/cloudflare` `Ruleset.Ruleset` for zone Cache Rules (`http_request_cache_settings`) — it calls `PUT` on the shared zone entrypoint and clobbers other demos' and operators' rules. Use `provisionCacheRules(...)` with `cloudflareProviders()` instead.

Available helpers (each returns an Alchemy `Effect` yielded inside `gen(function* () { ... })`):

- **`provisionBootstrapWorker({ id?, name, compatibilityDate?, compatibilityFlags?, bindings?, workflows?, hasQueueConsumers? })`**: Preferred helper over raw `Worker(...)`. Provisions a static throwaway bootstrap `Cloudflare.Worker` (always `workersDev: false`, never setting `domain`, default logical ID `'AppWorker'`, default compatibility `'2026-12-17'` + `['nodejs_compat']`) with a deterministic HTTP `503` (`'Bootstrapping'`) inline ESM script, stub `WorkflowEntrypoint` subclasses for any `workflows`, an `async queue(batch) { batch.retryAll({ delaySeconds: 60 }); }` handler when `hasQueueConsumers: true` (omitted when disabled, requesting 60-second delayed batch redelivery instead of acknowledging unprocessed messages), and all provided `bindings` + `Workflow(...)` entries wired onto `env` for strict reverse-dependency teardown (`Workflows -> Worker -> stateful bindings`).
- **`provisionD1({ id?, name, migrations?, readReplication?, ... })`**: Provisions a `Cloudflare.D1Database` with `readReplication: { mode: 'disabled' }` by default and optional declarative `./migrations`.
- **`provisionQueue({ id?, name, jurisdiction?, messageRetentionPeriod?, deliveryDelay?, deliveryPaused?, deadLetterQueue? })`**: Provisions a primary `Cloudflare.Queues.Queue` (default logical ID `'AppQueue'`) and an optional companion dead-letter queue (`deadLetterQueue: true` or `{ id?, name?, jurisdiction?, messageRetentionPeriod?, deliveryDelay?, deliveryPaused? }`; defaults to `<primaryId>Dlq` and `<primaryName>-dlq` in the same jurisdiction). Rejects logical ID, physical name, and jurisdiction collisions. Returns `{ queue, queueId, queueName, deadLetterQueue, deadLetterQueueId, deadLetterQueueName }` (narrowed to non-undefined DLQ fields when `deadLetterQueue` is enabled). Provisioning a DLQ does not route failed messages on its own — wire `triggers.queue({ name, deadLetterQueue, maxRetries, retryDelay })` in `cloudflare.config.ts`.
- **`provisionPublicAccess({ prefix, name, hostname, paths?, policyName?, appLauncherVisible?, ids? })`**: Provisions `<prefix>-policy` (`decision: 'bypass'`, `include: ['everyone']`) and `<prefix>-application` (`appLauncherVisible: false` by default). Omit `paths` for a hostname-level bypass, or pass `paths` for path-scoped `destinations`. Returns `{ application, policy, applicationId, audience, policyId }`.
- **`provisionPrivateAccess({ prefix, name, hostname, paths?, accessConfig | (allowedIdps + emailDomain), policyName?, sessionDuration?, appLauncherVisible?, autoRedirectToIdentity?, ids? })`**: Provisions `<prefix>-policy` (`decision: 'allow'`) and `<prefix>-application` with hardened cookie attributes (`httpOnlyCookieAttribute: true`, `sameSiteCookieAttribute: 'lax'`), validated `allowedIdps`, `autoRedirectToIdentity`, and bounded `sessionDuration` (default `'8h'`). Returns `{ application, policy, applicationId, audience, policyId }`.
- **`provisionCacheRules({ prefix, name, hostname, zoneId, bypassPaths?, cachePaths?, edgeTtl?, browserTtl?, ids? })`**: Provisions two shared-zone-safe `Demos.Cloudflare.CacheRule` resources strictly scoped to `http.host eq "<hostname>"`: `<prefix>-cache-bypass-rule` (`cache: false` for `/api`, `/api/*`) and `<prefix>-cache-allow-rule` (`cache: true` with `edge_ttl: { mode: 'bypass_by_default' }` and `browser_ttl: { mode: 'respect_origin' }` for `/`, `/app`, `/app/*`). Requires `cloudflareProviders()` on the `Stack` and **Zone -> Cache & Performance -> Cache Settings -> Edit** (`Cache Settings Write`) API token permission. Returns `{ bypassRule, cacheRule, rulesetId, bypassRuleId, cacheRuleId }`.

```ts
const database =
  yield
  * provisionD1({
    id: 'MyDemoDb',
    name: 'my-demo-db',
    migrations: './migrations'
  });

const jobs =
  yield
  * provisionQueue({
    id: 'MyDemoJobsQueue',
    name: 'my-demo-jobs',
    deadLetterQueue: true
  });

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

const cacheRules =
  yield
  * provisionCacheRules({
    prefix: 'my-demo',
    name: 'My Demo',
    hostname,
    zoneId
  });

yield
  * provisionBootstrapWorker({
    id: 'MyDemoWorker',
    name: 'my-demo',
    bindings: {
      DB: database,
      JOBS_QUEUE: jobs.queue,
      JOBS_DLQ: jobs.deadLetterQueue
    },
    hasQueueConsumers: true
  });
```

## Reference Guides

Read these files only when working on the corresponding area:

- **Config, outputs, local dev, and secrets**: See [reference/config-and-outputs.md](reference/config-and-outputs.md) for `localState()`, `loadRepoRootEnv`, Zod `createStackOutputsReader` in `infra/stack-outputs.ts`, `cloudflare.config.ts` `mode` handling, Vite `server.fs.deny` isolation, and `bindings.secret()` allowlisting.
- **Cloudflare resource patterns**: See [reference/resources.md](reference/resources.md) for `provisionBootstrapWorker` (and Workflows), `provisionD1` and D1 migrations, `provisionQueue` (Cloudflare Queues and dead-letter queues), SQLite Durable Objects, AI Gateway, R2 buckets, `provisionPublicAccess` / `provisionPrivateAccess` Access applications and policies, and shared-zone-safe `provisionCacheRules` (`http_request_cache_settings`).
