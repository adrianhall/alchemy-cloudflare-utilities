import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  assertPackedFiles,
  collectExpectedPackageFiles,
  resolveInstalledVersions
} from '../../scripts/verify-package.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const tempDirs: Array<string> = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('collectExpectedPackageFiles', () => {
  it('collects both entry points, declarations, and skill references from the repository', () => {
    const expected = collectExpectedPackageFiles(REPO_ROOT);

    expect(expected).toEqual(
      expect.arrayContaining([
        'LICENSE.md',
        'README.md',
        'dist/access.d.ts',
        'dist/access.js',
        'dist/index.d.ts',
        'dist/index.js',
        'package.json',
        'skills/alchemy-cloudflare-utilities/SKILL.md',
        'skills/alchemy-cloudflare-utilities/reference/config-and-outputs.md',
        'skills/alchemy-cloudflare-utilities/reference/resources.md'
      ])
    );
  });

  it('throws when a required skill reference guide is missing from the skill directory', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-pack-collect-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, 'skills', 'demo'), { recursive: true });
    await writeFile(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# Skill\n', 'utf8');
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        exports: {
          '.': { types: './dist/index.d.ts', default: './dist/index.js' },
          './access': { types: './dist/access.d.ts', default: './dist/access.js' }
        },
        skills: ['./skills/demo']
      }),
      'utf8'
    );

    expect(() => collectExpectedPackageFiles(dir)).toThrow(/reference/i);
  });

  it('throws when package.json is missing the ./access subpath export', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-pack-exports-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, 'skills', 'demo', 'reference'), { recursive: true });
    await writeFile(path.join(dir, 'skills', 'demo', 'SKILL.md'), '# Skill\n', 'utf8');
    await writeFile(path.join(dir, 'skills', 'demo', 'reference', 'guide.md'), '# Guide\n', 'utf8');
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        exports: {
          '.': { types: './dist/index.d.ts', default: './dist/index.js' }
        },
        skills: ['./skills/demo']
      }),
      'utf8'
    );

    expect(() => collectExpectedPackageFiles(dir)).toThrow(/\.\/access/);
  });
});

describe('assertPackedFiles', () => {
  const validFiles = [
    'LICENSE.md',
    'README.md',
    'dist/access.d.ts',
    'dist/access.js',
    'dist/index.d.ts',
    'dist/index.js',
    'package.json',
    'skills/alchemy-cloudflare-utilities/SKILL.md',
    'skills/alchemy-cloudflare-utilities/reference/config-and-outputs.md',
    'skills/alchemy-cloudflare-utilities/reference/resources.md'
  ];

  it('passes when all expected files are present and no disallowed files leaked', () => {
    expect(() => assertPackedFiles(validFiles, validFiles)).not.toThrow();
  });

  it('fails when a declaration file is missing from the packed tarball', () => {
    const withoutAccessDts = validFiles.filter((file) => file !== 'dist/access.d.ts');
    expect(() => assertPackedFiles(withoutAccessDts, validFiles)).toThrow(/dist\/access\.d\.ts/);
  });

  it('fails when a skill reference file is missing from the packed tarball', () => {
    const withoutReference = validFiles.filter(
      (file) => file !== 'skills/alchemy-cloudflare-utilities/reference/resources.md'
    );
    expect(() => assertPackedFiles(withoutReference, validFiles)).toThrow(/reference\/resources\.md/);
  });

  it('fails when source, test, secret, or state files leak into the tarball', () => {
    expect(() => assertPackedFiles([...validFiles, 'src/index.ts'], validFiles)).toThrow(/src\/index\.ts/);
    expect(() => assertPackedFiles([...validFiles, '.env'], validFiles)).toThrow(/\.env/);
    expect(() => assertPackedFiles([...validFiles, '.alchemy/state/demo/prod.json'], validFiles)).toThrow(
      /\.alchemy\/state\/demo\/prod\.json/
    );
  });
});

describe('resolveInstalledVersions', () => {
  it('resolves exact versions from installed node_modules packages', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-pack-peers-'));
    tempDirs.push(dir);
    await mkdir(path.join(dir, 'node_modules', '@scope', 'pkg'), { recursive: true });
    await mkdir(path.join(dir, 'node_modules', 'zod'), { recursive: true });
    await writeFile(
      path.join(dir, 'node_modules', '@scope', 'pkg', 'package.json'),
      JSON.stringify({ name: '@scope/pkg', version: '2.0.0-beta.85' }),
      'utf8'
    );
    await writeFile(
      path.join(dir, 'node_modules', 'zod', 'package.json'),
      JSON.stringify({ name: 'zod', version: '4.6.7' }),
      'utf8'
    );

    expect(resolveInstalledVersions(dir, ['@scope/pkg', 'zod'])).toEqual({
      '@scope/pkg': '2.0.0-beta.85',
      zod: '4.6.7'
    });
  });

  it('throws when a required peer package is not installed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-pack-missing-peer-'));
    tempDirs.push(dir);

    expect(() => resolveInstalledVersions(dir, ['missing-pkg'])).toThrow(/missing-pkg/);
  });
});
