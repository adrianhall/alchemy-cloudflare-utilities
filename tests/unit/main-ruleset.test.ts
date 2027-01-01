import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { z } from 'zod';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const RULESET_PATH = path.join(REPO_ROOT, '.github', 'rulesets', 'protect-main.json');
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
const README_PATH = path.join(REPO_ROOT, 'README.md');

const GITHUB_ACTIONS_INTEGRATION_ID = 15_368;

const deletionRuleSchema = z.strictObject({
  type: z.literal('deletion')
});

const nonFastForwardRuleSchema = z.strictObject({
  type: z.literal('non_fast_forward')
});

const pullRequestRuleSchema = z.strictObject({
  type: z.literal('pull_request'),
  parameters: z.strictObject({
    dismiss_stale_reviews_on_push: z.boolean(),
    require_code_owner_review: z.boolean(),
    require_last_push_approval: z.boolean(),
    required_approving_review_count: z.number().int().min(0),
    required_review_thread_resolution: z.boolean(),
    allowed_merge_methods: z.array(z.enum(['merge', 'squash', 'rebase'])).min(1)
  })
});

const requiredStatusChecksRuleSchema = z.strictObject({
  type: z.literal('required_status_checks'),
  parameters: z.strictObject({
    strict_required_status_checks_policy: z.boolean(),
    do_not_enforce_on_create: z.boolean(),
    required_status_checks: z
      .array(
        z.strictObject({
          context: z.string().min(1),
          integration_id: z.number().int().positive()
        })
      )
      .min(1)
  })
});

const rulesetSchema = z.strictObject({
  name: z.string().min(1),
  target: z.literal('branch'),
  enforcement: z.literal('active'),
  bypass_actors: z.array(z.unknown()),
  conditions: z.strictObject({
    ref_name: z.strictObject({
      include: z.array(z.string().min(1)).min(1),
      exclude: z.array(z.string())
    })
  }),
  rules: z.array(
    z.discriminatedUnion('type', [
      deletionRuleSchema,
      nonFastForwardRuleSchema,
      pullRequestRuleSchema,
      requiredStatusChecksRuleSchema
    ])
  )
});

describe('GitHub main branch protection ruleset', () => {
  it('defines an active ruleset protecting the default branch for a solo maintainer', () => {
    const ruleset = rulesetSchema.parse(JSON.parse(readFileSync(RULESET_PATH, 'utf8')));

    expect(ruleset.name).toBe('Protect main');
    expect(ruleset.target).toBe('branch');
    expect(ruleset.enforcement).toBe('active');
    expect(ruleset.bypass_actors).toEqual([]);
    expect(ruleset.conditions.ref_name.include).toEqual(['~DEFAULT_BRANCH']);
    expect(ruleset.conditions.ref_name.exclude).toEqual([]);

    const ruleTypes = ruleset.rules.map((rule) => rule.type);
    expect(ruleTypes).toContain('deletion');
    expect(ruleTypes).toContain('non_fast_forward');

    const pullRequestRule = ruleset.rules.find((rule) => rule.type === 'pull_request');
    expect(pullRequestRule).toBeDefined();
    if (pullRequestRule?.type === 'pull_request') {
      expect(pullRequestRule.parameters).toEqual({
        dismiss_stale_reviews_on_push: false,
        require_code_owner_review: false,
        require_last_push_approval: false,
        required_approving_review_count: 0,
        required_review_thread_resolution: false,
        allowed_merge_methods: ['merge', 'squash', 'rebase']
      });
    }

    const statusChecksRule = ruleset.rules.find((rule) => rule.type === 'required_status_checks');
    expect(statusChecksRule).toBeDefined();
    if (statusChecksRule?.type === 'required_status_checks') {
      expect(statusChecksRule.parameters.strict_required_status_checks_policy).toBe(true);
      expect(statusChecksRule.parameters.do_not_enforce_on_create).toBe(false);
      expect(statusChecksRule.parameters.required_status_checks).toEqual([
        {
          context: 'ci-pass',
          integration_id: GITHUB_ACTIONS_INTEGRATION_ID
        }
      ]);
    }
  });

  it('matches the stable ci-pass job name defined in the CI workflow', () => {
    const ruleset = rulesetSchema.parse(JSON.parse(readFileSync(RULESET_PATH, 'utf8')));
    const workflow = readFileSync(CI_WORKFLOW_PATH, 'utf8');
    const statusChecksRule = ruleset.rules.find((rule) => rule.type === 'required_status_checks');

    expect(statusChecksRule).toBeDefined();
    if (statusChecksRule?.type === 'required_status_checks') {
      for (const check of statusChecksRule.parameters.required_status_checks) {
        expect(workflow).toMatch(new RegExp(`^\\s+name:\\s*${check.context}\\s*$`, 'm'));
      }
    }
  });

  it('documents the active ruleset, merge policy, emergency bypass, and recovery procedure in README.md', () => {
    const readme = readFileSync(README_PATH, 'utf8');

    expect(readme).toContain('Protect main');
    expect(readme).toContain('.github/rulesets/protect-main.json');
    expect(readme).toContain('`ci-pass`');
    expect(readme).toContain('15368');
    expect(readme).toMatch(/current with `main`|up to date with `main`/i);
    expect(readme).toMatch(/solo maintainer/i);
    expect(readme).toMatch(/direct pushes.*force pushes.*deletion/i);
    expect(readme).toMatch(/emergency bypass/i);
    expect(readme).toMatch(/recovery procedure/i);
  });
});
