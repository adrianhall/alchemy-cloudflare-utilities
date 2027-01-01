import type { StackServices } from 'alchemy';
import { deepEqual, isResolved } from 'alchemy/Diff';
import { effect as providerEffect } from 'alchemy/Provider';
import type { Provider } from 'alchemy/Provider';
import { Resource } from 'alchemy/Resource';
import { TaggedError } from 'effect/Data';
import { fn, gen, succeed, tryPromise } from 'effect/Effect';
import type { Effect, Success as EffectSuccess } from 'effect/Effect';
import { provideMerge } from 'effect/Layer';
import type { Layer, Success as LayerSuccess } from 'effect/Layer';
import { value as redactedValue } from 'effect/Redacted';
import { z } from 'zod';
import { CloudflareEnvironment, providers as baseProviders } from '@alchemy.run/cloudflare';
import type { Providers } from '@alchemy.run/cloudflare';
import { isPlaceholder, parseEmailDomain } from './access.ts';

/**
 * Cloudflare Rulesets phase name for zone-level Cache Rules.
 */
export const CACHE_RULES_PHASE = 'http_request_cache_settings' as const;

/**
 * Default Cloudflare API base URL used by {@link CacheRuleProvider}.
 */
const DEFAULT_CLOUDFLARE_API_BASE_URL = 'https://api.cloudflare.com/client/v4';

/**
 * Default API paths bypassed from edge caching on demo hostnames.
 */
export const DEFAULT_BYPASS_CACHE_PATHS: ReadonlyArray<string> = ['/api', '/api/*'];

/**
 * Default public front-door and SPA shell paths marked eligible for edge caching on demo hostnames.
 */
export const DEFAULT_CACHE_PATHS: ReadonlyArray<string> = ['/', '/app', '/app/*'];

/**
 * Cloudflare zone ID format (32 hexadecimal characters).
 */
const ZONE_ID_PATTERN = /^[a-f0-9]{32}$/i;

/**
 * Safe Cloudflare rule `ref` prefix pattern (alphanumeric, hyphens, underscores).
 */
const RULE_REF_PREFIX_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * Safe URL path pattern for Cache Rule expressions (leading `/`, no whitespace, quotes, backslashes, or control chars).
 */
const SAFE_PATH_PATTERN = /^\/[^\s"'\\`<>]*$/;

/**
 * Supported TTL modes on Cloudflare `set_cache_settings` Cache Rules.
 */
export type CacheTtlMode = 'respect_origin' | 'override_origin' | 'bypass_by_default';

/**
 * Edge or browser TTL configuration for a `set_cache_settings` Cache Rule.
 */
export interface CacheRuleTtlSetting {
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
export interface CacheRuleActionParameters {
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
export interface CacheRuleProps {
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
export interface CacheRuleAttributes {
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
export const CacheRule = Resource<CacheRule>('Demos.Cloudflare.CacheRule')({});

/**
 * Tagged error raised when Cloudflare's Rulesets API rejects or fails a {@link CacheRule} lifecycle operation.
 */
export class CacheRuleApiError extends TaggedError('CacheRuleApiError')<{
  readonly message: string;
  readonly status?: number;
  readonly codes?: ReadonlyArray<number>;
}> {}

/**
 * Options for customizing {@link CacheRuleProvider} (primarily HTTP injection for unit tests).
 */
export interface CacheRuleProviderOptions {
  /**
   * Custom `fetch` implementation used for Cloudflare REST API requests. Defaults to `globalThis.fetch`.
   */
  readonly fetch?: typeof globalThis.fetch;

  /**
   * Base URL for Cloudflare v4 REST API requests. Defaults to `'https://api.cloudflare.com/client/v4'`.
   */
  readonly apiBaseUrl?: string;
}

const ttlSettingSchema = z.object({
  mode: z.enum(['respect_origin', 'override_origin', 'bypass_by_default']),
  default: z.number().optional()
});

const actionParametersSchema = z.object({
  cache: z.boolean(),
  edge_ttl: ttlSettingSchema.optional(),
  browser_ttl: ttlSettingSchema.optional()
});

const cloudflareRulesetRuleSchema = z.object({
  id: z.string(),
  ref: z.string().optional(),
  description: z.string().optional(),
  expression: z.string().optional(),
  enabled: z.boolean().optional(),
  action: z.string().optional(),
  action_parameters: actionParametersSchema.optional()
});

const cloudflareRulesetSchema = z.object({
  id: z.string(),
  rules: z.array(cloudflareRulesetRuleSchema).optional()
});

const cloudflareApiErrorItemSchema = z.object({
  code: z.number().optional(),
  message: z.string().optional()
});

const cloudflareApiEnvelopeSchema = z.object({
  success: z.boolean().optional(),
  errors: z.array(cloudflareApiErrorItemSchema).optional(),
  result: z.unknown().optional()
});

type CloudflareApiEnvelope = z.infer<typeof cloudflareApiEnvelopeSchema>;
type CloudflareRulesetRuleResponse = z.infer<typeof cloudflareRulesetRuleSchema>;
type CloudflareRulesetResponse = z.infer<typeof cloudflareRulesetSchema>;

/**
 * Auth headers derived from resolved Cloudflare credentials.
 */
type CloudflareAuthHeaders =
  | { readonly Authorization: string }
  | { readonly 'X-Auth-Key': string; readonly 'X-Auth-Email': string };

/**
 * Validates and normalizes a Cloudflare 32-character hexadecimal zone ID.
 *
 * @param zoneId - Candidate Cloudflare zone identifier.
 * @returns Normalized lowercase zone ID.
 * @throws {Error} When `zoneId` is blank, a placeholder, or not 32 hex characters.
 */
export function validateZoneId(zoneId: string): string {
  const trimmed = zoneId.trim();
  if (!trimmed || isPlaceholder(trimmed) || !ZONE_ID_PATTERN.test(trimmed)) {
    throw new Error('Cache Rule `zoneId` must be a valid 32-character hexadecimal Cloudflare zone ID.');
  }
  return trimmed.toLowerCase();
}

/**
 * Validates and normalizes a demo hostname for safe interpolation into a Cloudflare Ruleset Engine expression.
 *
 * @param rawHostname - Candidate deployment hostname.
 * @returns Normalized lowercase hostname.
 * @throws {Error} When `rawHostname` is blank, a placeholder, or not a valid bare DNS hostname.
 */
function normalizeCacheRuleHostname(rawHostname: string): string {
  const parsed = parseEmailDomain(rawHostname);
  if (!parsed.ok) {
    throw new Error(`Invalid Cache Rule \`hostname\` "${rawHostname}": ${parsed.reason}`);
  }
  return parsed.domain;
}

/**
 * Translates a single validated URL path pattern (exact path or trailing `/*` prefix wildcard) into a Cloudflare
 * Ruleset Engine expression clause.
 *
 * @param rawPath - Path pattern starting with `/`, optionally ending with `/*`.
 * @returns Cloudflare expression clause matching `http.request.uri.path`.
 * @throws {Error} When `rawPath` is blank, does not start with `/`, or contains invalid wildcards or unsafe characters.
 */
function buildPathClause(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !SAFE_PATH_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid Cache Rule path "${rawPath}". Paths must start with "/" and contain no whitespace, quotes, or backslashes.`
    );
  }

  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.codePointAt(i) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid Cache Rule path "${rawPath}". Paths must not contain control characters.`);
    }
  }

  const wildcardIndex = trimmed.indexOf('*');
  if (wildcardIndex !== -1) {
    if (!trimmed.endsWith('/*') || wildcardIndex !== trimmed.length - 1) {
      throw new Error(
        `Invalid Cache Rule path "${rawPath}". Wildcards are only supported as a trailing "/*" prefix match.`
      );
    }
    const prefix = trimmed.slice(0, -1);
    return `starts_with(http.request.uri.path, "${prefix}")`;
  }

  return `http.request.uri.path eq "${trimmed}"`;
}

/**
 * Builds a hostname-scoped Cloudflare Cache Rule filter expression matching the provided exact or trailing-wildcard
 * (`/*`) paths.
 *
 * @param hostname - Deployed demo hostname (for example `'todo-app.example.com'`).
 * @param paths - Non-empty list of path patterns (for example `['/api', '/api/*']` or `['/', '/app', '/app/*']`).
 * @returns Cloudflare Ruleset Engine filter expression strictly scoped to `http.host eq "<hostname>"`.
 * @throws {Error} When `hostname` is invalid, `paths` is empty, or any path pattern is invalid.
 */
export function buildCacheRuleExpression(hostname: string, paths: ReadonlyArray<string>): string {
  const normalizedHost = normalizeCacheRuleHostname(hostname);
  if (paths.length === 0) {
    throw new Error('Cache Rule `paths` must be a non-empty array.');
  }

  const uniqueClauses = new Set<string>();
  for (const pathPattern of paths) {
    uniqueClauses.add(buildPathClause(pathPattern));
  }

  const clauses = [...uniqueClauses];
  const pathExpression = clauses.length === 1 ? clauses[0] : `(${clauses.join(' or ')})`;
  return `http.host eq "${normalizedHost}" and ${pathExpression}`;
}

/**
 * Builds a deterministic, collision-resistant Cloudflare Ruleset rule `ref` for a demo-managed Cache Rule.
 *
 * @param prefix - Demo resource prefix (for example `'todo-app'`).
 * @param kind - Rule role (`'bypass'` or `'cache'`).
 * @returns Normalized lowercase rule `ref` string.
 * @throws {Error} When `prefix` is blank or contains characters outside `[a-z0-9_-]`.
 */
export function buildCacheRuleRef(prefix: string, kind: 'bypass' | 'cache'): string {
  const trimmed = prefix.trim().toLowerCase();
  if (!trimmed || !RULE_REF_PREFIX_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid Cache Rule \`prefix\` "${prefix}". Provide a non-empty alphanumeric prefix using letters, digits, "-" or "_".`
    );
  }
  const suffix = kind === 'bypass' ? 'bypass' : 'allow';
  const ref = `demos-${trimmed}-cache-${suffix}`;
  if (ref.length > 128) {
    throw new Error(`Cache Rule \`ref\` "${ref}" exceeds Cloudflare's 128-character limit.`);
  }
  return ref;
}

/**
 * Parses a Cloudflare JSON envelope defensively using Zod.
 */
function parseEnvelope(raw: unknown): CloudflareApiEnvelope {
  const result = cloudflareApiEnvelopeSchema.safeParse(raw);
  return result.success ? result.data : {};
}

interface MutableCacheRuleActionParameters {
  cache: boolean;
  edge_ttl?: CacheRuleTtlSetting;
  browser_ttl?: CacheRuleTtlSetting;
}

/**
 * Normalizes a {@link CacheRuleActionParameters} object so undefined optional fields are omitted.
 */
function normalizeActionParameters(
  raw: CacheRuleActionParameters | undefined,
  fallback: CacheRuleActionParameters
): CacheRuleActionParameters {
  const source = raw ?? fallback;
  const parsed: MutableCacheRuleActionParameters = { cache: source.cache };
  if (source.edge_ttl !== undefined) {
    parsed.edge_ttl = source.edge_ttl;
  }
  if (source.browser_ttl !== undefined) {
    parsed.browser_ttl = source.browser_ttl;
  }
  return parsed;
}

/**
 * Extracts a typed {@link CloudflareRulesetResponse} from an API envelope's `result` field.
 */
function parseRulesetResponse(result: unknown): CloudflareRulesetResponse | undefined {
  const parsed = cloudflareRulesetSchema.safeParse(result);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Determines whether a Cloudflare Rulesets API error indicates that the target ruleset or rule does not exist.
 */
function isNotFoundError(status: number, codes: ReadonlyArray<number>): boolean {
  return status === 404 || codes.includes(10_003) || codes.includes(10_001);
}

/**
 * Determines whether a Cloudflare Rulesets API error indicates an entrypoint ruleset was created concurrently.
 */
function isEntrypointAlreadyExistsError(status: number, message: string): boolean {
  return (status === 400 || status === 409) && /already exists|duplicate|phase/i.test(message);
}

/**
 * Builds Cloudflare authentication headers from resolved {@link CloudflareEnvironment} credentials.
 */
function buildCloudflareAuthHeaders(
  getCredentials: Effect<EffectSuccess<CloudflareEnvironment['Service']>>
): Effect<CloudflareAuthHeaders> {
  return gen(function* () {
    const creds = yield* getCredentials;
    if (creds.type === 'apiToken') {
      return { Authorization: `Bearer ${redactedValue(creds.apiToken)}` };
    }
    if (creds.type === 'oauth') {
      return { Authorization: `Bearer ${redactedValue(creds.accessToken)}` };
    }
    return {
      'X-Auth-Key': redactedValue(creds.apiKey),
      'X-Auth-Email': redactedValue(creds.email)
    };
  });
}

/**
 * Serializes async work per `zoneId` inside the process so parallel {@link CacheRule} reconciles/deletes on the same
 * shared zone never race against entrypoint creation or Cloudflare ruleset versioning.
 */
function createPerZoneSerializer() {
  const tails = new Map<string, Promise<unknown>>();

  return <A>(zoneId: string, run: () => Promise<A>): Effect<A, CacheRuleApiError> =>
    tryPromise({
      try: () => {
        const previous = tails.get(zoneId) ?? Promise.resolve();
        const current = previous.then(run);
        const tail = current.then(
          () => undefined,
          () => undefined
        );
        const cleanup = tail.then(() => {
          if (tails.get(zoneId) === cleanup) {
            tails.delete(zoneId);
          }
        });
        tails.set(zoneId, cleanup);
        return current;
      },
      catch: (error) => {
        if (error instanceof CacheRuleApiError) {
          return error;
        }
        return new CacheRuleApiError({
          message: `Cloudflare Cache Rules API operation failed: ${error instanceof Error ? error.message : String(error)}`
        });
      }
    });
}

/**
 * Converts a Cloudflare ruleset rule response into {@link CacheRuleAttributes}.
 */
function toCacheRuleAttributes(
  zoneId: string,
  rulesetId: string,
  rule: CloudflareRulesetRuleResponse,
  fallbackProps: CacheRuleProps
): CacheRuleAttributes {
  return {
    ruleId: rule.id,
    rulesetId,
    zoneId,
    ref: rule.ref ?? fallbackProps.ref,
    description: rule.description ?? fallbackProps.description,
    expression: rule.expression ?? fallbackProps.expression,
    enabled: rule.enabled ?? fallbackProps.enabled ?? true,
    actionParameters: normalizeActionParameters(rule.action_parameters, fallbackProps.actionParameters)
  };
}

/**
 * Builds the JSON request body for a single `set_cache_settings` rule.
 */
function toRuleRequestBody(props: CacheRuleProps) {
  return {
    ref: props.ref,
    description: props.description,
    expression: props.expression,
    action: 'set_cache_settings' as const,
    enabled: props.enabled ?? true,
    action_parameters: props.actionParameters
  };
}

/**
 * Finds a rule inside a Cloudflare ruleset response by `ruleId` first, then by `ref`.
 */
function findRuleInRuleset(
  ruleset: CloudflareRulesetResponse,
  ruleId: string | undefined,
  ref: string
): CloudflareRulesetRuleResponse | undefined {
  const rules = ruleset.rules ?? [];
  if (ruleId !== undefined) {
    const byId = rules.find((rule) => rule.id === ruleId);
    if (byId) {
      return byId;
    }
  }
  return rules.find((rule) => rule.ref === ref);
}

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
export function CacheRuleProvider(options: CacheRuleProviderOptions = {}) {
  const fetchFn = options.fetch ?? globalThis.fetch;
  const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_CLOUDFLARE_API_BASE_URL).replace(/\/+$/, '');
  const serializeForZone = createPerZoneSerializer();

  async function cfRequest(
    authHeaders: CloudflareAuthHeaders,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    apiPath: string,
    body?: unknown
  ): Promise<
    | { ok: true; ruleset: CloudflareRulesetResponse | undefined }
    | { ok: false; status: number; codes: Array<number>; message: string }
  > {
    const headers = new Headers(authHeaders);
    headers.set('Accept', 'application/json');
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers.set('Content-Type', 'application/json');
      init.body = JSON.stringify(body);
    }

    const response = await fetchFn(`${apiBaseUrl}${apiPath}`, init);
    let parsed: CloudflareApiEnvelope;
    try {
      parsed = parseEnvelope(await response.json());
    } catch {
      parsed = {};
    }

    if (!response.ok || parsed.success === false) {
      const codes = (parsed.errors ?? [])
        .map((err) => err.code)
        .filter((code): code is number => typeof code === 'number');
      const errorText = (parsed.errors ?? [])
        .map((err) => err.message)
        .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0)
        .join('; ');
      const message = errorText
        ? `Cloudflare Cache Rules API ${method} ${apiPath} failed (HTTP ${response.status}): ${errorText}`
        : `Cloudflare Cache Rules API ${method} ${apiPath} failed with HTTP ${response.status}.`;
      return { ok: false, status: response.status, codes, message };
    }

    return { ok: true, ruleset: parseRulesetResponse(parsed.result) };
  }

  return providerEffect(
    CacheRule,
    gen(function* () {
      const getCredentials = yield* CloudflareEnvironment;
      const getAuthHeaders = () => buildCloudflareAuthHeaders(getCredentials);

      return {
        stables: ['zoneId'],
        diff: ({ olds, news, output }) => {
          if (!isResolved(news)) {
            return succeed(undefined);
          }

          const desiredZoneId = validateZoneId(news.zoneId);
          const previousZoneId = output?.zoneId ?? validateZoneId(olds.zoneId);
          if (desiredZoneId !== previousZoneId) {
            return succeed({ action: 'replace' as const });
          }

          if (
            olds.ref !== news.ref
            || olds.description !== news.description
            || olds.expression !== news.expression
            || (olds.enabled ?? true) !== (news.enabled ?? true)
            || !deepEqual(olds.actionParameters, news.actionParameters)
          ) {
            return succeed({ action: 'update' as const });
          }

          return succeed(undefined);
        },
        read: fn(function* ({ olds, output }) {
          const zoneId = validateZoneId(output?.zoneId ?? olds.zoneId);
          const authHeaders = yield* getAuthHeaders();
          const response = yield* tryPromise({
            try: () =>
              cfRequest(authHeaders, 'GET', `/zones/${zoneId}/rulesets/phases/${CACHE_RULES_PHASE}/entrypoint`),
            catch: (error) =>
              new CacheRuleApiError({
                message: `Failed to read Cloudflare Cache Rules entrypoint: ${error instanceof Error ? error.message : String(error)}`
              })
          });

          if (!response.ok) {
            if (isNotFoundError(response.status, response.codes)) {
              return undefined;
            }
            return yield* new CacheRuleApiError({
              message: response.message,
              status: response.status,
              codes: response.codes
            });
          }

          if (!response.ruleset) {
            return undefined;
          }

          const matched = findRuleInRuleset(response.ruleset, output?.ruleId, olds.ref);
          if (!matched) {
            return undefined;
          }

          return toCacheRuleAttributes(zoneId, response.ruleset.id, matched, olds);
        }),
        reconcile: fn(function* ({ news, output }) {
          const zoneId = validateZoneId(news.zoneId);
          const authHeaders = yield* getAuthHeaders();
          const ruleBody = toRuleRequestBody(news);

          return yield* serializeForZone<CacheRuleAttributes>(zoneId, async () => {
            const entrypointPath = `/zones/${zoneId}/rulesets/phases/${CACHE_RULES_PHASE}/entrypoint`;
            let getRes = await cfRequest(authHeaders, 'GET', entrypointPath);

            if (!getRes.ok && isNotFoundError(getRes.status, getRes.codes)) {
              const createRes = await cfRequest(authHeaders, 'POST', `/zones/${zoneId}/rulesets`, {
                name: 'default',
                kind: 'zone',
                phase: CACHE_RULES_PHASE,
                rules: [ruleBody]
              });

              if (createRes.ok && createRes.ruleset) {
                const createdRule =
                  findRuleInRuleset(createRes.ruleset, undefined, news.ref) ?? createRes.ruleset.rules?.at(-1);
                if (!createdRule) {
                  throw new CacheRuleApiError({
                    message: `Cloudflare Cache Rules entrypoint created for zone ${zoneId} did not return the created rule.`
                  });
                }
                return toCacheRuleAttributes(zoneId, createRes.ruleset.id, createdRule, news);
              }

              if (!createRes.ok && isEntrypointAlreadyExistsError(createRes.status, createRes.message)) {
                getRes = await cfRequest(authHeaders, 'GET', entrypointPath);
              } else if (!createRes.ok) {
                throw new CacheRuleApiError({
                  message: createRes.message,
                  status: createRes.status,
                  codes: createRes.codes
                });
              }
            }

            if (!getRes.ok) {
              throw new CacheRuleApiError({
                message: getRes.message,
                status: getRes.status,
                codes: getRes.codes
              });
            }

            const entrypoint = getRes.ruleset;
            if (!entrypoint) {
              throw new CacheRuleApiError({
                message: `Cloudflare returned an empty Cache Rules entrypoint response for zone ${zoneId}.`
              });
            }

            const existingRule = findRuleInRuleset(
              entrypoint,
              output?.zoneId === zoneId ? output.ruleId : undefined,
              news.ref
            );

            const mutateRes = existingRule
              ? await cfRequest(
                  authHeaders,
                  'PATCH',
                  `/zones/${zoneId}/rulesets/${entrypoint.id}/rules/${existingRule.id}`,
                  ruleBody
                )
              : await cfRequest(authHeaders, 'POST', `/zones/${zoneId}/rulesets/${entrypoint.id}/rules`, ruleBody);

            if (!mutateRes.ok) {
              throw new CacheRuleApiError({
                message: mutateRes.message,
                status: mutateRes.status,
                codes: mutateRes.codes
              });
            }

            const updatedRuleset = mutateRes.ruleset;
            const savedRule = updatedRuleset
              ? (findRuleInRuleset(updatedRuleset, existingRule?.id, news.ref) ?? updatedRuleset.rules?.at(-1))
              : undefined;
            if (!updatedRuleset || !savedRule) {
              throw new CacheRuleApiError({
                message: `Cloudflare Cache Rules mutation for zone ${zoneId} did not return the saved rule.`
              });
            }

            return toCacheRuleAttributes(zoneId, updatedRuleset.id, savedRule, news);
          });
        }),
        delete: fn(function* ({ output }) {
          const zoneId = validateZoneId(output.zoneId);
          const authHeaders = yield* getAuthHeaders();

          yield* serializeForZone<void>(zoneId, async () => {
            const deleteRes = await cfRequest(
              authHeaders,
              'DELETE',
              `/zones/${zoneId}/rulesets/${output.rulesetId}/rules/${output.ruleId}`
            );

            if (!deleteRes.ok && !isNotFoundError(deleteRes.status, deleteRes.codes)) {
              throw new CacheRuleApiError({
                message: deleteRes.message,
                status: deleteRes.status,
                codes: deleteRes.codes
              });
            }
          });
        })
      };
    })
  );
}

/**
 * Union of Alchemy provider requirements needed by demo stacks using standard `@alchemy.run/cloudflare` resources
 * together with shared-zone-safe {@link CacheRule} resources.
 */
export type CloudflareStackProviders = Providers | Provider<CacheRule>;

/**
 * Layer type returned by {@link cloudflareProviders}.
 */
export type CloudflareProvidersLayer = Layer<
  LayerSuccess<ReturnType<typeof baseProviders>> | Provider<CacheRule>,
  never,
  StackServices
>;

/**
 * Composes `@alchemy.run/cloudflare`'s `providers()` with {@link CacheRuleProvider} so demo `Stack` definitions can
 * provision D1, Access, and shared-zone-safe Cloudflare Cache Rules in a single stack.
 *
 * @param options - Optional {@link CacheRuleProviderOptions} overrides.
 * @returns Combined Alchemy provider Layer ready for `Stack(name, { providers: cloudflareProviders(), state }, ...)`.
 */
export function cloudflareProviders(options?: CacheRuleProviderOptions): CloudflareProvidersLayer {
  return provideMerge(CacheRuleProvider(options), baseProviders());
}

/**
 * Optional explicit Alchemy logical resource ID overrides for {@link provisionCacheRules}.
 */
export interface CacheRuleLogicalIds {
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
export interface ProvisionCacheRulesOptions {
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
export interface ProvisionCacheRulesResult {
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
 * Validates an edge or browser TTL setting against Cloudflare Rulesets API constraints.
 */
function validateTtlSetting(setting: CacheRuleTtlSetting, fieldName: 'edgeTtl' | 'browserTtl'): CacheRuleTtlSetting {
  if (setting.mode === 'override_origin') {
    if (setting.default === undefined || !Number.isInteger(setting.default) || setting.default <= 0) {
      throw new Error(
        `Cache Rule \`${fieldName}\` with mode "override_origin" requires a positive integer \`default\` TTL in seconds.`
      );
    }
    return { mode: 'override_origin', default: setting.default };
  }

  if (setting.default !== undefined) {
    throw new Error(
      `Cache Rule \`${fieldName}\` with mode "${setting.mode}" must not set \`default\` (only "override_origin" accepts \`default\`).`
    );
  }
  return { mode: setting.mode };
}

/**
 * Checks whether two validated Cache Rule path patterns overlap (either exact match or prefix wildcard match).
 */
function pathsOverlap(a: string, b: string): boolean {
  if (a === b) {
    return true;
  }
  if (a.endsWith('/*')) {
    const prefix = a.slice(0, -1);
    const target = b.endsWith('/*') ? b.slice(0, -1) : b;
    if (target.startsWith(prefix)) {
      return true;
    }
  }
  if (b.endsWith('/*')) {
    const prefix = b.slice(0, -1);
    const target = a.endsWith('/*') ? a.slice(0, -1) : a;
    if (target.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Validates that `bypassPaths` and `cachePaths` do not overlap, preventing rule-order ambiguity under Cloudflare's
 * last-matching-rule semantics.
 */
function assertDisjointPaths(bypassPaths: ReadonlyArray<string>, cachePaths: ReadonlyArray<string>): void {
  for (const rawBypass of bypassPaths) {
    const bypass = rawBypass.trim();
    for (const rawCache of cachePaths) {
      const cache = rawCache.trim();
      if (pathsOverlap(bypass, cache)) {
        throw new Error(`Cache Rule \`bypassPaths\` ("${bypass}") and \`cachePaths\` ("${cache}") must not overlap.`);
      }
    }
  }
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
export function provisionCacheRules(
  options: ProvisionCacheRulesOptions
): Effect<ProvisionCacheRulesResult, never, Provider<CacheRule>> {
  const prefix = options.prefix.trim();
  const appName = options.name.trim();
  if (!appName) {
    throw new Error('Cache Rule option `name` must be a non-empty string.');
  }

  const zoneId = validateZoneId(options.zoneId);
  const bypassRef = buildCacheRuleRef(prefix, 'bypass');
  const cacheRef = buildCacheRuleRef(prefix, 'cache');

  const bypassPaths = options.bypassPaths ?? DEFAULT_BYPASS_CACHE_PATHS;
  const cachePaths = options.cachePaths ?? DEFAULT_CACHE_PATHS;

  const bypassExpression = buildCacheRuleExpression(options.hostname, bypassPaths);
  const cacheExpression = buildCacheRuleExpression(options.hostname, cachePaths);
  assertDisjointPaths(bypassPaths, cachePaths);

  const edgeTtl = validateTtlSetting(options.edgeTtl ?? { mode: 'bypass_by_default' }, 'edgeTtl');
  const browserTtl = validateTtlSetting(options.browserTtl ?? { mode: 'respect_origin' }, 'browserTtl');

  const bypassLogicalId = options.ids?.bypass ?? `${prefix}-cache-bypass-rule`;
  const cacheLogicalId = options.ids?.cache ?? `${prefix}-cache-allow-rule`;

  return gen(function* () {
    const bypassRule = yield* CacheRule(bypassLogicalId, {
      zoneId,
      ref: bypassRef,
      description: `${appName}: Bypass cache for API`,
      expression: bypassExpression,
      enabled: true,
      actionParameters: {
        cache: false
      }
    });

    const cacheRule = yield* CacheRule(cacheLogicalId, {
      zoneId,
      ref: cacheRef,
      description: `${appName}: Cache front door and app shell`,
      expression: cacheExpression,
      enabled: true,
      actionParameters: {
        cache: true,
        edge_ttl: edgeTtl,
        browser_ttl: browserTtl
      }
    });

    return {
      bypassRule,
      cacheRule,
      rulesetId: cacheRule.rulesetId,
      bypassRuleId: bypassRule.ruleId,
      cacheRuleId: cacheRule.ruleId
    };
  });
}
