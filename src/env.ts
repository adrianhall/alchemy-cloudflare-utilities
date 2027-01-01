import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import dotenv from 'dotenv';
import { isPlaceholder, parseEmailDomain } from './access.ts';

/**
 * Options controlling how {@link loadRepoRootEnv} populates environment variables.
 */
export interface LoadRepoRootEnvOptions {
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
export interface LoadRepoRootEnvResult {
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
 * RFC 1035 DNS label validation pattern for Cloudflare Worker subdomain segments.
 */
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Cloudflare zone IDs are 32 lowercase/uppercase hexadecimal characters.
 */
const CLOUDFLARE_ZONE_ID_PATTERN = /^[a-f0-9]{32}$/i;

/**
 * Walks upward from `startDir` returning the first ancestor directory containing `marker`, or `undefined` if none is
 * found before reaching the filesystem root.
 */
function findNearestAncestorWith(startDir: string, marker: string): string | undefined {
  let current = path.resolve(startDir);
  for (;;) {
    if (existsSync(path.join(current, marker))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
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
export function loadRepoRootEnv(fromDir: string, options: LoadRepoRootEnvOptions = {}): LoadRepoRootEnvResult {
  const rootDir =
    findNearestAncestorWith(fromDir, 'pnpm-workspace.yaml')
    ?? findNearestAncestorWith(fromDir, '.git')
    ?? findNearestAncestorWith(fromDir, '.env');

  if (!rootDir) {
    return { envPath: undefined, loaded: false };
  }

  const envPath = path.join(rootDir, '.env');
  if (!existsSync(envPath)) {
    return { envPath, loaded: false };
  }

  const dotenvOptions: dotenv.DotenvConfigOptions = {
    path: envPath,
    quiet: true,
    override: options.override ?? false
  };
  if (options.processEnv) {
    dotenvOptions.processEnv = options.processEnv;
  }

  const result = dotenv.config(dotenvOptions);

  if (result.error) {
    throw result.error;
  }

  return { envPath, loaded: true };
}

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
export function resolveAppHostname(
  workerName: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const normalizedWorker = workerName.trim().toLowerCase();
  if (!normalizedWorker || isPlaceholder(normalizedWorker)) {
    throw new Error(`Invalid worker name "${workerName}". Provide a non-empty DNS-safe Worker name.`);
  }

  const workerLabels = normalizedWorker.split('.');
  if (
    normalizedWorker.startsWith('.')
    || normalizedWorker.endsWith('.')
    || normalizedWorker.includes('..')
    || workerLabels.some((label) => !DNS_LABEL_PATTERN.test(label))
  ) {
    throw new Error(`Invalid worker name "${workerName}". Worker name must contain valid DNS labels.`);
  }

  const parsedDomain = parseEmailDomain(env.CLOUDFLARE_DOMAIN);
  if (!parsedDomain.ok) {
    throw new Error(
      `CLOUDFLARE_DOMAIN is missing or invalid (${parsedDomain.reason}) Run \`pnpm run setup\` before deploying.`
    );
  }

  const hostname = `${normalizedWorker}.${parsedDomain.domain}`;
  if (hostname.length > 253) {
    throw new Error(`Resolved hostname "${hostname}" exceeds the 253-character DNS limit.`);
  }

  return hostname;
}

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
export function resolveCloudflareZoneId(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const raw = env.CLOUDFLARE_ZONE_ID?.trim();
  if (!raw || isPlaceholder(raw) || !CLOUDFLARE_ZONE_ID_PATTERN.test(raw)) {
    throw new Error(
      'CLOUDFLARE_ZONE_ID is missing or invalid (expected a 32-character hexadecimal Cloudflare zone ID). Run `pnpm run setup` before deploying.'
    );
  }
  return raw.toLowerCase();
}
