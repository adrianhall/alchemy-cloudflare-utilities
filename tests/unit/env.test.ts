import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import type { LoadRepoRootEnvOptions } from '../../src/env.ts';
import { loadRepoRootEnv, resolveCloudflareZoneId, resolveAppHostname } from '../../src/env.ts';

const tempDirs: Array<string> = [];

type TargetEnvMap = NonNullable<LoadRepoRootEnvOptions['processEnv']>;

/**
 * Creates a mutable environment map for isolated `loadRepoRootEnv` assertions.
 */
function createTargetEnv(initial: TargetEnvMap = {}): TargetEnvMap {
  return { ...initial };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('loadRepoRootEnv', () => {
  it('walks upward to pnpm-workspace.yaml and loads .env without overwriting existing variables', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-env-'));
    tempDirs.push(rootDir);
    const nestedDir = path.join(rootDir, 'applications', 'demo-app', 'infra');
    await mkdir(nestedDir, { recursive: true });
    await writeFile(path.join(rootDir, 'pnpm-workspace.yaml'), 'packages:\n  - applications/*\n', 'utf8');
    await writeFile(path.join(rootDir, '.env'), 'CLOUDFLARE_DOMAIN="example.com"\nEXISTING_KEY="from-file"\n', 'utf8');

    const targetEnv = createTargetEnv({ EXISTING_KEY: 'from-process' });
    const result = loadRepoRootEnv(nestedDir, { processEnv: targetEnv });

    expect(result).toEqual({
      envPath: path.join(rootDir, '.env'),
      loaded: true
    });
    expect(targetEnv.CLOUDFLARE_DOMAIN).toBe('example.com');
    expect(targetEnv.EXISTING_KEY).toBe('from-process');
  });

  it('overwrites existing keys only when override is true', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-env-'));
    tempDirs.push(rootDir);
    await writeFile(path.join(rootDir, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8');
    await writeFile(path.join(rootDir, '.env'), 'EXISTING_KEY="from-file"\n', 'utf8');

    const targetEnv = createTargetEnv({ EXISTING_KEY: 'from-process' });
    const result = loadRepoRootEnv(rootDir, { processEnv: targetEnv, override: true });

    expect(result.loaded).toBe(true);
    expect(targetEnv.EXISTING_KEY).toBe('from-file');
  });

  it('returns loaded: false quietly when repo root exists without a .env file', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-env-'));
    tempDirs.push(rootDir);
    const nestedDir = path.join(rootDir, 'applications', 'demo-app');
    await mkdir(nestedDir, { recursive: true });
    await writeFile(path.join(rootDir, '.git'), 'gitdir: /tmp/fake\n', 'utf8');

    const targetEnv = createTargetEnv();
    const result = loadRepoRootEnv(nestedDir, { processEnv: targetEnv });

    expect(result).toEqual({
      envPath: path.join(rootDir, '.env'),
      loaded: false
    });
    expect(targetEnv).toEqual({});
  });

  it('falls back to nearest ancestor containing .env when no workspace or git marker exists', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-env-'));
    tempDirs.push(rootDir);
    const nestedDir = path.join(rootDir, 'nested', 'dir');
    await mkdir(nestedDir, { recursive: true });
    await writeFile(path.join(rootDir, '.env'), 'FALLBACK_KEY="loaded"\n', 'utf8');

    const targetEnv = createTargetEnv();
    const result = loadRepoRootEnv(nestedDir, { processEnv: targetEnv });

    expect(result).toEqual({
      envPath: path.join(rootDir, '.env'),
      loaded: true
    });
    expect(targetEnv.FALLBACK_KEY).toBe('loaded');
  });
});

describe('resolveAppHostname', () => {
  it('builds a normalized lowercase <workerName>.<CLOUDFLARE_DOMAIN> hostname', () => {
    expect(resolveAppHostname('todo-app', { CLOUDFLARE_DOMAIN: '  Example.COM ' })).toBe('todo-app.example.com');
    expect(resolveAppHostname('  My-Worker ', { CLOUDFLARE_DOMAIN: 'sub.example.io' })).toBe(
      'my-worker.sub.example.io'
    );
  });

  it.each([
    ['missing CLOUDFLARE_DOMAIN', {}],
    ['blank CLOUDFLARE_DOMAIN', { CLOUDFLARE_DOMAIN: '   ' }],
    ['placeholder CLOUDFLARE_DOMAIN', { CLOUDFLARE_DOMAIN: '<your-domain>' }],
    ['URL in CLOUDFLARE_DOMAIN', { CLOUDFLARE_DOMAIN: 'https://example.com' }],
    ['single label CLOUDFLARE_DOMAIN', { CLOUDFLARE_DOMAIN: 'localhost' }]
  ])('fails closed on %s', (_label, env) => {
    expect(() => resolveAppHostname('todo-app', env)).toThrow(/CLOUDFLARE_DOMAIN/);
  });

  it.each([
    ['empty workerName', ''],
    ['whitespace workerName', '   '],
    ['placeholder workerName', '<worker-name>'],
    ['invalid characters in workerName', 'bad_worker!'],
    ['leading hyphen in workerName', '-bad-worker']
  ])('fails closed on %s', (_label, workerName) => {
    expect(() => resolveAppHostname(workerName, { CLOUDFLARE_DOMAIN: 'example.com' })).toThrow(/worker name/i);
  });
});

describe('resolveCloudflareZoneId', () => {
  it('normalizes a valid 32-hex CLOUDFLARE_ZONE_ID to lowercase', () => {
    expect(resolveCloudflareZoneId({ CLOUDFLARE_ZONE_ID: '  0123456789ABCDEF0123456789abcdef  ' })).toBe(
      '0123456789abcdef0123456789abcdef'
    );
  });

  it.each([
    ['missing CLOUDFLARE_ZONE_ID', {}],
    ['blank CLOUDFLARE_ZONE_ID', { CLOUDFLARE_ZONE_ID: '   ' }],
    ['placeholder CLOUDFLARE_ZONE_ID', { CLOUDFLARE_ZONE_ID: '<zone-id>' }],
    ['too short CLOUDFLARE_ZONE_ID', { CLOUDFLARE_ZONE_ID: '0123456789abcdef' }],
    ['non-hex CLOUDFLARE_ZONE_ID', { CLOUDFLARE_ZONE_ID: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' }]
  ])('fails closed on %s', (_label, env) => {
    expect(() => resolveCloudflareZoneId(env)).toThrow(/CLOUDFLARE_ZONE_ID/);
  });
});
