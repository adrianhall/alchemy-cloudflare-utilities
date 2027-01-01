/**
 * Allowed `include` clause for a private Cloudflare Access `allow` policy.
 */
export type PrivateAccessPolicyInclude = readonly [{
  readonly emailDomain: {
    readonly domain: string;
  };
}] | readonly ['everyone'];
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
export type EmailDomainParseResult = {
  readonly ok: true;
  readonly domain: string;
} | {
  readonly ok: false;
  readonly reason: string;
};
/**
 * Result of parsing `CLOUDFLARE_IDP_DOMAIN` from an environment record.
 */
export type IdpDomainEnvResult = {
  readonly status: 'missing';
  readonly reason: string;
} | {
  readonly status: 'unrestricted';
  readonly domain: '';
} | {
  readonly status: 'domain';
  readonly domain: string;
} | {
  readonly status: 'invalid';
  readonly reason: string;
};
/**
 * Result of parsing a comma-separated `CLOUDFLARE_IDP_LIST` string.
 */
export type IdpListParseResult = {
  readonly ok: true;
  readonly ids: readonly [string, ...Array<string>];
} | {
  readonly ok: false;
  readonly reason: string;
};
/**
 * Thrown when Cloudflare Access environment configuration is missing or invalid before provisioning.
 */
export declare class AccessConfigError extends Error {
  /**
   * Creates a new {@link AccessConfigError}.
   *
   * @param message - Actionable description of the Access configuration failure.
   */
  constructor(message: string);
}
/**
 * Returns whether a value is an angle-bracket placeholder such as `<domain>` left behind from `.env.example`.
 *
 * @param value - Candidate environment variable value to inspect.
 * @returns `true` when the trimmed value is wrapped in `<...>` angle brackets.
 */
export declare function isPlaceholder(value: string | undefined): boolean;
/**
 * Validates and normalizes a single bare DNS domain, rejecting emails, URLs, wildcards, placeholders, and lists.
 *
 * @param value - Raw domain string to validate.
 * @returns Normalized lowercase domain when valid, or an error reason when invalid.
 */
export declare function parseEmailDomain(value: string | undefined): EmailDomainParseResult;
/**
 * Parses `CLOUDFLARE_IDP_DOMAIN` from an environment record, distinguishing absent, explicit empty string, valid bare
 * domain, and invalid values.
 *
 * @param env - Environment variable map to inspect.
 * @returns Discriminated status indicating whether the domain is missing, unrestricted, normalized, or invalid.
 */
export declare function parseIdpDomainEnv(env: Readonly<Record<string, string | undefined>>): IdpDomainEnvResult;
/**
 * Parses a comma-separated `CLOUDFLARE_IDP_LIST`, trimming entries, rejecting blanks or placeholders, and deduplicating
 * IDs in declaration order.
 *
 * @param value - Raw `CLOUDFLARE_IDP_LIST` environment value.
 * @returns Non-empty deduplicated tuple of identity provider IDs when valid, or an error reason when invalid.
 */
export declare function parseIdpList(value: string | undefined): IdpListParseResult;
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
export declare function resolvePrivateAccessConfig(env?: Readonly<Record<string, string | undefined>>): PrivateAccessConfig;