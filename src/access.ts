import process from 'node:process';

/**
 * Allowed `include` clause for a private Cloudflare Access `allow` policy.
 */
export type PrivateAccessPolicyInclude =
  | readonly [{ readonly emailDomain: { readonly domain: string } }]
  | readonly ['everyone'];

/**
 * Validated Cloudflare Access identity provider and reusable `allow` policy configuration.
 */
export interface PrivateAccessConfig {
  /**
   * Whether access is restricted to a single email domain or open to any authenticated user of the configured IdP(s).
   */
  readonly mode: 'domain' | 'unrestricted';

  /**
   * Normalized email domain when `mode` is `'domain'`, or `null` when explicitly unrestricted.
   */
  readonly domain: string | null;

  /**
   * Non-empty deduplicated list of Cloudflare Access identity provider IDs.
   */
  readonly allowedIdps: readonly [string, ...Array<string>];

  /**
   * Enables automatic IdP redirect when exactly one identity provider is configured.
   */
  readonly autoRedirectToIdentity: boolean;

  /**
   * Access policy decision emitted for private applications.
   */
  readonly policyDecision: 'allow';

  /**
   * Policy `include` rules derived from `mode` and `domain`.
   */
  readonly policyInclude: PrivateAccessPolicyInclude;
}

/**
 * Result of validating a single bare email domain string.
 */
export type EmailDomainParseResult =
  | { readonly ok: true; readonly domain: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Result of parsing `CLOUDFLARE_IDP_DOMAIN` from an environment record.
 */
export type IdpDomainEnvResult =
  | { readonly status: 'missing'; readonly reason: string }
  | { readonly status: 'unrestricted'; readonly domain: '' }
  | { readonly status: 'domain'; readonly domain: string }
  | { readonly status: 'invalid'; readonly reason: string };

/**
 * Result of parsing a comma-separated `CLOUDFLARE_IDP_LIST` string.
 */
export type IdpListParseResult =
  | { readonly ok: true; readonly ids: readonly [string, ...Array<string>] }
  | { readonly ok: false; readonly reason: string };

/**
 * Thrown when Cloudflare Access environment configuration is missing or invalid before provisioning.
 */
export class AccessConfigError extends Error {
  /**
   * Creates a new {@link AccessConfigError}.
   *
   * @param message - Actionable description of the Access configuration failure.
   */
  constructor(message: string) {
    super(message);
    this.name = 'AccessConfigError';
  }
}

/**
 * RFC 1035 DNS label validation pattern for domain segments.
 */
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Top-level domain validation pattern accepting alphabetic TLDs and Punycode (`xn--`) labels.
 */
const DNS_TLD_PATTERN = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/**
 * Returns whether a value is an angle-bracket placeholder such as `<domain>` left behind from `.env.example`.
 *
 * @param value - Candidate environment variable value to inspect.
 * @returns `true` when the trimmed value is wrapped in `<...>` angle brackets.
 */
export function isPlaceholder(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  return /^<[^>]+>$/.test(value.trim());
}

/**
 * Validates and normalizes a single bare DNS domain, rejecting emails, URLs, wildcards, placeholders, and lists.
 *
 * @param value - Raw domain string to validate.
 * @returns Normalized lowercase domain when valid, or an error reason when invalid.
 */
export function parseEmailDomain(value: string | undefined): EmailDomainParseResult {
  if (value === undefined) {
    return { ok: false, reason: 'Email domain is required.' };
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return { ok: false, reason: 'Email domain cannot be blank.' };
  }
  if (isPlaceholder(normalized)) {
    return { ok: false, reason: `Email domain "${value}" is a placeholder value.` };
  }
  if (normalized.includes('@')) {
    return { ok: false, reason: 'Enter a bare domain (for example example.com), not an email address.' };
  }
  if (normalized.includes('://') || normalized.includes('/') || normalized.includes(':')) {
    return { ok: false, reason: 'Enter a bare domain (for example example.com), not a URL or host with port.' };
  }
  if (normalized.includes('*')) {
    return { ok: false, reason: 'Enter a bare domain without wildcards.' };
  }
  if (normalized.includes(',') || /\s/.test(normalized)) {
    return { ok: false, reason: 'Enter a single bare domain, not a list.' };
  }
  if (normalized.length > 253 || normalized.startsWith('.') || normalized.endsWith('.') || normalized.includes('..')) {
    return { ok: false, reason: `"${value.trim()}" is not a valid email domain.` };
  }

  const labels = normalized.split('.');
  if (labels.length < 2) {
    return { ok: false, reason: `"${value.trim()}" must include a top-level domain (for example example.com).` };
  }

  for (const label of labels) {
    if (!DNS_LABEL_PATTERN.test(label)) {
      return { ok: false, reason: `"${value.trim()}" is not a valid email domain.` };
    }
  }

  const tld = labels.at(-1);
  if (!tld || !DNS_TLD_PATTERN.test(tld)) {
    return { ok: false, reason: `"${value.trim()}" does not have a valid top-level domain.` };
  }

  return { ok: true, domain: normalized };
}

/**
 * Parses `CLOUDFLARE_IDP_DOMAIN` from an environment record, distinguishing absent, explicit empty string, valid bare
 * domain, and invalid values.
 *
 * @param env - Environment variable map to inspect.
 * @returns Discriminated status indicating whether the domain is missing, unrestricted, normalized, or invalid.
 */
export function parseIdpDomainEnv(env: Readonly<Record<string, string | undefined>>): IdpDomainEnvResult {
  if (!Object.hasOwn(env, 'CLOUDFLARE_IDP_DOMAIN') || env.CLOUDFLARE_IDP_DOMAIN === undefined) {
    return {
      status: 'missing',
      reason: 'CLOUDFLARE_IDP_DOMAIN is missing (an absent key is incomplete setup, not unrestricted access).'
    };
  }

  const raw = env.CLOUDFLARE_IDP_DOMAIN;
  if (raw === '') {
    return { status: 'unrestricted', domain: '' };
  }
  if (isPlaceholder(raw)) {
    return {
      status: 'invalid',
      reason: `CLOUDFLARE_IDP_DOMAIN "${raw}" is a placeholder value.`
    };
  }
  if (raw.trim() === '') {
    return {
      status: 'invalid',
      reason: 'CLOUDFLARE_IDP_DOMAIN cannot contain only whitespace; set "" explicitly for no email-domain restriction.'
    };
  }

  const parsed = parseEmailDomain(raw);
  if (!parsed.ok) {
    return { status: 'invalid', reason: parsed.reason };
  }

  return { status: 'domain', domain: parsed.domain };
}

/**
 * Parses a comma-separated `CLOUDFLARE_IDP_LIST`, trimming entries, rejecting blanks or placeholders, and deduplicating
 * IDs in declaration order.
 *
 * @param value - Raw `CLOUDFLARE_IDP_LIST` environment value.
 * @returns Non-empty deduplicated tuple of identity provider IDs when valid, or an error reason when invalid.
 */
export function parseIdpList(value: string | undefined): IdpListParseResult {
  if (value === undefined || value.trim() === '') {
    return { ok: false, reason: 'CLOUDFLARE_IDP_LIST is missing or empty.' };
  }
  if (isPlaceholder(value)) {
    return { ok: false, reason: `CLOUDFLARE_IDP_LIST "${value}" is a placeholder value.` };
  }

  const entries = value.split(',');
  const seen = new Set<string>();
  const ids: Array<string> = [];

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) {
      return { ok: false, reason: 'CLOUDFLARE_IDP_LIST contains an empty entry.' };
    }
    if (isPlaceholder(entry)) {
      return { ok: false, reason: `CLOUDFLARE_IDP_LIST contains a placeholder entry "${entry}".` };
    }
    if (/\s/.test(entry)) {
      return { ok: false, reason: `CLOUDFLARE_IDP_LIST entry "${entry}" must be a Cloudflare identity provider ID.` };
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      ids.push(entry);
    }
  }

  const [first, ...rest] = ids;
  if (!first) {
    return { ok: false, reason: 'CLOUDFLARE_IDP_LIST must include at least one identity provider ID.' };
  }

  return { ok: true, ids: [first, ...rest] };
}

/**
 * Resolves validated Alchemy Access application and reusable `allow` policy settings from environment variables.
 *
 * Fails closed on missing, blank whitespace, placeholder, or malformed `CLOUDFLARE_IDP_LIST` or
 * `CLOUDFLARE_IDP_DOMAIN`. An authenticated `allow` policy with `include: ['everyone']` is emitted strictly when
 * `CLOUDFLARE_IDP_DOMAIN` is explicitly set to `""` and paired with a validated, non-empty `CLOUDFLARE_IDP_LIST`.
 *
 * @param env - Environment variable map containing `CLOUDFLARE_IDP_LIST` and `CLOUDFLARE_IDP_DOMAIN`. Defaults to
 *   `process.env`.
 * @returns Normalized Access identity provider list, redirect flag, and policy `include` rules.
 * @throws {AccessConfigError} When `CLOUDFLARE_IDP_LIST` or `CLOUDFLARE_IDP_DOMAIN` is missing, blank whitespace, a
 *   placeholder, or invalid.
 */
export function resolvePrivateAccessConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): PrivateAccessConfig {
  const idpList = parseIdpList(env.CLOUDFLARE_IDP_LIST);
  if (!idpList.ok) {
    throw new AccessConfigError(`${idpList.reason} Run \`pnpm run setup\` to configure approved identity providers.`);
  }

  const domainResult = parseIdpDomainEnv(env);
  if (domainResult.status === 'missing' || domainResult.status === 'invalid') {
    throw new AccessConfigError(
      `${domainResult.reason} Run \`pnpm run setup\` to configure CLOUDFLARE_IDP_DOMAIN before deploying.`
    );
  }

  const allowedIdps = idpList.ids;
  const autoRedirectToIdentity = allowedIdps.length === 1;

  if (domainResult.status === 'unrestricted') {
    return {
      mode: 'unrestricted',
      domain: null,
      allowedIdps,
      autoRedirectToIdentity,
      policyDecision: 'allow',
      policyInclude: ['everyone']
    };
  }

  return {
    mode: 'domain',
    domain: domainResult.domain,
    allowedIdps,
    autoRedirectToIdentity,
    policyDecision: 'allow',
    policyInclude: [{ emailDomain: { domain: domainResult.domain } }]
  };
}
