import { Stack } from 'alchemy';
import type { ResourceLike, StackSpec } from 'alchemy';
import { provide, runSync } from 'effect/Effect';
import type { Effect } from 'effect/Effect';
import { merge, succeed } from 'effect/Layer';
import { describe, expect, it } from 'vite-plus/test';
import { Providers } from '@alchemy.run/cloudflare';
import { AccessConfigError, resolvePrivateAccessConfig } from '../../src/access.ts';
import type { PrivateAccessConfig } from '../../src/access.ts';
import { provisionD1, provisionPrivateAccess, provisionPublicAccess } from '../../src/resources.ts';

interface EvaluatedStackEffect<A> {
  readonly result: A;
  readonly resources: Record<string, ResourceLike>;
}

/**
 * Evaluates an Alchemy resource Effect against an in-memory StackContext without hitting Cloudflare APIs.
 */
function evaluateStackEffect<A, E>(effect: Effect<A, E, Providers>): EvaluatedStackEffect<A> {
  const stackSpec: Omit<StackSpec, 'output'> = {
    name: 'test-stack',
    stage: 'test',
    resources: {},
    bindings: {},
    actions: {}
  };

  const testLayer = merge(
    succeed(Stack, stackSpec),
    succeed(Providers, {
      kind: 'ProviderCollection',
      get: () => undefined,
      providers: {}
    })
  );

  const result = runSync(effect.pipe(provide(testLayer)));
  return { result, resources: stackSpec.resources };
}

describe('provisionD1', () => {
  it('defaults readReplication to disabled and supports explicit logical ID and declarative migrations', () => {
    const { result, resources } = evaluateStackEffect(
      provisionD1({
        id: 'TodoAppDb',
        name: 'todo-app-db',
        migrations: './migrations'
      })
    );

    expect(result.LogicalId).toBe('TodoAppDb');
    expect(resources.TodoAppDb).toBeDefined();
    expect(resources.TodoAppDb.Type).toBe('Cloudflare.D1Database');
    expect(resources.TodoAppDb.Props).toEqual({
      name: 'todo-app-db',
      readReplication: { mode: 'disabled' },
      migrations: './migrations'
    });
  });

  it('uses AppDb as default logical ID when omitted and allows overriding optional D1 properties', () => {
    const { resources } = evaluateStackEffect(
      provisionD1({
        name: 'analytics-db',
        readReplication: { mode: 'auto' },
        primaryLocationHint: 'wnam',
        jurisdiction: 'eu'
      })
    );

    expect(resources.AppDb).toBeDefined();
    expect(resources.AppDb.Props).toEqual({
      name: 'analytics-db',
      readReplication: { mode: 'auto' },
      primaryLocationHint: 'wnam',
      jurisdiction: 'eu'
    });
  });
});

describe('provisionPublicAccess', () => {
  it('creates <prefix>-application and <prefix>-policy for a hostname-level public bypass app', () => {
    const { result, resources } = evaluateStackEffect(
      provisionPublicAccess({
        prefix: 'todo-app-public',
        name: 'Todo App (Public Front Door)',
        policyName: 'Todo App Public Bypass',
        hostname: 'todo-app.example.com'
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['todo-app-public-application', 'todo-app-public-policy']);

    expect(resources['todo-app-public-policy'].Type).toBe('Cloudflare.Access.Policy');
    expect(resources['todo-app-public-policy'].Props).toEqual({
      name: 'Todo App Public Bypass',
      decision: 'bypass',
      include: ['everyone']
    });

    expect(resources['todo-app-public-application'].Type).toBe('Cloudflare.Access.Application');
    expect(resources['todo-app-public-application'].Props).toEqual({
      name: 'Todo App (Public Front Door)',
      type: 'self_hosted',
      domain: 'todo-app.example.com',
      appLauncherVisible: false,
      policies: [resources['todo-app-public-policy']]
    });

    expect(result.application).toBe(resources['todo-app-public-application']);
    expect(result.policy).toBe(resources['todo-app-public-policy']);
    expect(Object.keys(result).sort()).toEqual(['application', 'applicationId', 'audience', 'policy', 'policyId']);
  });

  it('supports path-scoped public destinations, root "/" normalization, and explicit logical ID overrides', () => {
    const { resources } = evaluateStackEffect(
      provisionPublicAccess({
        prefix: 'demo-public',
        name: 'Demo Public',
        hostname: 'demo.example.com',
        paths: ['/', 'health', '/assets/*'],
        ids: {
          application: 'DemoPublicApp',
          policy: 'DemoPublicPolicy'
        }
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['DemoPublicApp', 'DemoPublicPolicy']);
    expect(resources.DemoPublicPolicy.Props).toEqual({
      name: 'Demo Public Bypass',
      decision: 'bypass',
      include: ['everyone']
    });
    expect(resources.DemoPublicApp.Props).toEqual({
      name: 'Demo Public',
      type: 'self_hosted',
      domain: 'demo.example.com',
      destinations: [
        { type: 'public', uri: 'demo.example.com' },
        { type: 'public', uri: 'demo.example.com/health' },
        { type: 'public', uri: 'demo.example.com/assets/*' }
      ],
      appLauncherVisible: false,
      policies: [resources.DemoPublicPolicy]
    });
  });

  it('fails closed when prefix, hostname, or explicit paths are empty', () => {
    expect(() =>
      evaluateStackEffect(
        provisionPublicAccess({
          prefix: '   ',
          name: 'Public',
          hostname: 'demo.example.com'
        })
      )
    ).toThrow(/prefix/i);

    expect(() =>
      evaluateStackEffect(
        provisionPublicAccess({
          prefix: 'demo-public',
          name: 'Public',
          hostname: '   '
        })
      )
    ).toThrow(/hostname/i);

    expect(() =>
      evaluateStackEffect(
        provisionPublicAccess({
          prefix: 'demo-public',
          name: 'Public',
          hostname: 'demo.example.com',
          paths: []
        })
      )
    ).toThrow(/paths/i);
  });
});

describe('provisionPrivateAccess', () => {
  it('creates <prefix>-application and <prefix>-policy from resolved accessConfig with hardened defaults', () => {
    const accessConfig = resolvePrivateAccessConfig({
      CLOUDFLARE_IDP_LIST: 'idp-google',
      CLOUDFLARE_IDP_DOMAIN: 'example.com'
    });

    const { result, resources } = evaluateStackEffect(
      provisionPrivateAccess({
        prefix: 'todo-app-private',
        name: 'Todo App',
        policyName: 'Todo App Authorized Users',
        hostname: 'todo-app.example.com',
        paths: ['/app', '/app/*', '/api', '/api/*'],
        accessConfig
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['todo-app-private-application', 'todo-app-private-policy']);

    expect(resources['todo-app-private-policy'].Type).toBe('Cloudflare.Access.Policy');
    expect(resources['todo-app-private-policy'].Props).toEqual({
      name: 'Todo App Authorized Users',
      decision: 'allow',
      include: [{ emailDomain: { domain: 'example.com' } }],
      sessionDuration: '8h'
    });

    expect(resources['todo-app-private-application'].Type).toBe('Cloudflare.Access.Application');
    expect(resources['todo-app-private-application'].Props).toEqual({
      name: 'Todo App',
      type: 'self_hosted',
      domain: 'todo-app.example.com/app',
      destinations: [
        { type: 'public', uri: 'todo-app.example.com/app' },
        { type: 'public', uri: 'todo-app.example.com/app/*' },
        { type: 'public', uri: 'todo-app.example.com/api' },
        { type: 'public', uri: 'todo-app.example.com/api/*' }
      ],
      allowedIdps: ['idp-google'],
      autoRedirectToIdentity: true,
      httpOnlyCookieAttribute: true,
      sameSiteCookieAttribute: 'lax',
      sessionDuration: '8h',
      appLauncherVisible: true,
      policies: [resources['todo-app-private-policy']]
    });

    expect(result.application).toBe(resources['todo-app-private-application']);
    expect(result.policy).toBe(resources['todo-app-private-policy']);
    expect(Object.keys(result).sort()).toEqual(['application', 'applicationId', 'audience', 'policy', 'policyId']);
  });

  it('accepts direct allowedIdps and emailDomain fields for hostname-wide or path-scoped private apps', () => {
    const { resources: domainResources } = evaluateStackEffect(
      provisionPrivateAccess({
        prefix: 'admin-private',
        name: 'Admin Console',
        hostname: 'admin.example.com',
        allowedIdps: [' idp-google ', 'idp-okta', 'idp-google'],
        emailDomain: '  Corp.Example.COM ',
        sessionDuration: '4h',
        appLauncherVisible: false
      })
    );

    expect(domainResources['admin-private-policy'].Props).toEqual({
      name: 'Admin Console Authorized Users',
      decision: 'allow',
      include: [{ emailDomain: { domain: 'corp.example.com' } }],
      sessionDuration: '4h'
    });
    expect(domainResources['admin-private-application'].Props).toEqual({
      name: 'Admin Console',
      type: 'self_hosted',
      domain: 'admin.example.com',
      allowedIdps: ['idp-google', 'idp-okta'],
      autoRedirectToIdentity: false,
      httpOnlyCookieAttribute: true,
      sameSiteCookieAttribute: 'lax',
      sessionDuration: '4h',
      appLauncherVisible: false,
      policies: [domainResources['admin-private-policy']]
    });

    const { resources: unrestrictedResources } = evaluateStackEffect(
      provisionPrivateAccess({
        prefix: 'partner-private',
        name: 'Partner Portal',
        hostname: 'partners.example.com',
        paths: ['portal', '/portal/*'],
        allowedIdps: ['idp-github'],
        emailDomain: null,
        ids: {
          application: 'PartnerPortalApp',
          policy: 'PartnerPortalPolicy'
        }
      })
    );

    expect(Object.keys(unrestrictedResources).sort()).toEqual(['PartnerPortalApp', 'PartnerPortalPolicy']);
    expect(unrestrictedResources.PartnerPortalPolicy.Props).toMatchObject({
      decision: 'allow',
      include: ['everyone']
    });
    expect(unrestrictedResources.PartnerPortalApp.Props).toMatchObject({
      domain: 'partners.example.com/portal',
      destinations: [
        { type: 'public', uri: 'partners.example.com/portal' },
        { type: 'public', uri: 'partners.example.com/portal/*' }
      ],
      allowedIdps: ['idp-github'],
      autoRedirectToIdentity: true
    });
  });

  it('fails closed on invalid prefix, paths, allowedIdps, or emailDomain', () => {
    const validAccessConfig = resolvePrivateAccessConfig({
      CLOUDFLARE_IDP_LIST: 'idp-1',
      CLOUDFLARE_IDP_DOMAIN: 'example.com'
    });

    expect(() =>
      evaluateStackEffect(
        provisionPrivateAccess({
          prefix: '',
          name: 'Demo',
          hostname: 'demo.example.com',
          accessConfig: validAccessConfig
        })
      )
    ).toThrow(/prefix/i);

    expect(() =>
      evaluateStackEffect(
        provisionPrivateAccess({
          prefix: 'demo-private',
          name: 'Demo',
          hostname: 'demo.example.com',
          paths: [],
          accessConfig: validAccessConfig
        })
      )
    ).toThrow(/paths/i);

    expect(() =>
      evaluateStackEffect(
        provisionPrivateAccess({
          prefix: 'demo-private',
          name: 'Demo',
          hostname: 'demo.example.com',
          allowedIdps: [],
          emailDomain: 'example.com'
        })
      )
    ).toThrow(AccessConfigError);

    expect(() =>
      evaluateStackEffect(
        provisionPrivateAccess({
          prefix: 'demo-private',
          name: 'Demo',
          hostname: 'demo.example.com',
          allowedIdps: ['idp-1'],
          emailDomain: 'not-a-domain'
        })
      )
    ).toThrow(AccessConfigError);

    const mutableIdps: Array<string> = ['idp-1'];
    const invalidAccessConfig: PrivateAccessConfig = {
      ...validAccessConfig,
      allowedIdps: ['idp-1']
    };
    Object.defineProperty(invalidAccessConfig, 'allowedIdps', { value: mutableIdps.slice(1) });

    expect(() =>
      evaluateStackEffect(
        provisionPrivateAccess({
          prefix: 'demo-private',
          name: 'Demo',
          hostname: 'demo.example.com',
          accessConfig: invalidAccessConfig
        })
      )
    ).toThrow(AccessConfigError);
  });
});
