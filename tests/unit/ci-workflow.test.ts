import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { z } from 'zod';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

const packageJsonSchema = z.object({
  packageManager: z.string().min(1),
  scripts: z.record(z.string(), z.string())
});

/**
 * Extracts top-level job IDs and their raw YAML blocks from a GitHub Actions workflow file.
 */
function extractJobs(workflowYaml: string): Map<string, string> {
  const jobsSectionMatch = /^jobs:\r?\n([\s\S]*)$/m.exec(workflowYaml);
  if (!jobsSectionMatch?.[1]) {
    throw new Error('Workflow is missing a top-level "jobs:" section.');
  }

  const jobs = new Map<string, string>();
  const lines = jobsSectionMatch[1].split(/\r?\n/);
  let currentJob: string | null = null;
  let buffer: Array<string> = [];

  for (const line of lines) {
    const jobMatch = /^ {2}([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (jobMatch?.[1]) {
      if (currentJob !== null) {
        jobs.set(currentJob, buffer.join('\n'));
      }
      currentJob = jobMatch[1];
      buffer = [];
      continue;
    }

    if (currentJob !== null) {
      buffer.push(line);
    }
  }

  if (currentJob !== null) {
    jobs.set(currentJob, buffer.join('\n'));
  }

  return jobs;
}

/**
 * Extracts the multiline `run: |` shell script from a job YAML block.
 */
function extractRunBlock(jobYaml: string): string {
  const match = /run:\s*\|\r?\n([\s\S]*?)(?:\r?\n\s{6}- |\s*$)/.exec(jobYaml);
  if (!match?.[1]) {
    throw new Error('Could not extract multiline "run: |" block from job YAML.');
  }

  const lines = match[1].split(/\r?\n/).filter((line) => line.trim().length > 0);
  const indent = Math.min(...lines.map((line) => /^ */.exec(line)?.[0].length ?? 0));
  return lines.map((line) => line.slice(indent)).join('\n');
}

describe('GitHub Actions CI workflow', () => {
  it('triggers on push and pull_request targeting main without path filters or write permissions', () => {
    const workflow = readFileSync(CI_WORKFLOW_PATH, 'utf8');

    expect(workflow).toMatch(/^on:\s*\n\s+push:\s*\n\s+branches:\s*\[main\]/m);
    expect(workflow).toMatch(/pull_request:\s*\n\s+branches:\s*\[main\]/m);
    expect(workflow).not.toMatch(/^\s+paths(-ignore)?:/m);
    expect(workflow).toMatch(/^permissions:\s*\n\s+contents:\s*read\s*$/m);
    expect(workflow).not.toMatch(/:\s*write\b/);
    expect(workflow).not.toMatch(/CLOUDFLARE_/);
    expect(workflow).not.toMatch(/secrets\./);
  });

  it('uses .nvmrc, pinned pnpm, frozen install, and runs check, test, dist, and package jobs', () => {
    const workflow = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const packageJson = packageJsonSchema.parse(JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')));
    const jobs = extractJobs(workflow);

    expect(packageJson.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    expect(packageJson.scripts['verify:dist']).toBe('node scripts/verify-dist.ts');
    expect(packageJson.scripts['verify:package']).toBe('node scripts/verify-package.ts');

    for (const [jobName, expectedCommand] of [
      ['check', 'pnpm run check'],
      ['test', 'pnpm run test'],
      ['build', 'pnpm run verify:dist'],
      ['package', 'pnpm run verify:package']
    ] as const) {
      const jobYaml = jobs.get(jobName);
      expect(jobYaml, `missing job "${jobName}"`).toBeDefined();
      expect(jobYaml).toContain('uses: actions/checkout@v7');
      expect(jobYaml).toContain('uses: pnpm/action-setup@v6');
      expect(jobYaml).toContain('uses: actions/setup-node@v7');
      expect(jobYaml).toContain('node-version-file: .nvmrc');
      expect(jobYaml).toContain('cache: pnpm');
      expect(jobYaml).toContain('run: pnpm install --frozen-lockfile');
      expect(jobYaml).toContain(`run: ${expectedCommand}`);
    }
  });

  it('defines an always-reported ci-pass gate that fails on failure, skipped, or cancelled mandatory jobs', () => {
    const workflow = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const jobs = extractJobs(workflow);
    const mandatoryJobs = [...jobs.keys()].filter((name) => name !== 'ci-pass');
    const ciPassYaml = jobs.get('ci-pass');

    expect(mandatoryJobs).toEqual(['check', 'test', 'build', 'package']);
    expect(ciPassYaml).toBeDefined();
    expect(ciPassYaml).toContain('if: always()');
    expect(ciPassYaml).toContain(`needs: [${mandatoryJobs.join(', ')}]`);

    const gateScript = extractRunBlock(ciPassYaml ?? '');
    const allSuccess = spawnSync('bash', ['-euo', 'pipefail', '-c', gateScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CHECK_RESULT: 'success',
        TEST_RESULT: 'success',
        BUILD_RESULT: 'success',
        PACKAGE_RESULT: 'success'
      }
    });
    expect(allSuccess.status).toBe(0);

    for (const failingState of ['failure', 'skipped', 'cancelled'] as const) {
      for (const failedVar of ['CHECK_RESULT', 'TEST_RESULT', 'BUILD_RESULT', 'PACKAGE_RESULT'] as const) {
        const result = spawnSync('bash', ['-euo', 'pipefail', '-c', gateScript], {
          encoding: 'utf8',
          env: {
            ...process.env,
            CHECK_RESULT: 'success',
            TEST_RESULT: 'success',
            BUILD_RESULT: 'success',
            PACKAGE_RESULT: 'success',
            [failedVar]: failingState
          }
        });
        expect(result.status, `expected ci-pass to fail when ${failedVar}=${failingState}`).not.toBe(0);
      }
    }
  });

  it('documents the exact ci-pass required check for branch protection in README.md', () => {
    const readme = readFileSync(README_PATH, 'utf8');
    expect(readme).toContain('`ci-pass`');
    expect(readme).toMatch(/branch protection|ruleset/i);
  });
});
