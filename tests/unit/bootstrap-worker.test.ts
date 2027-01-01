import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Stack } from 'alchemy';
import type { ResourceLike, StackSpec } from 'alchemy';
import { gen, map, provide, runPromise } from 'effect/Effect';
import type { Effect } from 'effect/Effect';
import { merge, succeed } from 'effect/Layer';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { AI, Providers, Queues, R2, Workflow } from '@alchemy.run/cloudflare';
import {
  BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS,
  buildBootstrapWorkerScript,
  DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE,
  DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS,
  DEFAULT_BOOTSTRAP_WORKER_ID,
  provisionBootstrapWorker,
  provisionD1
} from '../../src/index.ts';

interface EvaluatedStackEffect<A> {
  readonly result: A;
  readonly resources: Record<string, ResourceLike>;
}

interface BootstrapWorkerHandlers {
  readonly fetch: () => Response | Promise<Response>;
  readonly queue?: (batch: unknown) => Promise<void> | void;
}

const tempDirs: Array<string> = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/**
 * Runtime type guard verifying the default export shape of a generated bootstrap Worker module.
 */
function isBootstrapWorkerHandlers(value: unknown): value is BootstrapWorkerHandlers {
  if (typeof value !== 'object' || value === null || !('fetch' in value)) {
    return false;
  }
  if (typeof value.fetch !== 'function') {
    return false;
  }
  return !('queue' in value) || value.queue === undefined || typeof value.queue === 'function';
}

/**
 * Loads a generated bootstrap Worker ESM script from a temporary file so tests can exercise its exported handlers.
 */
async function loadBootstrapHandlers(script: string): Promise<BootstrapWorkerHandlers> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'alchemy-utils-bootstrap-script-'));
  tempDirs.push(dir);
  const modulePath = path.join(dir, 'bootstrap-worker.mjs');
  await writeFile(modulePath, script, 'utf8');
  const imported: unknown = await import(pathToFileURL(modulePath).href);
  if (typeof imported !== 'object' || imported === null || !('default' in imported)) {
    throw new Error('Generated bootstrap module did not expose a default export.');
  }
  const defaultExport = imported.default;
  if (!isBootstrapWorkerHandlers(defaultExport)) {
    throw new Error('Generated bootstrap module default export did not expose expected fetch/queue handlers.');
  }
  return defaultExport;
}

/**
 * Evaluates an Alchemy resource Effect against an in-memory StackContext without hitting Cloudflare APIs.
 */
async function evaluateStackEffect<A, E>(effect: Effect<A, E, Providers>): Promise<EvaluatedStackEffect<A>> {
  const stackSpec: Omit<StackSpec, 'output'> = {
    name: 'test-stack',
    stage: 'test',
    resources: {},
    bindings: {},
    actions: {}
  };

  const testLayer = merge(
    succeed(Stack, stackSpec),
    succeed(Providers, {
      kind: 'ProviderCollection',
      get: () => undefined,
      providers: {}
    })
  );

  // Wrap in a plain box so JavaScript Promise assimilation does not probe `.then` on an Alchemy Resource Proxy.
  const boxed = await runPromise(map(effect, (value) => ({ value })).pipe(provide(testLayer)));
  return { result: boxed.value, resources: stackSpec.resources };
}

describe('buildBootstrapWorkerScript', () => {
  it('generates a minimal 503 ESM bootstrap script when no workflows or queue consumers are declared', async () => {
    const defaultScript = buildBootstrapWorkerScript();
    const disabledScript = buildBootstrapWorkerScript({ hasQueueConsumers: false });

    expect(defaultScript).toBe(
      "export default { fetch() { return new Response('Bootstrapping', { status: 503 }); } };"
    );
    expect(disabledScript).toBe(defaultScript);

    const worker = await loadBootstrapHandlers(defaultScript);
    expect(worker.queue).toBeUndefined();

    const response = await worker.fetch();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Bootstrapping');
  });

  it('requests delayed batch redelivery without acknowledging when hasQueueConsumers is true', async () => {
    const scriptA = buildBootstrapWorkerScript({ hasQueueConsumers: true });
    const scriptB = buildBootstrapWorkerScript({ hasQueueConsumers: true });

    expect(BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS).toBe(60);
    expect(scriptA).toBe(scriptB);
    expect(scriptA).toBe(
      `export default { fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); } };`
    );

    const worker = await loadBootstrapHandlers(scriptA);
    const response = await worker.fetch();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('Bootstrapping');
    expect(typeof worker.queue).toBe('function');

    const messages = [
      {
        id: 'msg-1',
        timestamp: new Date('2026-01-01T00:00:00.000Z'),
        body: { job: 'sync' },
        attempts: 1,
        ack: vi.fn(),
        retry: vi.fn()
      },
      {
        id: 'msg-2',
        timestamp: new Date('2026-01-01T00:00:01.000Z'),
        body: { job: 'index' },
        attempts: 2,
        ack: vi.fn(),
        retry: vi.fn()
      }
    ];
    const batch = {
      queue: 'demo-jobs',
      messages,
      ackAll: vi.fn(),
      retryAll: vi.fn()
    };

    await worker.queue?.(batch);

    expect(batch.retryAll).toHaveBeenCalledTimes(1);
    expect(batch.retryAll).toHaveBeenCalledWith({ delaySeconds: BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS });
    expect(batch.ackAll).not.toHaveBeenCalled();
    for (const message of messages) {
      expect(message.ack).not.toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
    }
  });

  it('emits deterministic sorted and deduplicated WorkflowEntrypoint subclasses when workflow class names are provided', () => {
    const scriptA = buildBootstrapWorkerScript({
      workflowClassNames: ['OpmlImportWorkflow', 'FeedCleanupWorkflow', 'OpmlImportWorkflow'],
      hasQueueConsumers: true
    });
    const scriptB = buildBootstrapWorkerScript({
      workflowClassNames: ['FeedCleanupWorkflow', 'OpmlImportWorkflow'],
      hasQueueConsumers: true
    });

    expect(scriptA).toBe(scriptB);
    expect(scriptA).toBe(
      [
        "import { WorkflowEntrypoint } from 'cloudflare:workers';",
        'export class FeedCleanupWorkflow extends WorkflowEntrypoint { async run() {} }',
        'export class OpmlImportWorkflow extends WorkflowEntrypoint { async run() {} }',
        `export default { fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); } };`
      ].join('\n')
    );
  });

  it('rejects blank, malformed, or reserved JavaScript identifiers for workflow class names', () => {
    for (const invalidName of ['', '   ', '123Workflow', 'my-workflow', 'class', 'default', 'Foo {} //']) {
      expect(() => buildBootstrapWorkerScript({ workflowClassNames: [invalidName] })).toThrow(/className/i);
    }
  });
});

describe('provisionBootstrapWorker', () => {
  it('provisions a minimal Cloudflare.Worker with workersDev: false and default logical ID and compatibility settings', async () => {
    const { result, resources } = await evaluateStackEffect(
      provisionBootstrapWorker({
        name: 'my-demo'
      })
    );

    expect(result.LogicalId).toBe(DEFAULT_BOOTSTRAP_WORKER_ID);
    expect(Object.keys(resources)).toEqual([DEFAULT_BOOTSTRAP_WORKER_ID]);
    expect(resources[DEFAULT_BOOTSTRAP_WORKER_ID].Type).toBe('Cloudflare.Worker');
    expect(resources[DEFAULT_BOOTSTRAP_WORKER_ID].Props).toMatchObject({
      name: 'my-demo',
      workersDev: false,
      compatibility: {
        date: DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE,
        flags: [...DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS]
      },
      script: "export default { fetch() { return new Response('Bootstrapping', { status: 503 }); } };"
    });
    expect(resources[DEFAULT_BOOTSTRAP_WORKER_ID].Props.domain).toBeUndefined();
    expect(resources[DEFAULT_BOOTSTRAP_WORKER_ID].Props.env).toBeUndefined();
  });

  it('supports explicit logical ID, custom compatibility settings, deduplicated flags, and queue consumer stubs', async () => {
    const { resources } = await evaluateStackEffect(
      provisionBootstrapWorker({
        id: 'CustomDemoWorker',
        name: 'custom-demo',
        compatibilityDate: '2026-10-01',
        compatibilityFlags: [' nodejs_compat ', 'global_fetch_strictly_public', 'nodejs_compat'],
        hasQueueConsumers: true
      })
    );

    expect(Object.keys(resources)).toEqual(['CustomDemoWorker']);
    expect(resources.CustomDemoWorker.Props).toMatchObject({
      name: 'custom-demo',
      workersDev: false,
      compatibility: {
        date: '2026-10-01',
        flags: ['nodejs_compat', 'global_fetch_strictly_public']
      },
      script: `export default { fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); } };`
    });

    const { resources: emptyFlagResources } = await evaluateStackEffect(
      provisionBootstrapWorker({
        name: 'minimal-flags-demo',
        compatibilityFlags: []
      })
    );
    expect(emptyFlagResources.AppWorker.Props.compatibility).toEqual({
      date: DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE,
      flags: []
    });
  });

  it('attaches D1, R2, Queue, AI Gateway bindings and registers Workflows in env with matching stubs', async () => {
    const { resources } = await evaluateStackEffect(
      gen(function* () {
        const database = yield* provisionD1({ id: 'DemoDb', name: 'demo-db' });
        const bucket = yield* R2.Bucket('DemoBucket', {
          name: 'demo-storage',
          publicAccess: false,
          forceDestroy: true
        });
        const queue = yield* Queues.Queue('DemoQueue', { name: 'demo-queue' });
        const gateway = yield* AI.Gateway('DemoGateway', { id: 'demo-gateway', authentication: true });

        return yield* provisionBootstrapWorker({
          id: 'DemoWorker',
          name: 'demo-app',
          bindings: {
            DB: database,
            STORAGE: bucket,
            JOBS_QUEUE: queue,
            AI_GATEWAY: gateway
          },
          workflows: {
            IMPORT_WORKFLOW: {
              className: 'ImportWorkflow',
              workflowName: 'demo-import-workflow'
            },
            CLEANUP_WORKFLOW: {
              id: 'CustomCleanupLogicalId',
              className: 'CleanupWorkflow',
              workflowName: 'demo-cleanup-workflow',
              limits: { steps: 1000 },
              schedules: ['0 3 * * *'],
              jurisdiction: 'eu'
            }
          },
          hasQueueConsumers: true
        });
      })
    );

    expect(Object.keys(resources).sort()).toEqual([
      'CustomCleanupLogicalId',
      'DemoBucket',
      'DemoDb',
      'DemoGateway',
      'DemoQueue',
      'DemoWorker',
      'ImportWorkflow'
    ]);

    expect(resources.DemoWorker.Type).toBe('Cloudflare.Worker');
    expect(resources.DemoWorker.Props).toMatchObject({
      name: 'demo-app',
      workersDev: false,
      compatibility: {
        date: DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE,
        flags: [...DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS]
      },
      script: [
        "import { WorkflowEntrypoint } from 'cloudflare:workers';",
        'export class CleanupWorkflow extends WorkflowEntrypoint { async run() {} }',
        'export class ImportWorkflow extends WorkflowEntrypoint { async run() {} }',
        `export default { fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); } };`
      ].join('\n')
    });

    expect(resources.DemoWorker.Props.env).toMatchObject({
      DB: resources.DemoDb,
      STORAGE: resources.DemoBucket,
      JOBS_QUEUE: resources.DemoQueue,
      AI_GATEWAY: resources.DemoGateway
    });

    expect(resources.ImportWorkflow.Type).toBe('Cloudflare.Workflow');
    expect(resources.ImportWorkflow.Props).toMatchObject({
      className: 'ImportWorkflow',
      workflowName: 'demo-import-workflow'
    });

    expect(resources.CustomCleanupLogicalId.Type).toBe('Cloudflare.Workflow');
    expect(resources.CustomCleanupLogicalId.Props).toMatchObject({
      className: 'CleanupWorkflow',
      workflowName: 'demo-cleanup-workflow',
      limits: { steps: 1000 },
      schedules: ['0 3 * * *'],
      jurisdiction: 'eu'
    });
  });

  it('fails closed on invalid worker id, name, compatibility settings, bindings, or workflow definitions', async () => {
    expect(() => provisionBootstrapWorker({ id: '   ', name: 'my-demo' })).toThrow(/id/i);
    expect(() => provisionBootstrapWorker({ name: '' })).toThrow(/name/i);
    expect(() => provisionBootstrapWorker({ name: '<worker-name>' })).toThrow(/name/i);
    expect(() => provisionBootstrapWorker({ name: 'Invalid Worker Name' })).toThrow(/name/i);
    expect(() => provisionBootstrapWorker({ name: '-leading-dash' })).toThrow(/name/i);

    expect(() => provisionBootstrapWorker({ name: 'my-demo', compatibilityDate: '2026-13-01' })).toThrow(
      /compatibilityDate/i
    );
    expect(() => provisionBootstrapWorker({ name: 'my-demo', compatibilityDate: '2026-02-30' })).toThrow(
      /compatibilityDate/i
    );
    expect(() => provisionBootstrapWorker({ name: 'my-demo', compatibilityDate: 'not-a-date' })).toThrow(
      /compatibilityDate/i
    );

    expect(() => provisionBootstrapWorker({ name: 'my-demo', compatibilityFlags: ['   '] })).toThrow(
      /compatibilityFlags/i
    );
    expect(() => provisionBootstrapWorker({ name: 'my-demo', compatibilityFlags: ['bad flag'] })).toThrow(
      /compatibilityFlags/i
    );

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        bindings: { 'invalid-key': 'value' }
      })
    ).toThrow(/binding/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        bindings: {
          MY_WORKFLOW: Workflow('MyWorkflow', {
            className: 'MyWorkflow',
            workflowName: 'my-workflow'
          })
        }
      })
    ).toThrow(/workflows/i);

    await expect(
      evaluateStackEffect(
        gen(function* () {
          const database = yield* provisionD1({ id: 'Db', name: 'db' });
          return yield* provisionBootstrapWorker({
            name: 'my-demo',
            bindings: { SHARED: database },
            workflows: {
              SHARED: {
                className: 'SharedWorkflow',
                workflowName: 'shared-workflow'
              }
            }
          });
        })
      )
    ).rejects.toThrow(/collid|duplicate/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          'bad-binding': {
            className: 'ValidWorkflow',
            workflowName: 'valid-workflow'
          }
        }
      })
    ).toThrow(/binding/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF: {
            className: 'class',
            workflowName: 'valid-workflow'
          }
        }
      })
    ).toThrow(/className/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF: {
            className: 'ValidWorkflow',
            workflowName: '   '
          }
        }
      })
    ).toThrow(/workflowName/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF: {
            className: 'ValidWorkflow',
            workflowName: 'a'.repeat(65)
          }
        }
      })
    ).toThrow(/workflowName/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF: {
            id: '  ',
            className: 'ValidWorkflow',
            workflowName: 'valid-workflow'
          }
        }
      })
    ).toThrow(/id/i);

    expect(() =>
      provisionBootstrapWorker({
        id: 'SameId',
        name: 'my-demo',
        workflows: {
          WF: {
            id: 'SameId',
            className: 'ValidWorkflow',
            workflowName: 'valid-workflow'
          }
        }
      })
    ).toThrow(/collid|duplicate/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF_A: {
            id: 'DupWorkflowId',
            className: 'WorkflowA',
            workflowName: 'workflow-a'
          },
          WF_B: {
            id: 'DupWorkflowId',
            className: 'WorkflowB',
            workflowName: 'workflow-b'
          }
        }
      })
    ).toThrow(/duplicate/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF_A: {
            className: 'WorkflowA',
            workflowName: 'same-workflow-name'
          },
          WF_B: {
            className: 'WorkflowB',
            workflowName: 'same-workflow-name'
          }
        }
      })
    ).toThrow(/duplicate/i);

    expect(() =>
      provisionBootstrapWorker({
        name: 'my-demo',
        workflows: {
          WF: {
            className: 'ValidWorkflow',
            workflowName: 'valid-workflow',
            schedules: ['   ']
          }
        }
      })
    ).toThrow(/schedules/i);
  });
});
