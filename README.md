# `@adrianhall/alchemy-cloudflare-utilities`

Provision Cloudflare resources with Alchemy v2, validate stack outputs with Zod, and deploy application code with the `cf` CLI.

> **Node-only boundary:** Import `@adrianhall/alchemy-cloudflare-utilities` strictly from `infra/*`, `cloudflare.config.ts`, and `scripts/*`. Never import it from `src/worker/*` or `src/client/*` (Worker bundles target `workerd` and `@cloudflare/vite-plugin` adds `cloudflare.config.ts` dependencies to Vite's `server.fs.deny` list).

## Installation

Use Node.js 26.15+ and pnpm. Add this GitHub tag and the peers needed for the main entry point to your application, then run `pnpm install`:

```json
{
  "devDependencies": {
    "@alchemy.run/cloudflare": "^2.0.0-beta.85",
    "@adrianhall/alchemy-cloudflare-utilities": "github:adrianhall/alchemy-cloudflare-utilities#0.0.1",
    "@effect/platform-node": "~4.2.1",
    "alchemy": "^2.0.0-beta.85",
    "dotenv": "^18.0.10",
    "effect": "~4.2.0",
    "zod": "^4.6.7"
  }
}
```

For zero-dependency Access environment parsing (such as repository scripts that do not install `alchemy`, `effect`, or `zod`), import from the `@adrianhall/alchemy-cloudflare-utilities/access` subpath.

The Git tag includes compiled ESM and types. No install script is required. The [agent skill](skills/alchemy-cloudflare-utilities/SKILL.md) ships in `skills/alchemy-cloudflare-utilities/`. If pnpm reports that skills are awaiting approval, review this package's skill with `pnpm approve`. To install it separately, run `pnpm dlx skills add adrianhall/alchemy-cloudflare-utilities --skill alchemy-cloudflare-utilities`.

## Development

Run `nvm use`, `pnpm install --frozen-lockfile`, `pnpm run check`, `pnpm run test`, and `pnpm run build`. Commit the rebuilt `dist/` files before tagging the version in `package.json`. Tests run locally without Cloudflare credentials.

To run the same artifact and packaging gates used in CI locally, run `pnpm run verify:dist` (rebuilds `dist/` and fails on stale, missing, or unexpected tracked or untracked `dist/` files) and `pnpm run verify:package` (verifies `pnpm pack` contents and runs clean consumer smoke tests with install scripts disabled).

### Continuous Integration and Branch Protection

The [CI workflow](.github/workflows/ci.yml) runs on all pushes to `main` and all pull requests targeting `main` without path filters, using read-only `contents: read` permissions, Node.js from `.nvmrc`, pinned pnpm from `package.json`, a frozen lockfile install, and no Cloudflare credentials.

The default branch (`main`) is protected by the active GitHub repository ruleset **`Protect main`** (tracked in [`.github/rulesets/protect-main.json`](.github/rulesets/protect-main.json)):

- **Required pull request and solo-maintainer merge policy:** Every change to `main` must be submitted via a pull request (merge, squash, or rebase). `required_approving_review_count` is `0` (`require_code_owner_review: false`, `require_last_push_approval: false`, `dismiss_stale_reviews_on_push: false`) so a solo maintainer is never blocked by an unavailable second reviewer.
- **Required status check and up-to-date branch:** Pull requests require the single passing status check **`ci-pass`** from GitHub Actions (`integration_id: 15368`) and must be current with `main` (`strict_required_status_checks_policy: true`) before merging. `ci-pass` always runs and fails if any mandatory job (`check`, `test`, `build`, or `package`) fails, is skipped, or is cancelled.
- **Blocked destructive operations:** Direct pushes, force pushes (`non_fast_forward`), and branch deletion (`deletion`) are blocked on `main`.
- **Emergency bypass:** No standing bypass actors are configured (`bypass_actors: []`), so even the repository administrator cannot accidentally push directly to `main` or merge failing/pending CI. For a genuine break-glass emergency, the repository administrator can temporarily set enforcement to `disabled` in **Settings -> Rules -> Rulesets -> Protect main** (or via the GitHub Rulesets API), complete the emergency fix, and immediately restore `enforcement: "active"` with `bypass_actors: []`.
- **Recovery procedure:** If the `Protect main` ruleset is disabled, altered, or deleted, reapply the canonical definition from `.github/rulesets/protect-main.json` and verify enforcement through the GitHub API:

```bash
# Re-apply to an existing ruleset ID (look up ID with `gh api repos/adrianhall/alchemy-cloudflare-utilities/rulesets`)
gh api --method PUT repos/adrianhall/alchemy-cloudflare-utilities/rulesets/<ruleset-id> \
  --input .github/rulesets/protect-main.json

# Or recreate the ruleset if it was deleted
gh api --method POST repos/adrianhall/alchemy-cloudflare-utilities/rulesets \
  --input .github/rulesets/protect-main.json

# Verify main reports protected=true and all expected rules are active
gh api repos/adrianhall/alchemy-cloudflare-utilities/branches/main --jq '{name, protected}'
gh api repos/adrianhall/alchemy-cloudflare-utilities/rules/branches/main
```

## Usage

### Provisioning a demo stack (`infra/alchemy.run.ts`)

Both `provisionPublicAccess` and `provisionPrivateAccess` create a paired `<prefix>-policy` (`Cloudflare.Access.Policy`) and `<prefix>-application` (`Cloudflare.Access.Application`) resource. Each accepts `hostname` and an optional `paths` array (omit `paths` for a hostname-wide application), and `provisionPrivateAccess` accepts either a resolved `accessConfig` from `resolvePrivateAccessConfig(process.env)` or explicit `allowedIdps` and `emailDomain` fields.

`provisionCacheRules` creates two shared-zone-safe `Demos.Cloudflare.CacheRule` resources (`<prefix>-cache-bypass-rule` and `<prefix>-cache-allow-rule`) scoped strictly to `http.host eq "<hostname>"` using single-rule CRUD on the zone's `http_request_cache_settings` entrypoint ruleset so other demos' and operators' rules are never overwritten or deleted. Pass `cloudflareProviders()` to `Stack(...)` to register `CacheRuleProvider` alongside `@alchemy.run/cloudflare`'s providers.

`provisionQueue` provisions a primary `Cloudflare.Queues.Queue` resource and an optional companion dead-letter queue (`deadLetterQueue: true` or an options object). By default, the primary logical ID is `'AppQueue'`, the dead-letter logical ID is `<primaryId>Dlq`, and the dead-letter physical name is `<primaryName>-dlq` in the same jurisdiction as the primary queue. Pass explicit `id` and `deadLetterQueue: { id, name }` overrides to adopt existing queues; collisions between primary and dead-letter IDs, names, or jurisdictions are rejected before provisioning. Provisioning a second queue alone does **not** route failed messages — configure consumer triggers, retry limits, and `deadLetterQueue` routing in `cloudflare.config.ts`.

`provisionBootstrapWorker` creates a temporary Worker that responds with HTTP 503 and has no public domain. Set `hasQueueConsumers: true` only when `cloudflare.config.ts` attaches Queue consumer triggers to that Worker (omit it or keep `false` for producer-only Workers). When `hasQueueConsumers: true`, the stub exports `async queue(batch) { batch.retryAll({ delaySeconds: 60 }); }` so unprocessed Queue batches are scheduled for delayed redelivery instead of being acknowledged (the `queue` handler is omitted when disabled). After provisioning — or after any `alchemy drift --repair` or stack update/package upgrade that changes the bootstrap stub and triggers a Worker update — build the application and use `cf deploy --prebuilt --force` to restore the real Worker; for Workers with live Queue consumers, pause delivery first, restore and verify the application Worker, then resume delivery. At teardown, drain or inspect queued and dead-letter messages first, then let Alchemy's dependency graph remove Workflows, the Worker (detaching consumers), and its stateful bindings in reverse order.

```typescript
import { Stack } from 'alchemy';
import { localState } from 'alchemy/State';
import { gen } from 'effect/Effect';
import {
  cloudflareProviders,
  loadRepoRootEnv,
  provisionBootstrapWorker,
  provisionCacheRules,
  provisionD1,
  provisionPrivateAccess,
  provisionPublicAccess,
  provisionQueue,
  resolveCloudflareZoneId,
  resolveAppHostname,
  resolvePrivateAccessConfig
} from '@adrianhall/alchemy-cloudflare-utilities';

loadRepoRootEnv(import.meta.dirname);

export default Stack(
  'my-demo',
  { providers: cloudflareProviders(), state: localState() },
  gen(function* () {
    const hostname = resolveAppHostname('my-demo', process.env);
    const zoneId = resolveCloudflareZoneId(process.env);
    const accessConfig = resolvePrivateAccessConfig(process.env);

    const database = yield* provisionD1({
      id: 'MyDemoDb',
      name: 'my-demo-db',
      migrations: './migrations'
    });

    const jobs = yield* provisionQueue({
      id: 'MyDemoJobsQueue',
      name: 'my-demo-jobs',
      deadLetterQueue: true
    });

    const publicAccess = yield* provisionPublicAccess({
      prefix: 'my-demo-public',
      name: 'My Demo (Public Front Door)',
      policyName: 'My Demo Public Bypass',
      hostname
    });

    const privateAccess = yield* provisionPrivateAccess({
      prefix: 'my-demo-private',
      name: 'My Demo',
      policyName: 'My Demo Authorized Users',
      hostname,
      paths: ['/app', '/app/*', '/api', '/api/*'],
      accessConfig
    });

    const cacheRules = yield* provisionCacheRules({
      prefix: 'my-demo',
      name: 'My Demo',
      hostname,
      zoneId
    });

    yield* provisionBootstrapWorker({
      id: 'MyDemoWorker',
      name: 'my-demo',
      bindings: {
        DB: database,
        JOBS_QUEUE: jobs.queue,
        // Bind the DLQ on the bootstrap Worker so `alchemy destroy` deletes the Worker
        // (and detaches its consumer trigger referencing the DLQ) before deleting either queue.
        JOBS_DLQ: jobs.deadLetterQueue
      },
      // Set `true` because `cloudflare.config.ts` attaches a Queue consumer trigger to this Worker.
      // Omit (or set `false`) for producer-only Workers.
      hasQueueConsumers: true
    });

    return {
      databaseId: database.databaseId,
      databaseName: database.databaseName,
      jobsQueueId: jobs.queueId,
      jobsQueueName: jobs.queueName,
      jobsDeadLetterQueueId: jobs.deadLetterQueueId,
      jobsDeadLetterQueueName: jobs.deadLetterQueueName,
      hostname,
      publicAccessAppId: publicAccess.applicationId,
      publicAccessPolicyId: publicAccess.policyId,
      privateAccessAppId: privateAccess.applicationId,
      privateAccessAudience: privateAccess.audience,
      privateAccessPolicyId: privateAccess.policyId,
      cacheRulesetId: cacheRules.rulesetId,
      cacheBypassRuleId: cacheRules.bypassRuleId,
      cacheAllowRuleId: cacheRules.cacheRuleId
    };
  })
);
```

### Reading persisted stack outputs (`infra/stack-outputs.ts`)

```typescript
import path from 'node:path';
import { z } from 'zod';
import { createStackOutputsReader } from '@adrianhall/alchemy-cloudflare-utilities';

export const stackOutputsSchema = z.strictObject({
  databaseId: z.uuid(),
  databaseName: z.string().min(1),
  jobsQueueId: z.string().min(1),
  jobsQueueName: z.string().min(1),
  jobsDeadLetterQueueId: z.string().min(1),
  jobsDeadLetterQueueName: z.string().min(1),
  hostname: z.string().min(1),
  publicAccessAppId: z.string().min(1),
  publicAccessPolicyId: z.string().min(1),
  privateAccessAppId: z.string().min(1),
  privateAccessAudience: z.string().min(1),
  privateAccessPolicyId: z.string().min(1),
  cacheRulesetId: z.string().min(1),
  cacheBypassRuleId: z.string().min(1),
  cacheAllowRuleId: z.string().min(1)
});

export const readStackOutputs = createStackOutputsReader({
  appDir: path.resolve(import.meta.dirname, '..'),
  stackName: 'my-demo',
  stage: 'prod',
  schema: stackOutputsSchema,
  packageName: '@example/my-demo'
});
```

### Wiring Queue producers, consumers, and DLQ routing (`cloudflare.config.ts`)

Alchemy provisions the physical queues, while `cf` owns producer bindings, consumer triggers, batching, finite retry limits, and dead-letter routing:

```typescript
import { bindings, defineConfig, triggers } from 'cf/config';
import { readStackOutputs } from './infra/stack-outputs.ts';

export default defineConfig(({ mode }) => {
  const isLocal = mode === 'development' || mode === 'test';
  const outputs = isLocal
    ? undefined
    : readStackOutputs({ required: process.env.MY_DEMO_REQUIRE_STACK_OUTPUTS === 'true' });
  const jobsQueueName = outputs?.jobsQueueName ?? 'my-demo-jobs';
  const jobsDeadLetterQueueName = outputs?.jobsDeadLetterQueueName ?? 'my-demo-jobs-dlq';

  return {
    worker: {
      name: 'my-demo',
      compatibilityDate: '2026-12-17',
      compatibilityFlags: ['nodejs_compat'],
      entrypoint: './src/worker/index.ts',
      env: {
        // Producer binding used by fetch() / scheduled() handlers to enqueue work
        JOBS_QUEUE: bindings.queue({ name: jobsQueueName })
      },
      // Consumer trigger routing exhausted messages to the Alchemy-provisioned DLQ.
      // Omit `triggers.queue(...)` (and omit `hasQueueConsumers` on `provisionBootstrapWorker`)
      // for a producer-only Worker.
      triggers: [
        triggers.queue({
          name: jobsQueueName,
          maxBatchSize: 10,
          maxBatchTimeout: 5,
          maxRetries: 3,
          retryDelay: 60,
          deadLetterQueue: jobsDeadLetterQueueName
        })
      ]
    }
  };
});
```

- **Producer-only Workers:** Use `provisionQueue({ id: 'EventsQueue', name: 'my-demo-events' })` (standalone, no DLQ needed on the producer unless another consumer routes to one), bind `EVENTS_QUEUE: events.queue` on `provisionBootstrapWorker` with `hasQueueConsumers` omitted (`false`), and declare only `bindings.queue({ name })` in `cloudflare.config.ts`.
- **Finite retry budgets & safe bootstrap updates:** When `hasQueueConsumers: true`, the bootstrap Worker calls `batch.retryAll({ delaySeconds: 60 })` so unprocessed batches are not acknowledged, **but** every retry still consumes the consumer's finite `maxRetries` budget (default `3`, ~3 minutes at 60s/retry) before messages move to `deadLetterQueue` — or are permanently discarded if no DLQ is configured. Before running `alchemy drift --repair` or any stack update / package upgrade that plans a bootstrap Worker update, pause delivery (`cf queues edit <queue-id> --settings-delivery-paused=true`), run Alchemy, restore the application Worker (`cf deploy --prebuilt --force`), verify health, then resume delivery (`cf queues edit <queue-id> --settings-delivery-paused=false`).
- **Draining before teardown:** Before `alchemy destroy`, stop enqueuing new jobs, let consumers drain or inspect remaining messages (`cf queues metrics get <queue-id>`, `cf queues messages peek <queue-id>`), archive or explicitly purge unwanted messages (`cf queues purge start <queue-id> --delete-messages-permanently`), then run `alchemy destroy` and verify deletion with `cf queues list`.
