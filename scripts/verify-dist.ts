import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { z } from 'zod';

/**
 * Options for verifying committed `dist/` build artifacts.
 */
export interface VerifyDistOptions {
  /**
   * Repository root directory to check. Defaults to `process.cwd()`.
   */
  readonly cwd?: string;

  /**
   * Build command runner. Defaults to running `pnpm run build` in `cwd`.
   */
  readonly runBuild?: (cwd: string) => void;
}

/**
 * Result returned when `dist/` matches the clean build and declared exports.
 */
export interface VerifyDistResult {
  /**
   * Sorted list of normalized export file paths verified under `dist/`.
   */
  readonly checkedExports: ReadonlyArray<string>;
}

const packageExportsSchema = z.object({
  exports: z.unknown()
});

/**
 * Recursively collects normalized relative file paths from a `package.json` `exports` map.
 */
export function collectDeclaredDistExports(exportsField: unknown): Array<string> {
  const targets = new Set<string>();

  const visit = (node: unknown): void => {
    if (typeof node === 'string') {
      const normalized = node.replace(/^\.\//, '');
      if (normalized.startsWith('dist/')) {
        targets.add(normalized);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const value of Object.values(node)) {
        visit(value);
      }
    }
  };

  visit(exportsField);
  return [...targets].sort();
}

/**
 * Runs `git status` scoped to `dist` and returns non-empty porcelain status lines.
 */
function readDistGitStatus(cwd: string): Array<string> {
  const output = execFileSync(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching', '--', 'dist'],
    { cwd, encoding: 'utf8' }
  );

  return output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

/**
 * Returns the set of Git-tracked file paths under `dist/`.
 */
function readTrackedDistFiles(cwd: string): Set<string> {
  const output = execFileSync('git', ['ls-files', '--', 'dist'], { cwd, encoding: 'utf8' });
  return new Set(
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  );
}

/**
 * Default build runner that executes `pnpm run build` in the target directory.
 */
function runDefaultBuild(cwd: string): void {
  execFileSync('pnpm', ['run', 'build'], { cwd, stdio: 'inherit' });
}

/**
 * Verifies that committed `dist/` artifacts are clean, complete, and match a fresh build.
 *
 * Fails when:
 * - Unexpected untracked or ignored files exist in `dist/` before or after rebuilding.
 * - Any tracked file in `dist/` is stale, missing, or unexpected after rebuilding from a clean `dist/`.
 * - Any `dist/` target declared in `package.json` `exports` is missing on disk or untracked in Git.
 */
export function verifyDist(options: VerifyDistOptions = {}): VerifyDistResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const runBuild = options.runBuild ?? runDefaultBuild;

  const preBuildUntracked = readDistGitStatus(cwd).filter((line) => line.startsWith('?? ') || line.startsWith('!! '));
  if (preBuildUntracked.length > 0) {
    throw new Error(`Unexpected untracked or ignored files in dist/ before build:\n${preBuildUntracked.join('\n')}`);
  }

  rmSync(path.join(cwd, 'dist'), { recursive: true, force: true });
  runBuild(cwd);

  const postBuildStatus = readDistGitStatus(cwd);
  if (postBuildStatus.length > 0) {
    throw new Error(
      `Committed dist/ files do not match a fresh build (stale, missing, or unexpected files):\n${postBuildStatus.join('\n')}\nRun "pnpm run build" and commit the regenerated dist/ files.`
    );
  }

  const packageJson = packageExportsSchema.parse(JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')));
  const declaredExports = collectDeclaredDistExports(packageJson.exports);
  if (declaredExports.length === 0) {
    throw new Error('package.json does not declare any dist/ targets in "exports".');
  }

  const trackedDistFiles = readTrackedDistFiles(cwd);
  const missingExports = declaredExports.filter(
    (relativePath) => !existsSync(path.join(cwd, relativePath)) || !trackedDistFiles.has(relativePath)
  );
  if (missingExports.length > 0) {
    throw new Error(`Missing or untracked declared dist/ export files:\n${missingExports.join('\n')}`);
  }

  return { checkedExports: declaredExports };
}

const isDirectExecution = process.argv[1] !== undefined && path.resolve(process.argv[1]) === import.meta.filename;

if (isDirectExecution) {
  const result = verifyDist();
  process.stdout.write(`Verified committed dist/ artifacts (${result.checkedExports.join(', ')}).\n`);
}
