# Config, Stack Outputs, Local Dev, and Secrets

## Contents

- Root `.env` and `localState()`
- Typed stack outputs (`infra/stack-outputs.ts`)
- `cloudflare.config.ts` mode trap and defaults
- Vite `server.fs.deny` boundary
- Worker runtime secrets (`bindings.secret()`)

## Root `.env` and `localState()`

- **DO** load repository-root `.env` inside `infra/alchemy.run.ts` and `cloudflare.config.ts` via `loadRepoRootEnv(import.meta.dirname)` from `@adrianhall/alchemy-cloudflare-utilities` (wraps `dotenv.config({ quiet: true })` and never overwrites existing `process.env` entries).
- **DON'T** require per-demo `.env` or `.dev.vars` files, read `.env` directly as an agent, or commit `.env`, `.alchemy/`, or `.cloudflare/`.
- **DO** configure every Alchemy `Stack` with `localState()` from `alchemy/State` so outputs persist to `.alchemy/state/<stack>/<stage>/__stack_output__.json` without creating remote state Workers or Secrets Store entries.

```ts
import { Stack } from 'alchemy';
import { localState } from 'alchemy/State';
import { gen } from 'effect/Effect';
import {
  cloudflareProviders,
  loadRepoRootEnv,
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
    // Provision resources and return non-secret identifiers (IDs, hostnames, Access aud, Cache Rule IDs).
    return { hostname, zoneId };
  })
);
```

## Typed Stack Outputs (`infra/stack-outputs.ts`)

- **DO** read `.alchemy/state/<stack>/<stage>/__stack_output__.json` through a Zod-validated reader created with `createStackOutputsReader({ appDir, stackName, stage, schema, packageName })` from `@adrianhall/alchemy-cloudflare-utilities` inside `infra/stack-outputs.ts`.
- **DO** return `undefined` on `ENOENT` when `required` is `false` (handled automatically by `createStackOutputsReader`) so offline `pnpm run build` succeeds on a clean checkout without Alchemy state.
- **DO** throw an actionable error when `<APP>_REQUIRE_STACK_OUTPUTS=true` is set (during `build:deploy`) and outputs are missing or invalid.
- **DON'T** export secrets in stack outputs; export only resource IDs, names, hostnames, and Access audience tags (`aud`).

## `cloudflare.config.ts` Mode Trap and Defaults

`cf deploy` without `--mode` evaluates `cloudflare.config.ts` with `mode === undefined`.

- **DO** detect local mode explicitly with `const isLocal = mode === 'development' || mode === 'test';`.
- **DON'T** use `mode !== 'production'` or `import.meta.env.DEV` to enable local bindings or dev auth.
- **DO** default to hardened production settings when `mode` is `'production'` or `undefined`:
  - `workersDev: false`
  - `previewUrls: false`
  - `compatibilityFlags: ['nodejs_compat']`
  - `observability: { enabled: true, logs: { enabled: true, invocationLogs: true }, traces: { enabled: true } }`
- **DON'T** emit dev-auth bindings (such as `ENABLE_DEV_TOKENS`) in production builds.

## Vite `server.fs.deny` Boundary

During `cf dev`, `@cloudflare/vite-plugin` adds `cloudflare.config.ts` and all of its transitive imports to Vite's `server.fs.deny` list.

- **DO** keep local placeholder constants (such as `LOCAL_D1_DATABASE_ID` and `LOCAL_ACCESS_AUDIENCE`) in a config-only module under `infra/` (for example `infra/local-dev.ts`).
- **DON'T** import `infra/local-dev.ts`, `@adrianhall/alchemy-cloudflare-utilities`, or any other `cloudflare.config.ts` dependency from `src/worker/*` or `src/client/*`.

## Worker Runtime Secrets (`bindings.secret()`)

`cf deploy --prebuilt --force --secrets-file <path>` uploads **every key** in the file regardless of what `cloudflare.config.ts` declares.

- **DON'T** pass repository-root `.env` to `cf deploy --secrets-file` (doing so leaks `CLOUDFLARE_API_TOKEN` into the Worker runtime).
- **DO** use `cf deploy --prebuilt --force` for demos without runtime secrets (`--force` is required on the initial deploy because Alchemy created the bootstrap Worker via the Scripts API).
- **DO** write an ephemeral `0600` JSON file containing only the explicitly allowlisted secret keys for demos that declare `bindings.secret()`, pass it to `--secrets-file`, and delete it in a `finally` block.
