import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { z } from 'zod';
import { createStackOutputsReader } from '../../src/stack-outputs.ts';

const tempDirs: Array<string> = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sampleSchema = z.strictObject({
  databaseId: z.uuid(),
  hostname: z.string().min(1)
});

describe('createStackOutputsReader', () => {
  it('resolves .alchemy/state/<stackName>/<stage>/__stack_output__.json and validates persisted outputs', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-outputs-'));
    tempDirs.push(appDir);

    const outputDir = path.join(appDir, '.alchemy', 'state', 'my-demo', 'prod');
    await mkdir(outputDir, { recursive: true });
    const payload = {
      databaseId: '22222222-2222-4222-8222-222222222222',
      hostname: 'my-demo.example.com'
    };
    await writeFile(path.join(outputDir, '__stack_output__.json'), JSON.stringify(payload), 'utf8');

    const readOutputs = createStackOutputsReader({
      appDir,
      stackName: 'my-demo',
      schema: sampleSchema
    });

    expect(readOutputs({ required: true })).toEqual(payload);
  });

  it('supports custom stages and explicit filePath overrides', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-outputs-'));
    tempDirs.push(appDir);

    const stagingDir = path.join(appDir, '.alchemy', 'state', 'my-demo', 'staging');
    await mkdir(stagingDir, { recursive: true });
    const stagingPayload = {
      databaseId: '33333333-3333-4333-8333-333333333333',
      hostname: 'staging.example.com'
    };
    await writeFile(path.join(stagingDir, '__stack_output__.json'), JSON.stringify(stagingPayload), 'utf8');

    const overridePath = path.join(appDir, 'override.json');
    const overridePayload = {
      databaseId: '44444444-4444-4444-8444-444444444444',
      hostname: 'override.example.com'
    };
    await writeFile(overridePath, JSON.stringify(overridePayload), 'utf8');

    const readOutputs = createStackOutputsReader({
      appDir,
      stackName: 'my-demo',
      stage: 'staging',
      schema: sampleSchema
    });

    expect(readOutputs()).toEqual(stagingPayload);
    expect(readOutputs({ filePath: overridePath })).toEqual(overridePayload);
  });

  it('returns undefined on ENOENT when required is false and throws an actionable error when required is true', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-outputs-'));
    tempDirs.push(appDir);

    const readOutputsWithPkg = createStackOutputsReader({
      appDir,
      stackName: 'todo-app',
      stage: 'prod',
      schema: sampleSchema,
      packageName: '@example/todo-app'
    });

    expect(readOutputsWithPkg()).toBeUndefined();
    expect(readOutputsWithPkg({ required: false })).toBeUndefined();
    expect(() => readOutputsWithPkg({ required: true })).toThrow(/pnpm --filter @example\/todo-app run deploy:infra/);

    const readOutputsWithoutPkg = createStackOutputsReader({
      appDir,
      stackName: 'todo-app',
      schema: sampleSchema
    });

    expect(() => readOutputsWithoutPkg({ required: true })).toThrow(/deploy:infra/);
  });

  it('throws descriptive errors for invalid JSON and Zod schema violations', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-outputs-'));
    tempDirs.push(appDir);

    const badJsonPath = path.join(appDir, 'bad.json');
    await writeFile(badJsonPath, '{not-json', 'utf8');

    const invalidSchemaPath = path.join(appDir, 'invalid.json');
    await writeFile(invalidSchemaPath, JSON.stringify({ databaseId: 'not-a-uuid', hostname: '' }), 'utf8');

    const readOutputs = createStackOutputsReader({
      appDir,
      stackName: 'my-demo',
      schema: sampleSchema
    });

    expect(() => readOutputs({ filePath: badJsonPath })).toThrow(/Invalid JSON in Alchemy stack outputs/);
    expect(() => readOutputs({ filePath: invalidSchemaPath })).toThrow(/Invalid Alchemy stack outputs.*databaseId/);
  });

  it('rethrows non-ENOENT filesystem errors', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-outputs-'));
    tempDirs.push(appDir);

    const readOutputs = createStackOutputsReader({
      appDir,
      stackName: 'my-demo',
      schema: sampleSchema
    });

    // Reading a directory instead of a file produces EISDIR, not ENOENT.
    expect(() => readOutputs({ filePath: appDir, required: false })).toThrow();
  });
});
