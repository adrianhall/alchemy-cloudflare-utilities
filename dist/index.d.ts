import { AccessConfigError, EmailDomainParseResult, IdpDomainEnvResult, IdpListParseResult, PrivateAccessConfig, PrivateAccessPolicyInclude, isPlaceholder, parseEmailDomain, parseIdpDomainEnv, parseIdpList, resolvePrivateAccessConfig } from "./access.js";
import { Effect } from "effect/Effect";
import { Access, CloudflareEnvironment, D1, Providers, Worker, WorkerBindingResource, WorkflowJurisdiction, WorkflowLimits, providers } from "@alchemy.run/cloudflare";
import { StackServices } from "alchemy";
import { Provider } from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { Layer, Success } from "effect/Layer";
import { z } from "zod";
/**
 * Default Alchemy logical resource ID for {@link provisionBootstrapWorker}.
 */
export declare const DEFAULT_BOOTSTRAP_WORKER_ID: "AppWorker";
/**
 * Default Cloudflare Workers compatibility date for {@link provisionBootstrapWorker}.
 */
export declare const DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE: "2026-12-17";
/**
 * Default Cloudflare Workers compatibility flags for {@link provisionBootstrapWorker}.
 */
export declare const DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS: ReadonlyArray<string>;
/**
 * Delay in seconds passed to `batch.retryAll({ delaySeconds })` by the bootstrap Worker's `queue()` stub when
 * `hasQueueConsumers` is enabled. Delays redelivery instead of acknowledging unprocessed batches so a brief drift
 * repair or stack update does not silently drop work, while slowing consumption of each Queue consumer's finite
 * `max_retries` budget until `cf deploy --prebuilt --force` restores the real application.
 */
export declare const BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS: 60;
/**
 * Declarative Workflow registration entry attached to a bootstrap Worker by {@link provisionBootstrapWorker}.
 */
interface BootstrapWorkflowDefinition {
  /**
   * Optional Alchemy logical resource ID for the registered `Cloudflare.Workflow` resource. Defaults to `className`.
   * Pass an explicit ID when adopting this helper on an existing stack whose logical ID differs from `className`.
   */
  readonly id?: string;
  /**
   * Exported `WorkflowEntrypoint` subclass name declared by the Worker (for example `'OpmlImportWorkflow'`).
   */
  readonly className: string;
  /**
   * Account-global physical Cloudflare Workflow name matching `exports.workflow({ name })` in `cloudflare.config.ts`
   * (for example `'rss-reader-opml-import'`).
   */
  readonly workflowName: string;
  /**
   * Optional step limits applied to the Workflow on create or update.
   */
  readonly limits?: WorkflowLimits;
  /**
   * Optional native Workflow cron schedules.
   */
  readonly schedules?: ReadonlyArray<string>;
  /**
   * Optional Workflow data jurisdiction (`'eu'`, `'us'`, or `'fedramp'`).
   */
  readonly jurisdiction?: WorkflowJurisdiction;
}
/**
 * Options for {@link buildBootstrapWorkerScript}.
 */
interface BuildBootstrapWorkerScriptOptions {
  /**
   * Exported `WorkflowEntrypoint` class names to include as minimal stub subclasses in the bootstrap ESM module.
   */
  readonly workflowClassNames?: ReadonlyArray<string>;
  /**
   * Whether to include an `async queue(batch)` handler on the default export that requests delayed redelivery of the
   * entire batch (`batch.retryAll({ delaySeconds: 60 })`) for Workers with Queue consumers. Defaults to `false`, which
   * omits the `queue` handler.
   */
  readonly hasQueueConsumers?: boolean;
}
/**
 * Configuration options for {@link provisionBootstrapWorker}.
 */
interface ProvisionBootstrapWorkerOptions {
  /**
   * Optional Alchemy logical resource ID for the `Cloudflare.Worker` resource. Defaults to `'AppWorker'`. Pass an
   * explicit ID when adopting this helper on an existing stack so Alchemy updates in place instead of replacing the
   * Worker.
   */
  readonly id?: string;
  /**
   * Physical Cloudflare Worker script name matching `worker.name` in `cloudflare.config.ts` (for example
   * `'rss-reader'`).
   */
  readonly name: string;
  /**
   * Cloudflare Workers compatibility date (`YYYY-MM-DD`). Defaults to `'2026-12-17'`.
   */
  readonly compatibilityDate?: string;
  /**
   * Cloudflare Workers compatibility flags. Defaults to `['nodejs_compat']`.
   */
  readonly compatibilityFlags?: ReadonlyArray<string>;
  /**
   * Stateful Cloudflare resource bindings (D1, R2, Queues, DLQs, AI Gateway, etc.) wired onto the bootstrap Worker's
   * `env` so `alchemy destroy` tears down `Workflows -> Worker -> stateful bindings` in strict reverse dependency
   * order. Declare Workflows in {@link workflows} rather than `bindings`.
   */
  readonly bindings?: Readonly<Record<string, WorkerBindingResource>>;
  /**
   * Locally-hosted Cloudflare Workflows bound onto the bootstrap Worker's `env`, keyed by Worker `env` binding name
   * (for example `{ OPML_IMPORT_WORKFLOW: { className: 'OpmlImportWorkflow', workflowName: 'rss-reader-opml-import' }
   * }`).
   */
  readonly workflows?: Readonly<Record<string, BootstrapWorkflowDefinition>>;
  /**
   * Set to `true` when `cloudflare.config.ts` attaches one or more Queue consumer triggers to this Worker so the
   * bootstrap script exports an `async queue(batch)` handler that calls `batch.retryAll({ delaySeconds: 60 })` instead
   * of acknowledging unprocessed batches. Defaults to `false`, which omits the `queue` handler.
   *
   * Pause Queue delivery before disruptive repairs or stack updates (including upgrading to a package release whose
   * bootstrap stub changed, which itself can trigger a Worker update), restore the application Worker with
   * `cf deploy --prebuilt --force`, verify it, then resume delivery.
   */
  readonly hasQueueConsumers?: boolean;
}
/**
 * Generates a deterministic inline ESM Worker bootstrap script that returns HTTP `503` (`'Bootstrapping'`), exports
 * stub `WorkflowEntrypoint` subclasses for any declared Workflows, and includes an `async queue(batch)` handler calling
 * `batch.retryAll({ delaySeconds: 60 })` when Queue consumers are present (or omits `queue` when disabled).
 *
 * @param options - Optional Workflow class names and Queue consumer flag.
 * @returns Deterministic single-module ESM Worker source string.
 * @throws {Error} When any supplied Workflow `className` is blank, malformed, or a reserved JavaScript keyword.
 */
export declare function buildBootstrapWorkerScript(options?: BuildBootstrapWorkerScriptOptions): string;
/**
 * Provisions a static throwaway bootstrap `Cloudflare.Worker` (always with `workersDev: false` and no custom `domain`)
 * plus any locally-hosted `Cloudflare.Workflow` registrations in Alchemy, wired to the demo's stateful bindings so a
 * single `alchemy destroy` tears down `Workflows -> Worker -> stateful bindings` in strict reverse dependency order.
 *
 * Immediately supersede the throwaway script during deployment using `cf deploy --prebuilt --force`. Keep inputs static
 * after initial deploy so subsequent `alchemy deploy` runs stay `noop`; changing inputs or upgrading to a package
 * release that modifies the generated bootstrap stub can trigger an Alchemy Worker update that temporarily restores the
 * stub until `cf deploy --prebuilt --force` runs.
 *
 * @param options - Worker logical ID, script name, optional compatibility overrides, stateful `bindings`, `workflows`,
 *   and `hasQueueConsumers` flag.
 * @returns Alchemy Effect yielding the provisioned {@link Worker} resource.
 * @throws {Error} When `id`, `name`, compatibility settings, `bindings`, or `workflows` fail validation.
 */
export declare function provisionBootstrapWorker(options: ProvisionBootstrapWorkerOptions): Effect<Worker, never, Providers>;
/**
 * Cloudflare Rulesets phase name for zone-level Cache Rules.
 */
export declare const CACHE_RULES_PHASE: "http_request_cache_settings";
/**
 * Default API paths bypassed from edge caching on demo hostnames.
 */
export declare const DEFAULT_BYPASS_CACHE_PATHS: ReadonlyArray<string>;
/**
 * Default public front-door and SPA shell paths marked eligible for edge caching on demo hostnames.
 */
export declare const DEFAULT_CACHE_PATHS: ReadonlyArray<string>;
/**
 * Supported TTL modes on Cloudflare `set_cache_settings` Cache Rules.
 */
type CacheTtlMode = 'respect_origin' | 'override_origin' | 'bypass_by_default';
/**
 * Edge or browser TTL configuration for a `set_cache_settings` Cache Rule.
 */
interface CacheRuleTtlSetting {
  /**
   * How Cloudflare or browsers apply TTL relative to origin `Cache-Control` headers.
   */
  readonly mode: CacheTtlMode;
  /**
   * Explicit TTL in seconds (required when `mode` is `'override_origin'`).
   */
  readonly default?: number;
}
/**
 * Cloudflare `set_cache_settings` action parameters managed by {@link CacheRule}.
 */
interface CacheRuleActionParameters {
  /**
   * Whether matching requests are eligible for Cloudflare edge caching (`true`) or must bypass cache (`false`).
   */
  readonly cache: boolean;
  /**
   * Optional edge TTL policy applied when `cache` is `true`.
   */
  readonly edge_ttl?: CacheRuleTtlSetting;
  /**
   * Optional browser TTL policy applied when `cache` is `true`.
   */
  readonly browser_ttl?: CacheRuleTtlSetting;
}
/**
 * Declarative properties for a single shared-zone-safe {@link CacheRule} resource.
 */
interface CacheRuleProps {
  /**
   * 32-character hexadecimal Cloudflare zone ID owning the `http_request_cache_settings` entrypoint ruleset.
   */
  readonly zoneId: string;
  /**
   * Deterministic Cloudflare rule reference (`ref`) used to identify and idempotently reconcile this single rule.
   */
  readonly ref: string;
  /**
   * Human-readable rule description shown in the Cloudflare dashboard.
   */
  readonly description: string;
  /**
   * Cloudflare Ruleset Engine filter expression (strictly scoped to the deployed demo hostname).
   */
  readonly expression: string;
  /**
   * Whether the rule is active. Defaults to `true`.
   */
  readonly enabled?: boolean;
  /**
   * Parameters for Cloudflare's `set_cache_settings` action.
   */
  readonly actionParameters: CacheRuleActionParameters;
}
/**
 * Persisted Alchemy attributes returned after reconciling a {@link CacheRule}.
 */
interface CacheRuleAttributes {
  /**
   * Unique Cloudflare rule identifier within the zone's `http_request_cache_settings` entrypoint ruleset.
   */
  readonly ruleId: string;
  /**
   * Unique Cloudflare entrypoint ruleset identifier for the zone's `http_request_cache_settings` phase.
   */
  readonly rulesetId: string;
  /**
   * Normalized lowercase Cloudflare zone ID.
   */
  readonly zoneId: string;
  /**
   * Cloudflare rule reference (`ref`).
   */
  readonly ref: string;
  /**
   * Human-readable rule description.
   */
  readonly description: string;
  /**
   * Cloudflare Ruleset Engine filter expression.
   */
  readonly expression: string;
  /**
   * Whether the rule is active.
   */
  readonly enabled: boolean;
  /**
   * Applied `set_cache_settings` action parameters.
   */
  readonly actionParameters: CacheRuleActionParameters;
}
/**
 * Custom Alchemy resource managing a single Cloudflare Cache Rule inside a shared zone's `http_request_cache_settings`
 * entrypoint ruleset without overwriting or deleting unrelated rules.
 */
export type CacheRule = Resource<'Demos.Cloudflare.CacheRule', CacheRuleProps, CacheRuleAttributes>;
/**
 * Resource constructor for {@link CacheRule}.
 */
export declare const CacheRule: import("alchemy").ResourceClassWithMethods<CacheRule, {}>;
declare const CacheRuleApiError_base: new <A extends Record<string, any> = {}>(args: import("effect/Types").VoidIfEmpty<{ readonly [P in keyof A as P extends "_tag" ? never : P]: A[P]; }>) => import("effect/Cause").YieldableError & {
  readonly _tag: "CacheRuleApiError";
} & Readonly<A>;
/**
 * Tagged error raised when Cloudflare's Rulesets API rejects or fails a {@link CacheRule} lifecycle operation.
 */
export declare class CacheRuleApiError extends CacheRuleApiError_base<{
  readonly message: string;
  readonly status?: number;
  readonly codes?: ReadonlyArray<number>;
}> {}
/**
 * Options for customizing {@link CacheRuleProvider} (primarily HTTP injection for unit tests).
 */
interface CacheRuleProviderOptions {
  /**
   * Custom `fetch` implementation used for Cloudflare REST API requests. Defaults to `globalThis.fetch`.
   */
  readonly fetch?: typeof globalThis.fetch;
  /**
   * Base URL for Cloudflare v4 REST API requests. Defaults to `'https://api.cloudflare.com/client/v4'`.
   */
  readonly apiBaseUrl?: string;
}
/**
 * Validates and normalizes a Cloudflare 32-character hexadecimal zone ID.
 *
 * @param zoneId - Candidate Cloudflare zone identifier.
 * @returns Normalized lowercase zone ID.
 * @throws {Error} When `zoneId` is blank, a placeholder, or not 32 hex characters.
 */
export declare function validateZoneId(zoneId: string): string;
/**
 * Builds a hostname-scoped Cloudflare Cache Rule filter expression matching the provided exact or trailing-wildcard
 * (`/*`) paths.
 *
 * @param hostname - Deployed demo hostname (for example `'todo-app.example.com'`).
 * @param paths - Non-empty list of path patterns (for example `['/api', '/api/*']` or `['/', '/app', '/app/*']`).
 * @returns Cloudflare Ruleset Engine filter expression strictly scoped to `http.host eq "<hostname>"`.
 * @throws {Error} When `hostname` is invalid, `paths` is empty, or any path pattern is invalid.
 */
export declare function buildCacheRuleExpression(hostname: string, paths: ReadonlyArray<string>): string;
/**
 * Builds a deterministic, collision-resistant Cloudflare Ruleset rule `ref` for a demo-managed Cache Rule.
 *
 * @param prefix - Demo resource prefix (for example `'todo-app'`).
 * @param kind - Rule role (`'bypass'` or `'cache'`).
 * @returns Normalized lowercase rule `ref` string.
 * @throws {Error} When `prefix` is blank or contains characters outside `[a-z0-9_-]`.
 */
export declare function buildCacheRuleRef(prefix: string, kind: 'bypass' | 'cache'): string;
/**
 * Creates the Alchemy v2 Provider Layer for {@link CacheRule}, performing shared-zone-safe single-rule CRUD against
 * Cloudflare's `http_request_cache_settings` entrypoint ruleset.
 *
 * Unlike `@alchemy.run/cloudflare`'s `Ruleset.Ruleset` (which replaces the entire phase entrypoint with `PUT`), this
 * provider only bootstraps the entrypoint when absent (`POST /rulesets`) and otherwise uses single-rule `POST`,
 * `PATCH`, and `DELETE` endpoints so rules owned by other demos or zone operators are never overwritten or deleted.
 *
 * @param options - Optional HTTP client and API base URL overrides.
 * @returns Alchemy provider layer supplying `Provider<CacheRule>`.
 */
export declare function CacheRuleProvider(options?: CacheRuleProviderOptions): Layer<Provider<CacheRule>, never, CloudflareEnvironment>;
/**
 * Union of Alchemy provider requirements needed by demo stacks using standard `@alchemy.run/cloudflare` resources
 * together with shared-zone-safe {@link CacheRule} resources.
 */
type CloudflareStackProviders = Providers | Provider<CacheRule>;
/**
 * Layer type returned by {@link cloudflareProviders}.
 */
type CloudflareProvidersLayer = Layer<Success<ReturnType<typeof providers>> | Provider<CacheRule>, never, StackServices>;
/**
 * Composes `@alchemy.run/cloudflare`'s `providers()` with {@link CacheRuleProvider} so demo `Stack` definitions can
 * provision D1, Access, and shared-zone-safe Cloudflare Cache Rules in a single stack.
 *
 * @param options - Optional {@link CacheRuleProviderOptions} overrides.
 * @returns Combined Alchemy provider Layer ready for `Stack(name, { providers: cloudflareProviders(), state }, ...)`.
 */
export declare function cloudflareProviders(options?: CacheRuleProviderOptions): CloudflareProvidersLayer;
/**
 * Optional explicit Alchemy logical resource ID overrides for {@link provisionCacheRules}.
 */
interface CacheRuleLogicalIds {
  /**
   * Logical resource ID for the API cache-bypass rule. Defaults to `<prefix>-cache-bypass-rule`.
   */
  readonly bypass?: string;
  /**
   * Logical resource ID for the front-door/app-shell cache rule. Defaults to `<prefix>-cache-allow-rule`.
   */
  readonly cache?: string;
}
/**
 * Configuration options for {@link provisionCacheRules}.
 */
interface ProvisionCacheRulesOptions {
  /**
   * Non-empty logical resource ID and rule `ref` prefix (for example `'todo-app'`).
   */
  readonly prefix: string;
  /**
   * Human-readable demo name included in Cache Rule descriptions (for example `'Todo App'`).
   */
  readonly name: string;
  /**
   * Deployed demo hostname (for example `'todo-app.example.com'`). Every generated rule is strictly scoped to
   * `http.host eq "<hostname>"`.
   */
  readonly hostname: string;
  /**
   * 32-character hexadecimal Cloudflare zone ID owning the shared `http_request_cache_settings` entrypoint ruleset.
   */
  readonly zoneId: string;
  /**
   * Paths that must bypass Cloudflare edge caching (`cache: false`). Defaults to `['/api', '/api/*']`.
   */
  readonly bypassPaths?: ReadonlyArray<string>;
  /**
   * Paths marked eligible for Cloudflare edge caching (`cache: true`). Defaults to `['/', '/app', '/app/*']`.
   */
  readonly cachePaths?: ReadonlyArray<string>;
  /**
   * Edge TTL setting applied to the cache-eligible rule. Defaults to `{ mode: 'bypass_by_default' }` so responses with
   * explicit `Cache-Control: public, ...` headers cache safely while `Cache-Control: no-store`/`private`, Access
   * redirects, and responses without `Cache-Control` are never cached across sessions.
   */
  readonly edgeTtl?: CacheRuleTtlSetting;
  /**
   * Browser TTL setting applied to the cache-eligible rule. Defaults to `{ mode: 'respect_origin' }`.
   */
  readonly browserTtl?: CacheRuleTtlSetting;
  /**
   * Optional explicit Alchemy logical resource ID overrides.
   */
  readonly ids?: CacheRuleLogicalIds;
}
/**
 * Provisioned {@link CacheRule} resources and stack output identifiers returned by {@link provisionCacheRules}.
 */
interface ProvisionCacheRulesResult {
  /**
   * Provisioned API cache-bypass {@link CacheRule} resource (`cache: false`).
   */
  readonly bypassRule: CacheRule;
  /**
   * Provisioned front-door/app-shell {@link CacheRule} resource (`cache: true`).
   */
  readonly cacheRule: CacheRule;
  /**
   * Cloudflare zone `http_request_cache_settings` entrypoint ruleset ID (`cacheRule.rulesetId`).
   */
  readonly rulesetId: CacheRule['rulesetId'];
  /**
   * Cloudflare rule ID for the API cache-bypass rule (`bypassRule.ruleId`).
   */
  readonly bypassRuleId: CacheRule['ruleId'];
  /**
   * Cloudflare rule ID for the front-door/app-shell cache rule (`cacheRule.ruleId`).
   */
  readonly cacheRuleId: CacheRule['ruleId'];
}
/**
 * Provisions a pair of shared-zone-safe Cloudflare Cache Rules (`http_request_cache_settings` phase) strictly scoped to
 * the deployed demo hostname:
 *
 * 1. `<prefix>-cache-bypass-rule`: bypasses edge caching (`cache: false`) for `/api` and `/api/*`.
 * 2. `<prefix>-cache-allow-rule`: marks `/`, `/app`, and `/app/*` eligible for cache (`cache: true`) while defaulting to
 *    `edge_ttl: { mode: 'bypass_by_default' }` and `browser_ttl: { mode: 'respect_origin' }` so Cloudflare Access
 *    redirects, `Set-Cookie`, and `Cache-Control: no-store` responses are never cached across sessions.
 *
 * @param options - Prefix, display name, hostname, zone ID, and optional path/TTL/ID overrides.
 * @returns Alchemy Effect yielding `{ bypassRule, cacheRule, rulesetId, bypassRuleId, cacheRuleId }`.
 * @throws {Error} When inputs are invalid, TTL settings are malformed, or bypass and cache paths overlap.
 */
export declare function provisionCacheRules(options: ProvisionCacheRulesOptions): Effect<ProvisionCacheRulesResult, never, Provider<CacheRule>>;
/**
 * Options controlling how {@link loadRepoRootEnv} populates environment variables.
 */
interface LoadRepoRootEnvOptions {
  /**
   * Optional environment map to populate instead of `process.env` (primarily for unit tests).
   */
  readonly processEnv?: Record<string, string | undefined>;
  /**
   * When `true`, values in `.env` overwrite keys already present in the target environment map. Defaults to `false`.
   */
  readonly override?: boolean;
}
/**
 * Outcome returned by {@link loadRepoRootEnv}.
 */
interface LoadRepoRootEnvResult {
  /**
   * Absolute path to the located repository-root `.env` file, or `undefined` if no root marker or `.env` was found.
   */
  readonly envPath: string | undefined;
  /**
   * `true` when `.env` existed and was parsed without error; `false` when no `.env` file was present.
   */
  readonly loaded: boolean;
}
/**
 * Locates the repository-root `.env` file starting from `fromDir` and loads it quietly via `dotenv`.
 *
 * Searches upward for `pnpm-workspace.yaml`, then `.git`, then an ancestor `.env`. Missing `.env` files are treated as
 * a quiet no-op so clean checkouts and CI environments using injected variables continue to work.
 *
 * @param fromDir - Starting directory (typically `import.meta.dirname`) inside the repository.
 * @param options - Optional target environment map and override flag.
 * @returns Resolved `.env` path and whether a file was loaded.
 */
export declare function loadRepoRootEnv(fromDir: string, options?: LoadRepoRootEnvOptions): LoadRepoRootEnvResult;
/**
 * Validates `workerName` and `CLOUDFLARE_DOMAIN`, returning the deployed `<workerName>.<CLOUDFLARE_DOMAIN>` hostname.
 *
 * Fails closed when `workerName` is blank, a placeholder, or not a valid DNS label sequence, or when
 * `CLOUDFLARE_DOMAIN` is missing, blank, a placeholder, or not a valid bare domain.
 *
 * @param workerName - Cloudflare Worker name (or dot-separated subdomain prefix) prepended to `CLOUDFLARE_DOMAIN`.
 * @param env - Environment variable map containing `CLOUDFLARE_DOMAIN`. Defaults to `process.env`.
 * @returns Normalized lowercase deployment hostname.
 * @throws {Error} When `workerName` or `CLOUDFLARE_DOMAIN` is missing, a placeholder, or invalid.
 */
export declare function resolveAppHostname(workerName: string, env?: Readonly<Record<string, string | undefined>>): string;
/**
 * Validates and normalizes `CLOUDFLARE_ZONE_ID` from the provided environment map.
 *
 * Fails closed when `CLOUDFLARE_ZONE_ID` is missing, blank, a placeholder, or not a valid 32-character hexadecimal
 * Cloudflare zone identifier.
 *
 * @param env - Environment variable map containing `CLOUDFLARE_ZONE_ID`. Defaults to `process.env`.
 * @returns Normalized lowercase 32-character hexadecimal Cloudflare zone ID.
 * @throws {Error} When `CLOUDFLARE_ZONE_ID` is missing, a placeholder, or invalid.
 */
export declare function resolveCloudflareZoneId(env?: Readonly<Record<string, string | undefined>>): string;
/**
 * Configuration options for {@link provisionD1}.
 */
interface ProvisionD1Options {
  /**
   * Alchemy logical resource ID for the D1 database. Defaults to `'AppDb'`. Pass an explicit ID when adopting this
   * helper on an existing stack so Alchemy updates in place instead of replacing the database.
   */
  readonly id?: string;
  /**
   * Physical Cloudflare D1 database name (for example `'todo-app-db'`).
   */
  readonly name: string;
  /**
   * Optional declarative SQL migrations input applied by Alchemy on deploy (for example `'./migrations'`).
   */
  readonly migrations?: D1.DatabaseProps['migrations'];
  /**
   * D1 read replication setting. Defaults to `{ mode: 'disabled' }` to preserve strong read-your-writes consistency.
   */
  readonly readReplication?: D1.DatabaseProps['readReplication'];
  /**
   * Optional primary region hint for the D1 database.
   */
  readonly primaryLocationHint?: D1.DatabaseProps['primaryLocationHint'];
  /**
   * Optional D1 data jurisdiction (`'default'`, `'eu'`, or `'fedramp'`).
   */
  readonly jurisdiction?: D1.DatabaseProps['jurisdiction'];
  /**
   * Optional SQL files imported after migrations complete.
   */
  readonly importFiles?: D1.DatabaseProps['importFiles'];
  /**
   * Optional clone source applied during initial database creation.
   */
  readonly clone?: D1.DatabaseProps['clone'];
}
/**
 * Optional explicit Alchemy logical resource ID overrides for {@link provisionPublicAccess} and
 * {@link provisionPrivateAccess}.
 */
interface AccessResourceLogicalIds {
  /**
   * Explicit Alchemy logical resource ID for the `Cloudflare.Access.Application` resource. Defaults to
   * `<prefix>-application`.
   */
  readonly application?: string;
  /**
   * Explicit Alchemy logical resource ID for the `Cloudflare.Access.Policy` resource. Defaults to `<prefix>-policy`.
   */
  readonly policy?: string;
}
/**
 * Common configuration fields shared by {@link provisionPublicAccess} and {@link provisionPrivateAccess}.
 */
interface BaseProvisionAccessOptions {
  /**
   * Non-empty logical resource ID prefix used to name the generated `<prefix>-application` and `<prefix>-policy`
   * Alchemy resources.
   */
  readonly prefix: string;
  /**
   * Human-readable Cloudflare Access application display name (for example `'Todo App'` or `'Todo App (Public Front
   * Door)'`).
   */
  readonly name: string;
  /**
   * Deployed demo hostname (for example `'todo-app.example.com'`).
   */
  readonly hostname: string;
  /**
   * Optional set of path patterns on `hostname` covered by the Access application (for example `['/app', '/app/*',
   * '/api', '/api/*']`). Omit for a hostname-wide application. When provided, must be non-empty; `'/'` maps to the bare
   * hostname.
   */
  readonly paths?: ReadonlyArray<string>;
  /**
   * Optional display name override for the generated reusable `Cloudflare.Access.Policy` resource.
   */
  readonly policyName?: string;
  /**
   * Whether the Access application appears in the Cloudflare Access App Launcher. Defaults to `false` for public access
   * and `true` for private access.
   */
  readonly appLauncherVisible?: boolean;
  /**
   * Optional explicit Alchemy logical resource ID overrides. When omitted, resources are named `<prefix>-application`
   * and `<prefix>-policy`.
   */
  readonly ids?: AccessResourceLogicalIds;
}
/**
 * Configuration options for {@link provisionPublicAccess}.
 */
type ProvisionPublicAccessOptions = BaseProvisionAccessOptions;
/**
 * Common private Access options shared between {@link ProvisionPrivateAccessFromConfigOptions} and
 * {@link ProvisionPrivateAccessDirectOptions}.
 */
interface BaseProvisionPrivateAccessOptions extends BaseProvisionAccessOptions {
  /**
   * Go-style session duration applied to both the reusable `allow` policy and the private Access application. Defaults
   * to `'8h'`.
   */
  readonly sessionDuration?: string;
  /**
   * Whether Cloudflare Access should redirect straight to the single configured identity provider without showing the
   * IdP chooser. Defaults to `accessConfig.autoRedirectToIdentity` or `allowedIdps.length === 1`.
   */
  readonly autoRedirectToIdentity?: boolean;
}
/**
 * Configuration options for {@link provisionPrivateAccess} using a pre-validated {@link PrivateAccessConfig} from
 * `resolvePrivateAccessConfig`.
 */
interface ProvisionPrivateAccessFromConfigOptions extends BaseProvisionPrivateAccessOptions {
  /**
   * Validated private Access configuration produced by `resolvePrivateAccessConfig`.
   */
  readonly accessConfig: PrivateAccessConfig;
  readonly allowedIdps?: never;
  readonly emailDomain?: never;
}
/**
 * Configuration options for {@link provisionPrivateAccess} supplying identity provider IDs and email-domain scoping
 * directly.
 */
interface ProvisionPrivateAccessDirectOptions extends BaseProvisionPrivateAccessOptions {
  readonly accessConfig?: never;
  /**
   * Non-empty list of approved Cloudflare Access identity provider UUIDs.
   */
  readonly allowedIdps: ReadonlyArray<string>;
  /**
   * Normalized email domain used to restrict the `allow` policy (for example `'example.com'`), or `null` to allow any
   * user authenticated by `allowedIdps` without restricting by email domain.
   */
  readonly emailDomain: string | null;
}
/**
 * Configuration options for {@link provisionPrivateAccess}. Accepts either a pre-validated `accessConfig` or explicit
 * `allowedIdps` and `emailDomain` fields.
 */
type ProvisionPrivateAccessOptions = ProvisionPrivateAccessFromConfigOptions | ProvisionPrivateAccessDirectOptions;
/**
 * Provisioned Alchemy resources and stack output identifiers returned by {@link provisionPublicAccess} and
 * {@link provisionPrivateAccess}.
 */
interface ProvisionAccessResult {
  /**
   * Provisioned `Cloudflare.Access.Application` resource.
   */
  readonly application: Access.Application;
  /**
   * Provisioned reusable `Cloudflare.Access.Policy` resource attached to `application`.
   */
  readonly policy: Access.Policy;
  /**
   * Cloudflare Access application UUID (`application.applicationId`).
   */
  readonly applicationId: Access.Application['applicationId'];
  /**
   * Cloudflare Access audience tag (`application.aud`) used by Worker middleware to verify Access JWTs.
   */
  readonly audience: Access.Application['aud'];
  /**
   * Cloudflare Access policy UUID (`policy.policyId`).
   */
  readonly policyId: Access.Policy['policyId'];
}
/**
 * Provisions a Cloudflare D1 database in Alchemy with `readReplication: { mode: 'disabled' }` by default and optional
 * declarative SQL migrations.
 *
 * @param options - Logical ID, database name, optional migrations, and D1 resource overrides.
 * @returns Alchemy Effect yielding the provisioned {@link D1.Database} resource.
 */
export declare function provisionD1(options: ProvisionD1Options): Effect<D1.Database, never, Providers>;
/**
 * Provisions a public (`bypass`) Cloudflare Access policy and self-hosted application pair in Alchemy.
 *
 * Creates two Alchemy resources named `<prefix>-policy` (`Cloudflare.Access.Policy` with `decision: 'bypass'` and
 * `include: ['everyone']`) and `<prefix>-application` (`Cloudflare.Access.Application` referencing the policy,
 * defaulting `appLauncherVisible` to `false`), unless explicit logical IDs are supplied via `options.ids`.
 *
 * @param options - Prefix, display name, hostname, optional public paths, and optional logical ID overrides.
 * @returns Alchemy Effect yielding `{ application, policy, applicationId, audience, policyId }`.
 * @throws {Error} When `prefix`, `name`, or `hostname` is blank, or when `paths` is empty or contains blank entries.
 */
export declare function provisionPublicAccess(options: ProvisionPublicAccessOptions): Effect<ProvisionAccessResult, never, Providers>;
/**
 * Provisions a private (`allow`) Cloudflare Access policy and self-hosted application pair in Alchemy.
 *
 * Creates two Alchemy resources named `<prefix>-policy` (`Cloudflare.Access.Policy` with `decision: 'allow'`) and
 * `<prefix>-application` (`Cloudflare.Access.Application` with hardened session cookie attributes
 * `httpOnlyCookieAttribute: true`, `sameSiteCookieAttribute: 'lax'`, validated `allowedIdps`, `autoRedirectToIdentity`,
 * and bounded `sessionDuration`), unless explicit logical IDs are supplied via `options.ids`.
 *
 * @param options - Prefix, display name, hostname, optional protected paths, identity/domain configuration (either
 *   `accessConfig` or explicit `allowedIdps` + `emailDomain`), and optional overrides.
 * @returns Alchemy Effect yielding `{ application, policy, applicationId, audience, policyId }`.
 * @throws {AccessConfigError} When `allowedIdps` is empty/invalid or `emailDomain` fails validation.
 * @throws {Error} When `prefix`, `name`, or `hostname` is blank, or when `paths` is empty or contains blank entries.
 */
export declare function provisionPrivateAccess(options: ProvisionPrivateAccessOptions): Effect<ProvisionAccessResult, never, Providers>;
/**
 * Configuration options for {@link createStackOutputsReader}.
 */
interface CreateStackOutputsReaderOptions<TSchema extends z.ZodType> {
  /**
   * Absolute path to the demo application directory containing `.alchemy/`.
   */
  readonly appDir: string;
  /**
   * Alchemy stack name matching the first argument to `Stack(...)`.
   */
  readonly stackName: string;
  /**
   * Alchemy deployment stage name. Defaults to `'prod'`.
   */
  readonly stage?: string;
  /**
   * Zod schema used to validate the persisted `__stack_output__.json` payload.
   */
  readonly schema: TSchema;
  /**
   * Optional workspace package name (for example `'@example/todo-app'`) included in missing-output remediation guidance.
   */
  readonly packageName?: string;
}
/**
 * Runtime options controlling where and how a stack-output reader loads persisted Alchemy outputs.
 */
interface ReadStackOutputsOptions {
  /**
   * Optional override path to the Alchemy stack outputs JSON file (primarily for unit tests).
   */
  readonly filePath?: string;
  /**
   * When `true`, missing outputs throw an actionable error instead of returning `undefined` (used during
   * `build:deploy`).
   */
  readonly required?: boolean;
}
/**
 * Function returned by {@link createStackOutputsReader} that reads and validates persisted Alchemy stack outputs.
 */
type StackOutputsReader<T> = (options?: ReadStackOutputsOptions) => T | undefined;
/**
 * Creates a Zod-validated reader for persisted Alchemy `localState()` outputs at
 * `.alchemy/state/<stackName>/<stage>/__stack_output__.json`.
 *
 * The returned reader returns `undefined` on `ENOENT` when `required` is `false` so offline builds succeed on a clean
 * checkout, and throws actionable errors when `required` is `true` or when persisted output is invalid JSON or fails
 * schema validation.
 *
 * @param config - Application directory, stack name, optional stage, Zod schema, and optional package name hint.
 * @returns Reusable reader function returning validated outputs or `undefined` when absent and optional.
 */
export declare function createStackOutputsReader<TSchema extends z.ZodType>(config: CreateStackOutputsReaderOptions<TSchema>): StackOutputsReader<z.infer<TSchema>>;
export { AccessConfigError, type AccessResourceLogicalIds, type BootstrapWorkflowDefinition, type BuildBootstrapWorkerScriptOptions, type CacheRuleActionParameters, type CacheRuleAttributes, type CacheRuleLogicalIds, type CacheRuleProps, type CacheRuleProviderOptions, type CacheRuleTtlSetting, type CacheTtlMode, type CloudflareProvidersLayer, type CloudflareStackProviders, type CreateStackOutputsReaderOptions, type EmailDomainParseResult, type IdpDomainEnvResult, type IdpListParseResult, type LoadRepoRootEnvOptions, type LoadRepoRootEnvResult, type PrivateAccessConfig, type PrivateAccessPolicyInclude, type ProvisionAccessResult, type ProvisionBootstrapWorkerOptions, type ProvisionCacheRulesOptions, type ProvisionCacheRulesResult, type ProvisionD1Options, type ProvisionPrivateAccessDirectOptions, type ProvisionPrivateAccessFromConfigOptions, type ProvisionPrivateAccessOptions, type ProvisionPublicAccessOptions, type ReadStackOutputsOptions, type StackOutputsReader, isPlaceholder, parseEmailDomain, parseIdpDomainEnv, parseIdpList, resolvePrivateAccessConfig };