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

Configure `main` branch protection or repository rulesets to require the single status check **`ci-pass`** (from GitHub Actions). `ci-pass` always runs and fails if any mandatory job (`check`, `test`, `build`, or `package`) fails, is skipped, or is cancelled.

## Usage

### Provisioning a demo stack (`infra/alchemy.run.ts`)

Both `provisionPublicAccess` and `provisionPrivateAccess` create a paired `<prefix>-policy` (`Cloudflare.Access.Policy`) and `<prefix>-application` (`Cloudflare.Access.Application`) resource. Each accepts `hostname` and an optional `paths` array (omit `paths` for a hostname-wide application), and `provisionPrivateAccess` accepts either a resolved `accessConfig` from `resolvePrivateAccessConfig(process.env)` or explicit `allowedIdps` and `emailDomain` fields.

`provisionCacheRules` creates two shared-zone-safe `Demos.Cloudflare.CacheRule` resources (`<prefix>-cache-bypass-rule` and `<prefix>-cache-allow-rule`) scoped strictly to `http.host eq "<hostname>"` using single-rule CRUD on the zone's `http_request_cache_settings` entrypoint ruleset so other demos' and operators' rules are never overwritten or deleted. Pass `cloudflareProviders()` to `Stack(...)` to register `CacheRuleProvider` alongside `@alchemy.run/cloudflare`'s providers.

`provisionBootstrapWorker` creates a temporary Worker that responds with HTTP 503 and has no public domain. After provisioning, build the application and use `cf deploy --prebuilt --force` to replace the stub. At teardown, Alchemy uses the dependency graph to remove Workflows, then the Worker, then its stateful bindings.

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
        DB: database
      }
    });

    return {
      databaseId: database.databaseId,
      databaseName: database.databaseName,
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
