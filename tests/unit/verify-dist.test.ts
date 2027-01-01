import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { verifyDist } from '../../scripts/verify-dist.ts';

const tempDirs: Array<string> = [];

const SAMPLE_EXPORTS = {
  '.': {
    types: './dist/index.d.ts',
    default: './dist/index.js'
  },
  './access': {
    types: './dist/access.d.ts',
    default: './dist/access.js'
  }
};

const EXPECTED_DIST_FILES = {
  'dist/index.js': 'export const value = 1;\n',
  'dist/index.d.ts': 'export declare const value: number;\n',
  'dist/access.js': 'export const access = true;\n',
  'dist/access.d.ts': 'export declare const access: boolean;\n'
} as const satisfies Record<string, string>;

/**
 * Runs a git command inside a temporary test repository.
 */
function git(cwd: string, args: ReadonlyArray<string>): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  });
}

/**
 * Writes a set of relative files inside a directory, creating parent directories as needed.
 */
async function writeFiles(rootDir: string, files: Record<string, string>): Promise<void> {
  await Promise.all(
    Object.entries(files).map(async ([relativePath, content]) => {
      const targetPath = path.join(rootDir, relativePath);
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, content, 'utf8');
    })
  );
}

/**
 * Creates a clean initialized Git repository with committed package metadata and dist artifacts.
 */
async function createSyntheticRepo(distFiles: Record<string, string> = EXPECTED_DIST_FILES): Promise<string> {
  const repoDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-verify-dist-'));
  tempDirs.push(repoDir);

  await writeFiles(repoDir, {
    '.gitignore': 'node_modules/\n*.tgz\n!dist/\n!dist/**\n',
    'package.json': `${JSON.stringify({ name: '@example/pkg', exports: SAMPLE_EXPORTS }, null, 2)}\n`,
    ...distFiles
  });

  git(repoDir, ['init', '--initial-branch=main']);
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);

  return repoDir;
}

/**
 * Returns a deterministic synthetic build callback that writes the provided files into `dist/`.
 */
function createSyntheticBuild(files: Record<string, string> = EXPECTED_DIST_FILES): (cwd: string) => void {
  return (cwd: string) => {
    for (const [relativePath, content] of Object.entries(files)) {
      const targetPath = path.join(cwd, relativePath);
      mkdirSync(path.dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content, 'utf8');
    }
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('verifyDist', () => {
  it('passes when committed dist files exactly match the fresh build and declared exports', async () => {
    const repoDir = await createSyntheticRepo();

    const result = verifyDist({
      cwd: repoDir,
      runBuild: createSyntheticBuild()
    });

    expect(result.checkedExports).toEqual(['dist/access.d.ts', 'dist/access.js', 'dist/index.d.ts', 'dist/index.js']);
  });

  it('fails when a tracked dist file is stale after rebuilding', async () => {
    const repoDir = await createSyntheticRepo();

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild({
          ...EXPECTED_DIST_FILES,
          'dist/index.js': 'export const value = 2;\n'
        })
      })
    ).toThrow(/dist\/index\.js/);
  });

  it('fails when a required dist file was omitted from git and recreated by build', async () => {
    const { 'dist/access.d.ts': _omitted, ...committedDist } = EXPECTED_DIST_FILES;
    const repoDir = await createSyntheticRepo(committedDist);

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild()
      })
    ).toThrow(/dist\/access\.d\.ts/);
  });

  it('fails when an unexpected tracked file exists in dist', async () => {
    const repoDir = await createSyntheticRepo({
      ...EXPECTED_DIST_FILES,
      'dist/stale-legacy.js': 'export const old = true;\n'
    });

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild()
      })
    ).toThrow(/dist\/stale-legacy\.js/);
  });

  it('fails when an unexpected untracked file exists in dist before build', async () => {
    const repoDir = await createSyntheticRepo();
    await writeFile(path.join(repoDir, 'dist', 'stray.js'), 'export const stray = true;\n', 'utf8');

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild()
      })
    ).toThrow(/dist\/stray\.js/);
  });

  it('fails when an unexpected untracked file is emitted by build', async () => {
    const repoDir = await createSyntheticRepo();

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild({
          ...EXPECTED_DIST_FILES,
          'dist/index.js.map': '{}\n'
        })
      })
    ).toThrow(/dist\/index\.js\.map/);
  });

  it('fails when a declared package export target is missing after build', async () => {
    const { 'dist/access.d.ts': _omitted, ...partialDist } = EXPECTED_DIST_FILES;
    const repoDir = await createSyntheticRepo(partialDist);

    expect(() =>
      verifyDist({
        cwd: repoDir,
        runBuild: createSyntheticBuild(partialDist)
      })
    ).toThrow(/dist\/access\.d\.ts/);
  });
});
