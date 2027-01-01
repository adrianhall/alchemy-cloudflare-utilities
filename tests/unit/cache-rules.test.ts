import { Stack } from 'alchemy';
import type { StackSpec } from 'alchemy';
import type { ScopedPlanStatusSession } from 'alchemy/Report';
import { Effect, Layer, Redacted } from 'effect';
import { describe, expect, it } from 'vite-plus/test';
import { z } from 'zod';
import { CloudflareEnvironment } from '@alchemy.run/cloudflare';
import {
  buildCacheRuleExpression,
  buildCacheRuleRef,
  CacheRule,
  CacheRuleProvider,
  DEFAULT_BYPASS_CACHE_PATHS,
  DEFAULT_CACHE_PATHS,
  cloudflareProviders,
  provisionCacheRules,
  validateZoneId
} from '../../src/cache-rules.ts';
import type { CacheRuleActionParameters, CacheRuleAttributes, CacheRuleProps } from '../../src/cache-rules.ts';

describe('buildCacheRuleExpression', () => {
  it('builds the hostname-scoped bypass expression for /api and /api/*', () => {
    expect(buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS)).toBe(
      'http.host eq "todo-app.example.com" and (http.request.uri.path eq "/api" or starts_with(http.request.uri.path, "/api/"))'
    );
  });

  it('builds the hostname-scoped cache expression for /, /app, and /app/*', () => {
    expect(buildCacheRuleExpression('todo-app.example.com', DEFAULT_CACHE_PATHS)).toBe(
      'http.host eq "todo-app.example.com" and (http.request.uri.path eq "/" or http.request.uri.path eq "/app" or starts_with(http.request.uri.path, "/app/"))'
    );
  });

  it('normalizes hostname casing, deduplicates paths, and omits outer parentheses for a single path clause', () => {
    expect(buildCacheRuleExpression('  My-Demo.Example.COM  ', ['/health', '/health'])).toBe(
      'http.host eq "my-demo.example.com" and http.request.uri.path eq "/health"'
    );
    expect(buildCacheRuleExpression('demo.example.com', ['/*'])).toBe(
      'http.host eq "demo.example.com" and starts_with(http.request.uri.path, "/")'
    );
  });

  it.each([
    ['empty hostname', '', ['/api']],
    ['placeholder hostname', '<hostname>', ['/api']],
    ['hostname with quotes (expression injection)', 'a" or true or "b.example.com', ['/api']],
    ['hostname with path', 'demo.example.com/app', ['/api']],
    ['single-label hostname', 'localhost', ['/api']]
  ])('rejects %s', (_label, hostname, paths) => {
    expect(() => buildCacheRuleExpression(hostname, paths)).toThrow(/hostname/i);
  });

  it.each([
    ['empty path array', []],
    ['blank path entry', ['   ']],
    ['path missing leading slash', ['api']],
    ['mid-path wildcard', ['/api/*/v1']],
    ['bare wildcard without slash', ['*']],
    ['path with quotes (expression injection)', ['/api" or true']],
    ['path with whitespace', ['/api /v1']],
    ['path with backslash', [String.raw`/api\v1`]]
  ])('rejects %s', (_label, paths) => {
    expect(() => buildCacheRuleExpression('todo-app.example.com', paths)).toThrow(/path/i);
  });
});

describe('buildCacheRuleRef', () => {
  it('generates deterministic lowercase Cloudflare rule refs for bypass and cache rules', () => {
    expect(buildCacheRuleRef('todo-app', 'bypass')).toBe('demos-todo-app-cache-bypass');
    expect(buildCacheRuleRef('Todo_App', 'cache')).toBe('demos-todo_app-cache-allow');
  });

  it('rejects blank or unsafe prefixes', () => {
    expect(() => buildCacheRuleRef('   ', 'bypass')).toThrow(/prefix/i);
    expect(() => buildCacheRuleRef('bad prefix!', 'cache')).toThrow(/prefix/i);
  });
});

describe('validateZoneId', () => {
  it('validates and lowercases a 32-character hexadecimal zone ID', () => {
    expect(validateZoneId('  ABCDEF0123456789abcdef0123456789  ')).toBe('abcdef0123456789abcdef0123456789');
  });

  it('fails closed on blank, placeholder, or malformed zone IDs', () => {
    expect(() => validateZoneId('')).toThrow(/zoneId/i);
    expect(() => validateZoneId('<zone-id>')).toThrow(/zoneId/i);
    expect(() => validateZoneId('not-a-zone-id')).toThrow(/zoneId/i);
  });
});

interface FakeRulesetRule {
  id: string;
  ref?: string;
  description?: string;
  expression: string;
  action: string;
  enabled?: boolean;
  action_parameters: CacheRuleActionParameters;
}

interface FakeRuleset {
  id: string;
  name: string;
  kind: 'zone';
  phase: 'http_request_cache_settings';
  rules: Array<FakeRulesetRule>;
}

interface RecordedRequest {
  method: string;
  pathname: string;
  headers: Record<string, string>;
  body: unknown;
}

const TEST_ZONE_ID = '0123456789abcdef0123456789abcdef';
const OTHER_ZONE_ID = 'fedcba9876543210fedcba9876543210';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

const fakeTtlSchema = z.object({
  mode: z.enum(['respect_origin', 'override_origin', 'bypass_by_default']),
  default: z.number().optional()
});

const fakeRuleBodySchema = z.object({
  ref: z.string().optional(),
  description: z.string().optional(),
  expression: z.string(),
  action: z.string(),
  enabled: z.boolean().optional(),
  action_parameters: z.object({
    cache: z.boolean(),
    edge_ttl: fakeTtlSchema.optional(),
    browser_ttl: fakeTtlSchema.optional()
  })
});

const fakeRulesetBodySchema = z.object({
  name: z.string(),
  kind: z.literal('zone'),
  phase: z.literal('http_request_cache_settings'),
  rules: z.array(fakeRuleBodySchema).default([])
});

function parseFakeRuleBody(raw: unknown): Omit<FakeRulesetRule, 'id'> {
  return fakeRuleBodySchema.parse(raw);
}

function parseFakeRulesetBody(raw: unknown): z.infer<typeof fakeRulesetBodySchema> {
  return fakeRulesetBodySchema.parse(raw);
}

/**
 * In-memory fake Cloudflare Rulesets API implementing the exact zone cache-rules entrypoint and single-rule CRUD
 * endpoints so provider lifecycle behavior is tested at the HTTP boundary without mocking internals.
 */
function createFakeRulesetsApi(initialRulesets: Record<string, FakeRuleset> = {}) {
  const rulesets = new Map<string, FakeRuleset>(
    Object.entries(initialRulesets).map(([zoneId, rs]) => [zoneId, { ...rs, rules: rs.rules.map((r) => ({ ...r })) }])
  );
  const requests: Array<RecordedRequest> = [];
  let nextRuleSeq = 1;
  let nextRulesetSeq = 1;
  let forceStatus: { status: number; message: string; code: number } | undefined;

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : 'url' in input ? input.url : input.toString();
    const url = new URL(rawUrl);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const rawBody: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, pathname: url.pathname, headers, body: rawBody });

    if (forceStatus) {
      return jsonResponse(forceStatus.status, {
        success: false,
        errors: [{ code: forceStatus.code, message: forceStatus.message }],
        messages: [],
        result: null
      });
    }

    // GET /client/v4/zones/:zoneId/rulesets/phases/http_request_cache_settings/entrypoint
    const entrypointMatch = url.pathname.match(
      /^\/client\/v4\/zones\/([a-f0-9]{32})\/rulesets\/phases\/http_request_cache_settings\/entrypoint$/
    );
    if (entrypointMatch && method === 'GET') {
      const zoneId = entrypointMatch[1];
      const existing = rulesets.get(zoneId);
      if (!existing) {
        return jsonResponse(404, {
          success: false,
          errors: [{ code: 10_003, message: 'could not find entrypoint ruleset' }],
          messages: [],
          result: null
        });
      }
      return jsonResponse(200, { success: true, errors: [], messages: [], result: existing });
    }

    // POST /client/v4/zones/:zoneId/rulesets (create entrypoint)
    const createRulesetMatch = url.pathname.match(/^\/client\/v4\/zones\/([a-f0-9]{32})\/rulesets$/);
    if (createRulesetMatch && method === 'POST') {
      const zoneId = createRulesetMatch[1];
      if (rulesets.has(zoneId)) {
        return jsonResponse(400, {
          success: false,
          errors: [{ code: 20_013, message: 'entrypoint ruleset already exists for phase' }],
          messages: [],
          result: null
        });
      }
      const payload = parseFakeRulesetBody(rawBody);
      const created: FakeRuleset = {
        id: `ruleset-${nextRulesetSeq++}`,
        name: payload.name,
        kind: payload.kind,
        phase: payload.phase,
        rules: payload.rules.map((rule) => ({
          ...rule,
          id: `rule-${nextRuleSeq++}`
        }))
      };
      rulesets.set(zoneId, created);
      return jsonResponse(200, { success: true, errors: [], messages: [], result: created });
    }

    // POST /client/v4/zones/:zoneId/rulesets/:rulesetId/rules (append single rule)
    const createRuleMatch = url.pathname.match(/^\/client\/v4\/zones\/([a-f0-9]{32})\/rulesets\/([^/]+)\/rules$/);
    if (createRuleMatch && method === 'POST') {
      const [, zoneId, rulesetId] = createRuleMatch;
      const existing = rulesets.get(zoneId);
      if (!existing || existing.id !== rulesetId) {
        return jsonResponse(404, {
          success: false,
          errors: [{ code: 10_003, message: 'could not find ruleset' }],
          messages: [],
          result: null
        });
      }
      const rulePayload = parseFakeRuleBody(rawBody);
      existing.rules.push({
        ...rulePayload,
        id: `rule-${nextRuleSeq++}`
      });
      return jsonResponse(200, { success: true, errors: [], messages: [], result: existing });
    }

    // PATCH or DELETE /client/v4/zones/:zoneId/rulesets/:rulesetId/rules/:ruleId
    const singleRuleMatch = url.pathname.match(
      /^\/client\/v4\/zones\/([a-f0-9]{32})\/rulesets\/([^/]+)\/rules\/([^/]+)$/
    );
    if (singleRuleMatch) {
      const [, zoneId, rulesetId, ruleId] = singleRuleMatch;
      const existing = rulesets.get(zoneId);
      if (!existing || existing.id !== rulesetId) {
        return jsonResponse(404, {
          success: false,
          errors: [{ code: 10_003, message: 'could not find ruleset' }],
          messages: [],
          result: null
        });
      }
      const idx = existing.rules.findIndex((r) => r.id === ruleId);
      if (idx === -1) {
        return jsonResponse(404, {
          success: false,
          errors: [{ code: 10_003, message: `could not find rule ${ruleId}` }],
          messages: [],
          result: null
        });
      }
      if (method === 'PATCH') {
        const rulePayload = parseFakeRuleBody(rawBody);
        existing.rules[idx] = { ...rulePayload, id: ruleId };
        return jsonResponse(200, { success: true, errors: [], messages: [], result: existing });
      }
      if (method === 'DELETE') {
        existing.rules.splice(idx, 1);
        return jsonResponse(200, { success: true, errors: [], messages: [], result: existing });
      }
    }

    return jsonResponse(500, {
      success: false,
      errors: [{ code: 99_999, message: `Unhandled fake route: ${method} ${url.pathname}` }],
      messages: [],
      result: null
    });
  };

  return {
    fetch: fakeFetch,
    rulesets,
    requests,
    setForcedError(err: { status: number; message: string; code: number } | undefined) {
      forceStatus = err;
    }
  };
}

function makeEnvLayer(
  creds:
    | { type: 'apiToken'; token: string }
    | { type: 'oauth'; token: string }
    | { type: 'apiKey'; key: string; email: string } = { type: 'apiToken', token: 'test-token' }
) {
  if (creds.type === 'apiToken') {
    return Layer.succeed(
      CloudflareEnvironment,
      Effect.succeed({
        type: 'apiToken' as const,
        apiToken: Redacted.make(creds.token),
        accountId: 'acct-1',
        source: { type: 'env' as const }
      })
    );
  }
  if (creds.type === 'oauth') {
    return Layer.succeed(
      CloudflareEnvironment,
      Effect.succeed({
        type: 'oauth' as const,
        accessToken: Redacted.make(creds.token),
        expires: Date.now() + 3_600_000,
        accountId: 'acct-1',
        source: { type: 'stored' as const }
      })
    );
  }
  return Layer.succeed(
    CloudflareEnvironment,
    Effect.succeed({
      type: 'apiKey' as const,
      apiKey: Redacted.make(creds.key),
      email: Redacted.make(creds.email),
      accountId: 'acct-1',
      source: { type: 'env' as const }
    })
  );
}

async function getProviderService(fakeApi: ReturnType<typeof createFakeRulesetsApi>, envLayer = makeEnvLayer()) {
  const providerLayer = Layer.provide(CacheRuleProvider({ fetch: fakeApi.fetch }), envLayer);
  return Effect.runPromise(
    Effect.gen(function* () {
      return yield* CacheRule.Provider;
    }).pipe(Effect.provide(providerLayer))
  );
}

const dummySession: ScopedPlanStatusSession = {
  note: () => Effect.void
};

describe('CacheRuleProvider (shared-zone-safe single-rule CRUD)', () => {
  it('bootstraps the zone entrypoint ruleset when missing and creates a single rule', async () => {
    const fakeApi = createFakeRulesetsApi();
    const provider = await getProviderService(fakeApi);

    const props: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
      actionParameters: { cache: false }
    };

    const attrs = await Effect.runPromise(
      provider.reconcile({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        news: props,
        olds: undefined,
        output: undefined,
        session: dummySession,
        bindings: []
      })
    );

    expect(attrs).toEqual({
      ruleId: 'rule-1',
      rulesetId: 'ruleset-1',
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression: props.expression,
      enabled: true,
      actionParameters: { cache: false }
    });
    expect(fakeApi.requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      `GET /client/v4/zones/${TEST_ZONE_ID}/rulesets/phases/http_request_cache_settings/entrypoint`,
      `POST /client/v4/zones/${TEST_ZONE_ID}/rulesets`
    ]);
    expect(fakeApi.requests[0]?.headers.authorization).toBe('Bearer test-token');
  });

  it('appends, updates, and deletes demo rules without clobbering unrelated rules on the shared zone', async () => {
    const unrelatedManualRule: FakeRulesetRule = {
      id: 'manual-rule-99',
      ref: 'manual-rule-99',
      description: 'Operator custom rule',
      expression: 'http.host eq "other-demo.example.com"',
      action: 'set_cache_settings',
      enabled: true,
      action_parameters: { cache: false }
    };

    const fakeApi = createFakeRulesetsApi({
      [TEST_ZONE_ID]: {
        id: 'shared-entrypoint-id',
        name: 'default',
        kind: 'zone',
        phase: 'http_request_cache_settings',
        rules: [unrelatedManualRule]
      }
    });

    const provider = await getProviderService(fakeApi);

    const initialProps: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-allow',
      description: 'Todo App: Cache front door and app shell',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_CACHE_PATHS),
      actionParameters: {
        cache: true,
        edge_ttl: { mode: 'bypass_by_default' },
        browser_ttl: { mode: 'respect_origin' }
      }
    };

    // 1. Append single rule via POST .../rules (never PUT entrypoint!)
    const created = await Effect.runPromise(
      provider.reconcile({
        id: 'todo-app-cache-allow-rule',
        fqn: 'todo-app/prod/todo-app-cache-allow-rule',
        instanceId: 'inst-1',
        news: initialProps,
        olds: undefined,
        output: undefined,
        session: dummySession,
        bindings: []
      })
    );

    expect(created.rulesetId).toBe('shared-entrypoint-id');
    expect(created.ruleId).toBe('rule-1');
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules).toHaveLength(2);
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules[0]).toEqual(unrelatedManualRule);

    // 2. Update only our rule in place via PATCH .../rules/:ruleId
    const updatedProps: CacheRuleProps = {
      ...initialProps,
      description: 'Todo App: Updated cache rule',
      actionParameters: {
        cache: true,
        edge_ttl: { mode: 'respect_origin' },
        browser_ttl: { mode: 'respect_origin' }
      }
    };
    const updated = await Effect.runPromise(
      provider.reconcile({
        id: 'todo-app-cache-allow-rule',
        fqn: 'todo-app/prod/todo-app-cache-allow-rule',
        instanceId: 'inst-1',
        news: updatedProps,
        olds: initialProps,
        output: created,
        session: dummySession,
        bindings: []
      })
    );

    expect(updated.ruleId).toBe('rule-1');
    expect(updated.description).toBe('Todo App: Updated cache rule');
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules).toHaveLength(2);
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules[0]).toEqual(unrelatedManualRule);

    // 3. Delete only our rule via DELETE .../rules/:ruleId — manual rule survives
    await Effect.runPromise(
      provider.delete({
        id: 'todo-app-cache-allow-rule',
        fqn: 'todo-app/prod/todo-app-cache-allow-rule',
        instanceId: 'inst-1',
        olds: updatedProps,
        output: updated,
        session: dummySession,
        bindings: []
      })
    );

    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules).toEqual([unrelatedManualRule]);

    // 4. Deleting again is idempotent when rule is already gone
    await expect(
      Effect.runPromise(
        provider.delete({
          id: 'todo-app-cache-allow-rule',
          fqn: 'todo-app/prod/todo-app-cache-allow-rule',
          instanceId: 'inst-1',
          olds: updatedProps,
          output: updated,
          session: dummySession,
          bindings: []
        })
      )
    ).resolves.toBeUndefined();

    // Confirm PUT was never called on the shared entrypoint!
    expect(fakeApi.requests.some((r) => r.method === 'PUT')).toBe(false);
  });

  it('reconciles idempotently by ref when rule already exists without persisted output', async () => {
    const fakeApi = createFakeRulesetsApi({
      [TEST_ZONE_ID]: {
        id: 'shared-entrypoint-id',
        name: 'default',
        kind: 'zone',
        phase: 'http_request_cache_settings',
        rules: [
          {
            id: 'existing-rule-42',
            ref: 'demos-todo-app-cache-bypass',
            description: 'Old description',
            expression: 'http.host eq "todo-app.example.com"',
            action: 'set_cache_settings',
            enabled: true,
            action_parameters: { cache: false }
          }
        ]
      }
    });
    const provider = await getProviderService(fakeApi);

    const props: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
      actionParameters: { cache: false }
    };

    const attrs = await Effect.runPromise(
      provider.reconcile({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        news: props,
        olds: undefined,
        output: undefined,
        session: dummySession,
        bindings: []
      })
    );

    expect(attrs.ruleId).toBe('existing-rule-42');
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules).toHaveLength(1);
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules[0]?.description).toBe('Todo App: Bypass cache for API');
  });

  it('serializes concurrent rule reconciliations on the same fresh zone without double-creating the entrypoint', async () => {
    const fakeApi = createFakeRulesetsApi();
    const provider = await getProviderService(fakeApi);

    const bypassProps: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
      actionParameters: { cache: false }
    };
    const cacheProps: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-allow',
      description: 'Todo App: Cache front door and app shell',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_CACHE_PATHS),
      actionParameters: {
        cache: true,
        edge_ttl: { mode: 'bypass_by_default' },
        browser_ttl: { mode: 'respect_origin' }
      }
    };

    const [bypassAttrs, cacheAttrs] = await Promise.all([
      Effect.runPromise(
        provider.reconcile({
          id: 'todo-app-cache-bypass-rule',
          fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
          instanceId: 'inst-1',
          news: bypassProps,
          olds: undefined,
          output: undefined,
          session: dummySession,
          bindings: []
        })
      ),
      Effect.runPromise(
        provider.reconcile({
          id: 'todo-app-cache-allow-rule',
          fqn: 'todo-app/prod/todo-app-cache-allow-rule',
          instanceId: 'inst-2',
          news: cacheProps,
          olds: undefined,
          output: undefined,
          session: dummySession,
          bindings: []
        })
      )
    ]);

    expect(bypassAttrs.rulesetId).toBe(cacheAttrs.rulesetId);
    expect(bypassAttrs.ruleId).not.toBe(cacheAttrs.ruleId);
    expect(fakeApi.rulesets.get(TEST_ZONE_ID)?.rules).toHaveLength(2);
  });

  it('computes diff accurately for no-op, in-place update, and zone replacement', async () => {
    const fakeApi = createFakeRulesetsApi();
    const provider = await getProviderService(fakeApi);

    const baseProps: CacheRuleProps = {
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
      actionParameters: { cache: false }
    };
    const output: CacheRuleAttributes = {
      ruleId: 'rule-1',
      rulesetId: 'ruleset-1',
      zoneId: TEST_ZONE_ID,
      ref: baseProps.ref,
      description: baseProps.description,
      expression: baseProps.expression,
      enabled: true,
      actionParameters: baseProps.actionParameters
    };

    const noop = await Effect.runPromise(
      provider.diff!({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        olds: baseProps,
        news: { ...baseProps },
        oldBindings: [],
        newBindings: [],
        output
      })
    );
    expect(noop).toBeUndefined();

    const update = await Effect.runPromise(
      provider.diff!({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        olds: baseProps,
        news: { ...baseProps, description: 'Changed description' },
        oldBindings: [],
        newBindings: [],
        output
      })
    );
    expect(update).toEqual({ action: 'update' });

    const replace = await Effect.runPromise(
      provider.diff!({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        olds: baseProps,
        news: { ...baseProps, zoneId: OTHER_ZONE_ID },
        oldBindings: [],
        newBindings: [],
        output
      })
    );
    expect(replace).toEqual({ action: 'replace' });
  });

  it('reads existing rule attributes or returns undefined when absent, and supports oauth/apiKey auth headers', async () => {
    const fakeApi = createFakeRulesetsApi();
    const oauthProvider = await getProviderService(fakeApi, makeEnvLayer({ type: 'oauth', token: 'oauth-jwt' }));

    const missing = await Effect.runPromise(
      oauthProvider.read!({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        olds: {
          zoneId: TEST_ZONE_ID,
          ref: 'demos-todo-app-cache-bypass',
          description: 'Bypass',
          expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
          actionParameters: { cache: false }
        },
        output: undefined
      })
    );
    expect(missing).toBeUndefined();
    expect(fakeApi.requests[0]?.headers.authorization).toBe('Bearer oauth-jwt');

    const apiKeyProvider = await getProviderService(
      fakeApi,
      makeEnvLayer({ type: 'apiKey', key: 'global-key', email: 'ops@example.com' })
    );
    const created = await Effect.runPromise(
      apiKeyProvider.reconcile({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        news: {
          zoneId: TEST_ZONE_ID,
          ref: 'demos-todo-app-cache-bypass',
          description: 'Bypass',
          expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
          actionParameters: { cache: false }
        },
        olds: undefined,
        output: undefined,
        session: dummySession,
        bindings: []
      })
    );

    const found = await Effect.runPromise(
      apiKeyProvider.read!({
        id: 'todo-app-cache-bypass-rule',
        fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
        instanceId: 'inst-1',
        olds: {
          zoneId: TEST_ZONE_ID,
          ref: 'demos-todo-app-cache-bypass',
          description: 'Bypass',
          expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
          actionParameters: { cache: false }
        },
        output: created
      })
    );
    expect(found).toEqual(created);
    expect(fakeApi.requests.at(-1)?.headers['x-auth-key']).toBe('global-key');
    expect(fakeApi.requests.at(-1)?.headers['x-auth-email']).toBe('ops@example.com');
  });

  it('surfaces Cloudflare API errors with status and permission context', async () => {
    const fakeApi = createFakeRulesetsApi();
    fakeApi.setForcedError({ status: 403, code: 10_000, message: 'Authentication error' });
    const provider = await getProviderService(fakeApi);

    await expect(
      Effect.runPromise(
        provider.reconcile({
          id: 'todo-app-cache-bypass-rule',
          fqn: 'todo-app/prod/todo-app-cache-bypass-rule',
          instanceId: 'inst-1',
          news: {
            zoneId: TEST_ZONE_ID,
            ref: 'demos-todo-app-cache-bypass',
            description: 'Bypass',
            expression: buildCacheRuleExpression('todo-app.example.com', DEFAULT_BYPASS_CACHE_PATHS),
            actionParameters: { cache: false }
          },
          olds: undefined,
          output: undefined,
          session: dummySession,
          bindings: []
        })
      )
    ).rejects.toThrow(/403|Authentication error/i);
  });
});

function evaluateCacheRulesEffect<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const stackSpec: Omit<StackSpec, 'output'> = {
    name: 'test-stack',
    stage: 'test',
    resources: {},
    bindings: {},
    actions: {}
  };

  const fakeProviderLayer = Layer.provide(CacheRuleProvider(), makeEnvLayer());
  const testLayer = Layer.merge(Layer.succeed(Stack, stackSpec), fakeProviderLayer);

  // Narrow only the test harness layer for evaluating resource registration without hitting Cloudflare.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const result = Effect.runSync(effect.pipe(Effect.provide(testLayer as Layer.Layer<R>)));
  return { result, resources: stackSpec.resources };
}

describe('provisionCacheRules', () => {
  it('registers hostname-scoped bypass and cache rules with safe defaults for Cloudflare Access', () => {
    const { result, resources } = evaluateCacheRulesEffect(
      provisionCacheRules({
        prefix: 'todo-app',
        name: 'Todo App',
        hostname: 'todo-app.example.com',
        zoneId: TEST_ZONE_ID
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['todo-app-cache-allow-rule', 'todo-app-cache-bypass-rule']);

    expect(resources['todo-app-cache-bypass-rule'].Type).toBe('Demos.Cloudflare.CacheRule');
    expect(resources['todo-app-cache-bypass-rule'].Props).toEqual({
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-bypass',
      description: 'Todo App: Bypass cache for API',
      expression:
        'http.host eq "todo-app.example.com" and (http.request.uri.path eq "/api" or starts_with(http.request.uri.path, "/api/"))',
      enabled: true,
      actionParameters: {
        cache: false
      }
    });

    expect(resources['todo-app-cache-allow-rule'].Type).toBe('Demos.Cloudflare.CacheRule');
    expect(resources['todo-app-cache-allow-rule'].Props).toEqual({
      zoneId: TEST_ZONE_ID,
      ref: 'demos-todo-app-cache-allow',
      description: 'Todo App: Cache front door and app shell',
      expression:
        'http.host eq "todo-app.example.com" and (http.request.uri.path eq "/" or http.request.uri.path eq "/app" or starts_with(http.request.uri.path, "/app/"))',
      enabled: true,
      actionParameters: {
        cache: true,
        edge_ttl: { mode: 'bypass_by_default' },
        browser_ttl: { mode: 'respect_origin' }
      }
    });

    expect(result.bypassRule).toBe(resources['todo-app-cache-bypass-rule']);
    expect(result.cacheRule).toBe(resources['todo-app-cache-allow-rule']);
    expect(Object.keys(result).sort()).toEqual(['bypassRule', 'bypassRuleId', 'cacheRule', 'cacheRuleId', 'rulesetId']);
  });

  it('supports custom paths, TTL overrides, and explicit logical IDs', () => {
    const { resources } = evaluateCacheRulesEffect(
      provisionCacheRules({
        prefix: 'my-demo',
        name: 'My Demo',
        hostname: 'my-demo.example.com',
        zoneId: TEST_ZONE_ID,
        bypassPaths: ['/v1/api/*'],
        cachePaths: ['/', '/static/*'],
        edgeTtl: { mode: 'override_origin', default: 300 },
        browserTtl: { mode: 'override_origin', default: 60 },
        ids: {
          bypass: 'MyDemoBypassRule',
          cache: 'MyDemoAllowRule'
        }
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['MyDemoAllowRule', 'MyDemoBypassRule']);
    expect(resources.MyDemoBypassRule.Props).toMatchObject({
      expression: 'http.host eq "my-demo.example.com" and starts_with(http.request.uri.path, "/v1/api/")',
      actionParameters: { cache: false }
    });
    expect(resources.MyDemoAllowRule.Props).toMatchObject({
      expression:
        'http.host eq "my-demo.example.com" and (http.request.uri.path eq "/" or starts_with(http.request.uri.path, "/static/"))',
      actionParameters: {
        cache: true,
        edge_ttl: { mode: 'override_origin', default: 300 },
        browser_ttl: { mode: 'override_origin', default: 60 }
      }
    });
  });

  it('fails closed on invalid inputs, overlapping bypass/cache paths, or invalid TTL settings', () => {
    expect(() =>
      evaluateCacheRulesEffect(
        provisionCacheRules({
          prefix: 'todo-app',
          name: '   ',
          hostname: 'todo-app.example.com',
          zoneId: TEST_ZONE_ID
        })
      )
    ).toThrow(/name/i);

    expect(() =>
      evaluateCacheRulesEffect(
        provisionCacheRules({
          prefix: 'todo-app',
          name: 'Todo App',
          hostname: 'todo-app.example.com',
          zoneId: TEST_ZONE_ID,
          bypassPaths: ['/api', '/api/*'],
          cachePaths: ['/', '/api']
        })
      )
    ).toThrow(/overlap/i);

    expect(() =>
      evaluateCacheRulesEffect(
        provisionCacheRules({
          prefix: 'todo-app',
          name: 'Todo App',
          hostname: 'todo-app.example.com',
          zoneId: TEST_ZONE_ID,
          edgeTtl: { mode: 'override_origin' }
        })
      )
    ).toThrow(/default/i);

    expect(() =>
      evaluateCacheRulesEffect(
        provisionCacheRules({
          prefix: 'todo-app',
          name: 'Todo App',
          hostname: 'todo-app.example.com',
          zoneId: TEST_ZONE_ID,
          browserTtl: { mode: 'respect_origin', default: 60 }
        })
      )
    ).toThrow(/default/i);
  });

  it('exports cloudflareProviders() composing Cloudflare providers with CacheRuleProvider', () => {
    expect(typeof cloudflareProviders).toBe('function');
    expect(Layer.isLayer(cloudflareProviders())).toBe(true);
  });
});
