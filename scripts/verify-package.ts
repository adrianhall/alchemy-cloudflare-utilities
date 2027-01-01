import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { z } from 'zod';

/**
 * Options for packing and smoke-testing the repository package.
 */
export interface VerifyPackageOptions {
  /**
   * Repository root directory to pack and verify. Defaults to `process.cwd()`.
   */
  readonly cwd?: string;
}

/**
 * Summary returned after validating the packed tarball and clean consumer smoke tests.
 */
export interface VerifyPackageResult {
  /**
   * Sorted list of file paths found inside the packed tarball.
   */
  readonly packedFiles: ReadonlyArray<string>;
}

/**
 * Map of installed dependency names to their resolved exact versions.
 */
export type InstalledPackageVersions = Readonly<Record<string, string>>;

const exportTargetSchema = z.object({
  types: z.string().min(1).optional(),
  default: z.string().min(1).optional()
});

const packageManifestSchema = z.object({
  name: z.string().min(1).optional(),
  exports: z.record(z.string(), exportTargetSchema).optional(),
  peerDependencies: z.record(z.string(), z.string().min(1)).optional(),
  skills: z.array(z.string().min(1)).optional()
});

const installedVersionSchema = z.object({
  version: z.string().min(1)
});

const pnpmPackResultSchema = z.object({
  filename: z.string().min(1)
});

const DISALLOWED_PACK_PREFIXES = [
  'src/',
  'tests/',
  'scripts/',
  '.github/',
  '.opencode/',
  '.alchemy/',
  '.cloudflare/',
  '.wrangler/',
  'coverage/',
  '.env'
] as const;

/**
 * Normalizes a POSIX-style relative path without any leading `./`.
 */
function normalizeRelativePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

/**
 * Recursively collects all file paths under `dirPath` relative to `baseDir`.
 */
function walkRelativeFiles(baseDir: string, dirPath: string): Array<string> {
  const entries = readdirSync(dirPath, { withFileTypes: true });
  const files: Array<string> = [];

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkRelativeFiles(baseDir, fullPath));
    } else if (entry.isFile()) {
      files.push(normalizeRelativePath(path.relative(baseDir, fullPath)));
    }
  }

  return files;
}

/**
 * Builds the sorted list of files that `pnpm pack` must include for this package.
 */
export function collectExpectedPackageFiles(repoDir: string): Array<string> {
  const manifest = packageManifestSchema.parse(JSON.parse(readFileSync(path.join(repoDir, 'package.json'), 'utf8')));
  const exportsMap = manifest.exports ?? {};
  const requiredSubpaths = ['.', './access'] as const;
  const expected = new Set<string>(['package.json', 'README.md', 'LICENSE.md']);

  for (const subpath of requiredSubpaths) {
    const entry = exportsMap[subpath];
    if (!entry?.default || !entry?.types) {
      throw new Error(`package.json "exports" must declare both "default" and "types" for "${subpath}".`);
    }
    expected.add(normalizeRelativePath(entry.default));
    expected.add(normalizeRelativePath(entry.types));
  }

  const skillDirs = manifest.skills ?? [];
  if (skillDirs.length === 0) {
    throw new Error('package.json must declare at least one directory in "skills".');
  }

  for (const skillDir of skillDirs) {
    const normalizedSkillDir = normalizeRelativePath(skillDir);
    const fullSkillDir = path.join(repoDir, normalizedSkillDir);
    if (!existsSync(fullSkillDir)) {
      throw new Error(`Declared skill directory does not exist: ${normalizedSkillDir}`);
    }

    const skillFiles = walkRelativeFiles(repoDir, fullSkillDir);
    const hasSkillDoc = skillFiles.some((file) => file === `${normalizedSkillDir}/SKILL.md`);
    const hasReferenceDoc = skillFiles.some(
      (file) => file.startsWith(`${normalizedSkillDir}/reference/`) && file.endsWith('.md')
    );

    if (!hasSkillDoc) {
      throw new Error(`Skill directory "${normalizedSkillDir}" is missing SKILL.md.`);
    }
    if (!hasReferenceDoc) {
      throw new Error(`Skill directory "${normalizedSkillDir}" is missing reference/*.md guides.`);
    }

    for (const file of skillFiles) {
      expected.add(file);
    }
  }

  return [...expected].sort();
}

/**
 * Validates that a packed tarball includes every required file and leaks no disallowed paths.
 */
export function assertPackedFiles(actualFiles: ReadonlyArray<string>, expectedFiles: ReadonlyArray<string>): void {
  const normalizedActual = actualFiles.map(normalizeRelativePath);
  const actualSet = new Set(normalizedActual);

  const missing = expectedFiles.filter((file) => !actualSet.has(normalizeRelativePath(file)));
  if (missing.length > 0) {
    throw new Error(`Packed tarball is missing required files:\n${missing.join('\n')}`);
  }

  const disallowed = normalizedActual.filter((file) =>
    DISALLOWED_PACK_PREFIXES.some((prefix) => file === prefix || file.startsWith(prefix))
  );
  if (disallowed.length > 0) {
    throw new Error(`Packed tarball contains disallowed files:\n${disallowed.join('\n')}`);
  }
}

/**
 * Resolves exact installed versions for a list of packages from `<repoDir>/node_modules`.
 */
export function resolveInstalledVersions(
  repoDir: string,
  packageNames: ReadonlyArray<string>
): InstalledPackageVersions {
  const entries: Array<readonly [string, string]> = [];

  for (const packageName of packageNames) {
    const manifestPath = path.join(repoDir, 'node_modules', ...packageName.split('/'), 'package.json');
    if (!existsSync(manifestPath)) {
      throw new Error(`Required package "${packageName}" is not installed in ${path.join(repoDir, 'node_modules')}.`);
    }
    const manifest = installedVersionSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
    entries.push([packageName, manifest.version]);
  }

  return Object.fromEntries(entries);
}

/**
 * Returns a clean child-process environment stripped of parent pnpm/npm workspace variables.
 */
function createCleanConsumerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    if (key.startsWith('npm_') || key.startsWith('PNPM_SCRIPT_')) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

/**
 * Lists normalized relative file paths inside a `.tgz` tarball.
 */
function listTarballFiles(tarballPath: string): Array<string> {
  const output = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' });
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith('/'))
    .map((line) => normalizeRelativePath(line.replace(/^package\//, '')))
    .sort();
}

/**
 * Smoke-tests the zero-dependency `/access` subpath in a clean consumer with no peer packages installed.
 */
function runZeroDependencyAccessSmokeTest(
  consumerDir: string,
  packageName: string,
  tarballPath: string,
  env: NodeJS.ProcessEnv
): void {
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    path.join(consumerDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'consumer-access-smoke',
        private: true,
        type: 'module',
        dependencies: {
          [packageName]: `file:${tarballPath}`
        }
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  execFileSync('pnpm', ['install', '--ignore-scripts', '--offline'], {
    cwd: consumerDir,
    env,
    stdio: 'inherit'
  });

  writeFileSync(
    path.join(consumerDir, 'smoke.mjs'),
    [
      "import assert from 'node:assert/strict';",
      `import { AccessConfigError, isPlaceholder, parseEmailDomain, parseIdpList, resolvePrivateAccessConfig } from '${packageName}/access';`,
      '',
      "assert.equal(isPlaceholder('<domain>'), true);",
      "assert.deepEqual(parseEmailDomain('Example.COM'), { ok: true, domain: 'example.com' });",
      "assert.deepEqual(parseIdpList('idp-1, idp-2'), { ok: true, ids: ['idp-1', 'idp-2'] });",
      '',
      'const config = resolvePrivateAccessConfig({',
      "  CLOUDFLARE_IDP_LIST: 'idp-1',",
      "  CLOUDFLARE_IDP_DOMAIN: 'example.com'",
      '});',
      "assert.equal(config.mode, 'domain');",
      "assert.equal(config.domain, 'example.com');",
      'assert.equal(config.autoRedirectToIdentity, true);',
      '',
      'assert.throws(() => resolvePrivateAccessConfig({}), AccessConfigError);',
      ''
    ].join('\n'),
    'utf8'
  );

  execFileSync(process.execPath, ['smoke.mjs'], {
    cwd: consumerDir,
    env,
    stdio: 'inherit'
  });
}

/**
 * Smoke-tests both entry points, shipped declarations, and skill files from a clean consumer with peers installed
 * and install scripts disabled.
 */
function runFullPeerConsumerSmokeTest(
  consumerDir: string,
  packageName: string,
  tarballPath: string,
  peerVersions: InstalledPackageVersions,
  expectedSkillFiles: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv
): void {
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    path.join(consumerDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'consumer-full-smoke',
        private: true,
        type: 'module',
        devDependencies: {
          [packageName]: `file:${tarballPath}`,
          ...peerVersions
        }
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  execFileSync('pnpm', ['install', '--ignore-scripts', '--prefer-offline'], {
    cwd: consumerDir,
    env,
    stdio: 'inherit'
  });

  const installedPackageDir = path.join(consumerDir, 'node_modules', ...packageName.split('/'));
  for (const skillFile of expectedSkillFiles) {
    const installedSkillPath = path.join(installedPackageDir, skillFile);
    if (!existsSync(installedSkillPath)) {
      throw new Error(`Installed consumer package is missing skill file: ${skillFile}`);
    }
  }

  writeFileSync(
    path.join(consumerDir, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2024',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: ['node']
        },
        include: ['smoke.ts']
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  writeFileSync(
    path.join(consumerDir, 'smoke.ts'),
    [
      "import { z } from 'zod';",
      'import {',
      '  AccessConfigError,',
      '  BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS,',
      '  buildBootstrapWorkerScript,',
      '  buildCacheRuleExpression,',
      '  cloudflareProviders,',
      '  createStackOutputsReader,',
      '  DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX,',
      '  DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX,',
      '  DEFAULT_QUEUE_ID,',
      '  loadRepoRootEnv,',
      '  provisionBootstrapWorker,',
      '  provisionCacheRules,',
      '  provisionD1,',
      '  provisionPrivateAccess,',
      '  provisionPublicAccess,',
      '  provisionQueue,',
      '  resolveAppHostname,',
      '  resolveCloudflareZoneId,',
      '  resolvePrivateAccessConfig,',
      '  type PrivateAccessConfig,',
      '  type ProvisionCacheRulesResult,',
      '  type ProvisionQueueResult,',
      '  type ProvisionQueueWithDlqResult,',
      '  type ProvisionStandaloneQueueResult',
      `} from '${packageName}';`,
      `import { resolvePrivateAccessConfig as resolveAccessSubpath, type IdpListParseResult } from '${packageName}/access';`,
      '',
      'const accessConfig: PrivateAccessConfig = resolvePrivateAccessConfig({',
      "  CLOUDFLARE_IDP_LIST: 'idp-1',",
      "  CLOUDFLARE_IDP_DOMAIN: 'example.com'",
      '});',
      'const subpathConfig: PrivateAccessConfig = resolveAccessSubpath({',
      "  CLOUDFLARE_IDP_LIST: 'idp-1',",
      "  CLOUDFLARE_IDP_DOMAIN: 'example.com'",
      '});',
      "const hostname: string = resolveAppHostname('smoke-demo', { CLOUDFLARE_DOMAIN: 'example.com' });",
      "const zoneId: string = resolveCloudflareZoneId({ CLOUDFLARE_ZONE_ID: '0123456789abcdef0123456789abcdef' });",
      'const script: string = buildBootstrapWorkerScript({ hasQueueConsumers: true });',
      "const expr: string = buildCacheRuleExpression(hostname, ['/api', '/api/*']);",
      'const reader = createStackOutputsReader({',
      "  appDir: '.',",
      "  stackName: 'smoke-demo',",
      "  stage: 'prod',",
      '  schema: z.strictObject({ hostname: z.string().min(1) })',
      '});',
      '',
      'void [',
      '  AccessConfigError,',
      '  BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS,',
      '  DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX,',
      '  DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX,',
      '  DEFAULT_QUEUE_ID,',
      '  accessConfig,',
      '  subpathConfig,',
      '  hostname,',
      '  zoneId,',
      '  script,',
      '  expr,',
      '  reader,',
      '  cloudflareProviders,',
      '  loadRepoRootEnv,',
      '  provisionBootstrapWorker,',
      '  provisionCacheRules,',
      '  provisionD1,',
      '  provisionPrivateAccess,',
      '  provisionPublicAccess,',
      '  provisionQueue',
      '];',
      'export type SmokeCheckTypes = [',
      '  IdpListParseResult,',
      '  ProvisionCacheRulesResult,',
      '  ProvisionQueueResult,',
      '  ProvisionQueueWithDlqResult,',
      '  ProvisionStandaloneQueueResult',
      '];',
      ''
    ].join('\n'),
    'utf8'
  );

  execFileSync('pnpm', ['exec', 'tsc', '--noEmit'], {
    cwd: consumerDir,
    env,
    stdio: 'inherit'
  });

  writeFileSync(
    path.join(consumerDir, 'smoke.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { z } from 'zod';",
      'import {',
      '  AccessConfigError,',
      '  BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS,',
      '  buildBootstrapWorkerScript,',
      '  buildCacheRuleExpression,',
      '  cloudflareProviders,',
      '  createStackOutputsReader,',
      '  DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX,',
      '  DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX,',
      '  DEFAULT_QUEUE_ID,',
      '  loadRepoRootEnv,',
      '  provisionBootstrapWorker,',
      '  provisionCacheRules,',
      '  provisionD1,',
      '  provisionPrivateAccess,',
      '  provisionPublicAccess,',
      '  provisionQueue,',
      '  resolveAppHostname,',
      '  resolveCloudflareZoneId,',
      '  resolvePrivateAccessConfig',
      `} from '${packageName}';`,
      'import {',
      '  AccessConfigError as SubpathAccessConfigError,',
      '  resolvePrivateAccessConfig as resolveSubpathPrivateAccessConfig',
      `} from '${packageName}/access';`,
      '',
      "assert.equal(resolveAppHostname('smoke-demo', { CLOUDFLARE_DOMAIN: 'example.com' }), 'smoke-demo.example.com');",
      'assert.equal(',
      "  resolveCloudflareZoneId({ CLOUDFLARE_ZONE_ID: '0123456789ABCDEF0123456789abcdef' }),",
      "  '0123456789abcdef0123456789abcdef'",
      ');',
      'const accessConfig = resolvePrivateAccessConfig({',
      "  CLOUDFLARE_IDP_LIST: 'idp-1',",
      "  CLOUDFLARE_IDP_DOMAIN: 'example.com'",
      '});',
      'const subpathConfig = resolveSubpathPrivateAccessConfig({',
      "  CLOUDFLARE_IDP_LIST: 'idp-1',",
      "  CLOUDFLARE_IDP_DOMAIN: 'example.com'",
      '});',
      'assert.deepEqual(subpathConfig, accessConfig);',
      'assert.equal(AccessConfigError, SubpathAccessConfigError);',
      'assert.equal(BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS, 60);',
      String.raw`assert.match(buildBootstrapWorkerScript({ hasQueueConsumers: true }), /status:\s*503/);`,
      String.raw`assert.match(buildBootstrapWorkerScript({ hasQueueConsumers: true }), /batch\.retryAll\(\{\s*delaySeconds:\s*60\s*\}\)/);`,
      String.raw`assert.match(buildCacheRuleExpression('smoke-demo.example.com', ['/api']), /http\.host eq "smoke-demo\.example\.com"/);`,
      "assert.equal(typeof cloudflareProviders, 'function');",
      "assert.equal(typeof loadRepoRootEnv, 'function');",
      "assert.equal(typeof provisionBootstrapWorker, 'function');",
      "assert.equal(typeof provisionCacheRules, 'function');",
      "assert.equal(typeof provisionD1, 'function');",
      "assert.equal(typeof provisionPrivateAccess, 'function');",
      "assert.equal(typeof provisionPublicAccess, 'function');",
      "assert.equal(typeof provisionQueue, 'function');",
      "assert.equal(DEFAULT_QUEUE_ID, 'AppQueue');",
      "assert.equal(DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX, 'Dlq');",
      "assert.equal(DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX, '-dlq');",
      'const reader = createStackOutputsReader({',
      "  appDir: '.',",
      "  stackName: 'smoke-demo',",
      "  stage: 'prod',",
      '  schema: z.strictObject({ hostname: z.string().min(1) })',
      '});',
      "assert.equal(typeof reader, 'function');",
      ''
    ].join('\n'),
    'utf8'
  );

  execFileSync(process.execPath, ['smoke.mjs'], {
    cwd: consumerDir,
    env,
    stdio: 'inherit'
  });
}

/**
 * Packs the package with `pnpm pack`, verifies tarball contents, and runs clean consumer smoke tests
 * with install scripts disabled.
 */
export function verifyPackage(options: VerifyPackageOptions = {}): VerifyPackageResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const manifest = packageManifestSchema.parse(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')));
  const packageName = manifest.name;
  if (!packageName) {
    throw new Error('package.json is missing "name".');
  }

  const expectedFiles = collectExpectedPackageFiles(cwd);
  const expectedSkillFiles = expectedFiles.filter((file) => file.startsWith('skills/'));
  const peerNames = Object.keys(manifest.peerDependencies ?? {});
  const peerVersions = resolveInstalledVersions(cwd, [...peerNames, 'typescript', '@types/node']);

  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'alchemy-utils-package-verify-'));
  try {
    const packDir = path.join(tempRoot, 'pack');
    mkdirSync(packDir, { recursive: true });

    const packStdout = execFileSync('pnpm', ['pack', '--pack-destination', packDir, '--json'], {
      cwd,
      encoding: 'utf8'
    });
    const packResult = pnpmPackResultSchema.parse(JSON.parse(packStdout));
    if (!existsSync(packResult.filename)) {
      throw new Error('pnpm pack --json did not produce a valid tarball path.');
    }

    const packedFiles = listTarballFiles(packResult.filename);
    assertPackedFiles(packedFiles, expectedFiles);

    const consumerEnv = createCleanConsumerEnv();
    runZeroDependencyAccessSmokeTest(
      path.join(tempRoot, 'consumer-access'),
      packageName,
      packResult.filename,
      consumerEnv
    );
    runFullPeerConsumerSmokeTest(
      path.join(tempRoot, 'consumer-full'),
      packageName,
      packResult.filename,
      peerVersions,
      expectedSkillFiles,
      consumerEnv
    );

    return { packedFiles };
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isDirectExecution = process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename;

if (isDirectExecution) {
  const result = verifyPackage();
  process.stdout.write(`Verified pnpm pack (${result.packedFiles.length} files) and clean consumer smoke tests.\n`);
}
