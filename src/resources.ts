import { gen } from 'effect/Effect';
import type { Effect } from 'effect/Effect';
import { Access, D1 } from '@alchemy.run/cloudflare';
import type { Providers } from '@alchemy.run/cloudflare';
import { AccessConfigError, isPlaceholder, parseEmailDomain } from './access.ts';
import type { PrivateAccessConfig, PrivateAccessPolicyInclude } from './access.ts';

/**
 * Configuration options for {@link provisionD1}.
 */
export interface ProvisionD1Options {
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
export interface AccessResourceLogicalIds {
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
export type ProvisionPublicAccessOptions = BaseProvisionAccessOptions;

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
export interface ProvisionPrivateAccessFromConfigOptions extends BaseProvisionPrivateAccessOptions {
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
export interface ProvisionPrivateAccessDirectOptions extends BaseProvisionPrivateAccessOptions {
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
export type ProvisionPrivateAccessOptions =
  | ProvisionPrivateAccessFromConfigOptions
  | ProvisionPrivateAccessDirectOptions;

/**
 * Provisioned Alchemy resources and stack output identifiers returned by {@link provisionPublicAccess} and
 * {@link provisionPrivateAccess}.
 */
export interface ProvisionAccessResult {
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

interface NormalizedTargets {
  readonly domain: string;
  readonly destinations?: ReadonlyArray<{ readonly type: 'public'; readonly uri: string }>;
}

interface ResolvedPrivateAccessInput {
  readonly allowedIdps: ReadonlyArray<string>;
  readonly policyInclude: PrivateAccessPolicyInclude;
  readonly autoRedirectToIdentity: boolean;
}

/**
 * Validates and trims a required non-empty string option.
 *
 * @param value - Candidate string value.
 * @param fieldName - Option field name included in error messages.
 * @returns Trimmed non-empty string.
 * @throws {Error} When `value` is blank.
 */
function requireNonEmpty(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Access option \`${fieldName}\` must be a non-empty string.`);
  }
  return trimmed;
}

/**
 * Resolves a hostname and optional path list into Cloudflare Access `domain` and `destinations` values.
 *
 * @param rawHostname - Deployed hostname.
 * @param paths - Optional list of path patterns on `rawHostname`.
 * @returns Resolved `domain` and optional `destinations` array.
 * @throws {Error} When `rawHostname` is blank, `paths` is empty, or any path entry is blank.
 */
function resolveAccessTargets(rawHostname: string, paths: ReadonlyArray<string> | undefined): NormalizedTargets {
  const hostname = requireNonEmpty(rawHostname, 'hostname').replace(/\/+$/, '');
  if (!hostname) {
    throw new Error('Access option `hostname` must be a non-empty hostname.');
  }

  if (paths === undefined) {
    return { domain: hostname };
  }

  if (paths.length === 0) {
    throw new Error('Access option `paths` must be a non-empty array when provided.');
  }

  const uniqueUris = new Set<string>();
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new Error('Access path fragments must be non-empty strings.');
    }
    const uri = trimmed === '/' ? hostname : `${hostname}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`;
    uniqueUris.add(uri);
  }

  const uris = [...uniqueUris];
  const primaryDomain = uris[0];
  if (!primaryDomain) {
    throw new Error('Access option `paths` must contain at least one path.');
  }

  return {
    domain: primaryDomain,
    destinations: uris.map((uri) => ({ type: 'public' as const, uri }))
  };
}

/**
 * Validates and normalizes `allowedIdps`, `policyInclude`, and `autoRedirectToIdentity` for private Access.
 *
 * @param options - Private Access configuration options.
 * @returns Normalized IdP list, policy include rules, and auto-redirect flag.
 * @throws {AccessConfigError} When `allowedIdps` is empty/invalid or `emailDomain` is malformed.
 */
function resolvePrivateAccessInput(options: ProvisionPrivateAccessOptions): ResolvedPrivateAccessInput {
  if (options.accessConfig !== undefined) {
    const normalizedIdps = normalizeAllowedIdps(options.accessConfig.allowedIdps);
    return {
      allowedIdps: normalizedIdps,
      policyInclude: options.accessConfig.policyInclude,
      autoRedirectToIdentity: options.autoRedirectToIdentity ?? options.accessConfig.autoRedirectToIdentity
    };
  }

  const normalizedIdps = normalizeAllowedIdps(options.allowedIdps);
  let policyInclude: PrivateAccessPolicyInclude;
  if (options.emailDomain === null) {
    policyInclude = ['everyone'];
  } else {
    const parsedDomain = parseEmailDomain(options.emailDomain);
    if (!parsedDomain.ok) {
      throw new AccessConfigError(`Invalid private Access \`emailDomain\`: ${parsedDomain.reason}`);
    }
    policyInclude = [{ emailDomain: { domain: parsedDomain.domain } }];
  }

  return {
    allowedIdps: normalizedIdps,
    policyInclude,
    autoRedirectToIdentity: options.autoRedirectToIdentity ?? normalizedIdps.length === 1
  };
}

/**
 * Validates, trims, and deduplicates an array of Cloudflare Access identity provider UUIDs.
 *
 * @param rawIdps - Candidate list of identity provider IDs.
 * @returns Non-empty deduplicated array of validated identity provider IDs.
 * @throws {AccessConfigError} When the list is empty or contains blank or placeholder values.
 */
function normalizeAllowedIdps(rawIdps: ReadonlyArray<string>): ReadonlyArray<string> {
  if (rawIdps.length === 0) {
    throw new AccessConfigError('provisionPrivateAccess requires at least one approved identity provider ID.');
  }

  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const rawIdp of rawIdps) {
    const trimmed = rawIdp.trim();
    if (!trimmed) {
      throw new AccessConfigError('provisionPrivateAccess `allowedIdps` entries must be non-empty strings.');
    }
    if (isPlaceholder(trimmed)) {
      throw new AccessConfigError(`provisionPrivateAccess \`allowedIdps\` contains a placeholder value: "${trimmed}".`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }

  return normalized;
}

/**
 * Provisions a Cloudflare D1 database in Alchemy with `readReplication: { mode: 'disabled' }` by default and optional
 * declarative SQL migrations.
 *
 * @param options - Logical ID, database name, optional migrations, and D1 resource overrides.
 * @returns Alchemy Effect yielding the provisioned {@link D1.Database} resource.
 */
export function provisionD1(options: ProvisionD1Options): Effect<D1.Database, never, Providers> {
  const logicalId = options.id ?? 'AppDb';
  const props: D1.DatabaseProps = {
    name: options.name,
    readReplication: options.readReplication ?? { mode: 'disabled' }
  };
  if (options.migrations !== undefined) {
    props.migrations = options.migrations;
  }
  if (options.primaryLocationHint !== undefined) {
    props.primaryLocationHint = options.primaryLocationHint;
  }
  if (options.jurisdiction !== undefined) {
    props.jurisdiction = options.jurisdiction;
  }
  if (options.importFiles !== undefined) {
    props.importFiles = options.importFiles;
  }
  if (options.clone !== undefined) {
    props.clone = options.clone;
  }

  return D1.Database(logicalId, props);
}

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
export function provisionPublicAccess(
  options: ProvisionPublicAccessOptions
): Effect<ProvisionAccessResult, never, Providers> {
  const prefix = requireNonEmpty(options.prefix, 'prefix');
  const appName = requireNonEmpty(options.name, 'name');
  const targets = resolveAccessTargets(options.hostname, options.paths);

  const policyId = options.ids?.policy ?? `${prefix}-policy`;
  const applicationId = options.ids?.application ?? `${prefix}-application`;
  const policyName = options.policyName ? requireNonEmpty(options.policyName, 'policyName') : `${appName} Bypass`;
  const appLauncherVisible = options.appLauncherVisible ?? false;

  return gen(function* () {
    const policy = yield* Access.Policy(policyId, {
      name: policyName,
      decision: 'bypass',
      include: ['everyone']
    });

    // oxlint-disable-next-line cf/no-overprovisioned-access-policy -- Attached policy is the dedicated `decision: 'bypass'` Access.Policy created immediately above; the static rule only recognizes inline bypass policy objects.
    const applicationProps: Omit<Access.ApplicationProps, 'policies'> & { policies: [Access.Policy] } = {
      name: appName,
      type: 'self_hosted',
      domain: targets.domain,
      appLauncherVisible,
      policies: [policy]
    };
    if (targets.destinations !== undefined) {
      applicationProps.destinations = targets.destinations;
    }

    const application = yield* Access.Application(applicationId, applicationProps);

    return {
      application,
      policy,
      applicationId: application.applicationId,
      audience: application.aud,
      policyId: policy.policyId
    };
  });
}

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
export function provisionPrivateAccess(
  options: ProvisionPrivateAccessOptions
): Effect<ProvisionAccessResult, never, Providers> {
  const prefix = requireNonEmpty(options.prefix, 'prefix');
  const appName = requireNonEmpty(options.name, 'name');
  const targets = resolveAccessTargets(options.hostname, options.paths);
  const accessInput = resolvePrivateAccessInput(options);

  const policyId = options.ids?.policy ?? `${prefix}-policy`;
  const applicationId = options.ids?.application ?? `${prefix}-application`;
  const policyName = options.policyName
    ? requireNonEmpty(options.policyName, 'policyName')
    : `${appName} Authorized Users`;
  const sessionDuration = options.sessionDuration ?? '8h';
  const appLauncherVisible = options.appLauncherVisible ?? true;

  return gen(function* () {
    const policy = yield* Access.Policy(policyId, {
      name: policyName,
      decision: 'allow',
      include: [...accessInput.policyInclude],
      sessionDuration
    });

    const applicationProps: Omit<Access.ApplicationProps, 'policies'> & { policies: [Access.Policy] } = {
      name: appName,
      type: 'self_hosted',
      domain: targets.domain,
      allowedIdps: [...accessInput.allowedIdps],
      autoRedirectToIdentity: accessInput.autoRedirectToIdentity,
      httpOnlyCookieAttribute: true,
      sameSiteCookieAttribute: 'lax',
      sessionDuration,
      appLauncherVisible,
      policies: [policy]
    };
    if (targets.destinations !== undefined) {
      applicationProps.destinations = targets.destinations;
    }

    const application = yield* Access.Application(applicationId, applicationProps);

    return {
      application,
      policy,
      applicationId: application.applicationId,
      audience: application.aud,
      policyId: policy.policyId
    };
  });
}
