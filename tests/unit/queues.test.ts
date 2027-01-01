import { inspect } from 'node:util';
import { Stack } from 'alchemy';
import type { ResourceLike, StackSpec } from 'alchemy';
import { isOutput } from 'alchemy/Output';
import { gen, map, provide, runPromise } from 'effect/Effect';
import type { Effect } from 'effect/Effect';
import { merge, succeed } from 'effect/Layer';
import { describe, expect, it } from 'vite-plus/test';
import { Providers } from '@alchemy.run/cloudflare';
import {
  BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS,
  DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX,
  DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX,
  DEFAULT_QUEUE_ID,
  MAX_QUEUE_DELIVERY_DELAY_SECONDS,
  MAX_QUEUE_MESSAGE_RETENTION_SECONDS,
  MIN_QUEUE_DELIVERY_DELAY_SECONDS,
  MIN_QUEUE_MESSAGE_RETENTION_SECONDS,
  provisionBootstrapWorker,
  provisionQueue
} from '../../src/index.ts';
import type {
  ProvisionQueueOptions,
  ProvisionQueueResult,
  ProvisionQueueWithDlqResult,
  ProvisionStandaloneQueueResult
} from '../../src/index.ts';

interface EvaluatedStackEffect<A> {
  readonly result: A;
  readonly resources: Record<string, ResourceLike>;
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

/**
 * Evaluates `provisionQueue` with a runtime boolean `deadLetterQueue` flag to test the union overload.
 */
function evaluateDynamicQueue(enableDlq: boolean): Promise<EvaluatedStackEffect<ProvisionQueueResult>> {
  return evaluateStackEffect(
    provisionQueue({
      id: 'WorkQueue',
      name: 'work-items',
      deadLetterQueue: enableDlq
    })
  );
}

describe('provisionQueue', () => {
  it('provisions a standalone queue with default logical ID and omits unset optional props', async () => {
    const { result, resources } = await evaluateStackEffect(
      provisionQueue({
        name: 'my-demo-events'
      })
    );

    const standalone: ProvisionStandaloneQueueResult = result;
    expect(DEFAULT_QUEUE_ID).toBe('AppQueue');
    expect(Object.keys(resources)).toEqual([DEFAULT_QUEUE_ID]);
    expect(resources[DEFAULT_QUEUE_ID].Type).toBe('Cloudflare.Queues.Queue');
    expect(resources[DEFAULT_QUEUE_ID].Props).toEqual({
      name: 'my-demo-events'
    });

    expect(standalone.queue).toBe(resources[DEFAULT_QUEUE_ID]);
    expect(standalone.queue.LogicalId).toBe(DEFAULT_QUEUE_ID);
    expect(isOutput(standalone.queueId)).toBe(true);
    expect(isOutput(standalone.queueName)).toBe(true);
    expect(inspect(standalone.queueId)).toBe('AppQueue.queueId');
    expect(inspect(standalone.queueName)).toBe('AppQueue.queueName');
    expect(standalone.deadLetterQueue).toBeUndefined();
    expect(standalone.deadLetterQueueId).toBeUndefined();
    expect(standalone.deadLetterQueueName).toBeUndefined();
    expect(Object.keys(standalone).sort()).toEqual([
      'deadLetterQueue',
      'deadLetterQueueId',
      'deadLetterQueueName',
      'queue',
      'queueId',
      'queueName'
    ]);
  });

  it('supports explicit adoption ID, deadLetterQueue: false, and optional queue settings', async () => {
    const { result, resources } = await evaluateStackEffect(
      provisionQueue({
        id: 'IngestionQueue',
        name: '  ingestion-events  ',
        jurisdiction: 'eu',
        messageRetentionPeriod: 86_400,
        deliveryDelay: 30,
        deliveryPaused: true,
        deadLetterQueue: false
      })
    );

    expect(Object.keys(resources)).toEqual(['IngestionQueue']);
    expect(resources.IngestionQueue.Type).toBe('Cloudflare.Queues.Queue');
    expect(resources.IngestionQueue.Props).toEqual({
      name: 'ingestion-events',
      jurisdiction: 'eu',
      messageRetentionPeriod: 86_400,
      deliveryDelay: 30,
      deliveryPaused: true
    });
    expect(result.queue).toBe(resources.IngestionQueue);
    expect(result.deadLetterQueue).toBeUndefined();
  });

  it('provisions primary and dead-letter queues with documented naming defaults and inherited jurisdiction', async () => {
    const { result, resources } = await evaluateStackEffect(
      provisionQueue({
        id: 'JobsQueue',
        name: 'my-demo-jobs',
        jurisdiction: 'eu',
        deadLetterQueue: true
      })
    );

    const withDlq: ProvisionQueueWithDlqResult = result;
    const expectedDlqId = `JobsQueue${DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX}`;
    const expectedDlqName = `my-demo-jobs${DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX}`;

    expect(DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX).toBe('Dlq');
    expect(DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX).toBe('-dlq');
    expect(Object.keys(resources).sort()).toEqual(['JobsQueue', expectedDlqId]);

    expect(resources.JobsQueue.Type).toBe('Cloudflare.Queues.Queue');
    expect(resources.JobsQueue.Props).toEqual({
      name: 'my-demo-jobs',
      jurisdiction: 'eu'
    });

    expect(resources[expectedDlqId].Type).toBe('Cloudflare.Queues.Queue');
    expect(resources[expectedDlqId].Props).toEqual({
      name: expectedDlqName,
      jurisdiction: 'eu'
    });

    expect(withDlq.queue).toBe(resources.JobsQueue);
    expect(withDlq.deadLetterQueue).toBe(resources[expectedDlqId]);
    expect(withDlq.queue.LogicalId).toBe('JobsQueue');
    expect(withDlq.deadLetterQueue.LogicalId).toBe(expectedDlqId);
    expect(isOutput(withDlq.queueId)).toBe(true);
    expect(isOutput(withDlq.queueName)).toBe(true);
    expect(isOutput(withDlq.deadLetterQueueId)).toBe(true);
    expect(isOutput(withDlq.deadLetterQueueName)).toBe(true);
    expect(inspect(withDlq.queueId)).toBe('JobsQueue.queueId');
    expect(inspect(withDlq.queueName)).toBe('JobsQueue.queueName');
    expect(inspect(withDlq.deadLetterQueueId)).toBe(`${expectedDlqId}.queueId`);
    expect(inspect(withDlq.deadLetterQueueName)).toBe(`${expectedDlqId}.queueName`);
  });

  it('defaults both logical IDs to AppQueue and AppQueueDlq when id is omitted with deadLetterQueue: true or {}', async () => {
    const fromBool = await evaluateStackEffect(
      provisionQueue({
        name: 'demo-jobs',
        deadLetterQueue: true
      })
    );

    expect(Object.keys(fromBool.resources).sort()).toEqual(['AppQueue', 'AppQueueDlq']);
    expect(fromBool.resources.AppQueue.Props).toEqual({ name: 'demo-jobs' });
    expect(fromBool.resources.AppQueueDlq.Props).toEqual({ name: 'demo-jobs-dlq' });
    expect(fromBool.result.queue).toBe(fromBool.resources.AppQueue);
    expect(fromBool.result.deadLetterQueue).toBe(fromBool.resources.AppQueueDlq);

    const fromEmptyObject = await evaluateStackEffect(
      provisionQueue({
        name: 'q',
        deadLetterQueue: {}
      })
    );

    expect(Object.keys(fromEmptyObject.resources).sort()).toEqual(['AppQueue', 'AppQueueDlq']);
    expect(fromEmptyObject.resources.AppQueue.Props).toEqual({ name: 'q' });
    expect(fromEmptyObject.resources.AppQueueDlq.Props).toEqual({ name: 'q-dlq' });
  });

  it('accepts explicit adoption IDs, names, matching jurisdiction, and independent DLQ settings', async () => {
    const longPrimaryName = 'a'.repeat(63);
    const { result, resources } = await evaluateStackEffect(
      provisionQueue({
        id: 'LegacyJobsQueue',
        name: longPrimaryName,
        jurisdiction: 'us',
        messageRetentionPeriod: MIN_QUEUE_MESSAGE_RETENTION_SECONDS,
        deliveryDelay: MIN_QUEUE_DELIVERY_DELAY_SECONDS,
        deadLetterQueue: {
          id: 'LegacyDeadLetters',
          name: 'legacy-jobs-failed',
          jurisdiction: 'us',
          messageRetentionPeriod: MAX_QUEUE_MESSAGE_RETENTION_SECONDS,
          deliveryDelay: MAX_QUEUE_DELIVERY_DELAY_SECONDS,
          deliveryPaused: false
        }
      })
    );

    expect(Object.keys(resources).sort()).toEqual(['LegacyDeadLetters', 'LegacyJobsQueue']);
    expect(resources.LegacyJobsQueue.Props).toEqual({
      name: longPrimaryName,
      jurisdiction: 'us',
      messageRetentionPeriod: 60,
      deliveryDelay: 0
    });
    expect(resources.LegacyDeadLetters.Props).toEqual({
      name: 'legacy-jobs-failed',
      jurisdiction: 'us',
      messageRetentionPeriod: 1_209_600,
      deliveryDelay: 86_400,
      deliveryPaused: false
    });
    expect(result.queue.LogicalId).toBe('LegacyJobsQueue');
    expect(result.deadLetterQueue.LogicalId).toBe('LegacyDeadLetters');
  });

  it('handles dynamic boolean deadLetterQueue values with stable resource identities', async () => {
    const standalone = await evaluateDynamicQueue(false);
    expect(Object.keys(standalone.resources)).toEqual(['WorkQueue']);
    expect(standalone.result.deadLetterQueue).toBeUndefined();

    const withDlqA = await evaluateDynamicQueue(true);
    const withDlqB = await evaluateDynamicQueue(true);
    expect(Object.keys(withDlqA.resources).sort()).toEqual(['WorkQueue', 'WorkQueueDlq']);
    expect(Object.keys(withDlqB.resources).sort()).toEqual(['WorkQueue', 'WorkQueueDlq']);
    expect(withDlqA.result.queue.LogicalId).toBe(withDlqB.result.queue.LogicalId);
    expect(withDlqA.result.deadLetterQueue?.LogicalId).toBe(withDlqB.result.deadLetterQueue?.LogicalId);
  });

  it('wires producer-only and consumer+DLQ queues cleanly into provisionBootstrapWorker bindings', async () => {
    const producerOnly = await evaluateStackEffect(
      gen(function* () {
        const events = yield* provisionQueue({
          id: 'EventsQueue',
          name: 'producer-only-events'
        });

        const worker = yield* provisionBootstrapWorker({
          id: 'ProducerWorker',
          name: 'producer-app',
          bindings: {
            EVENTS_QUEUE: events.queue
          }
        });

        return { events, worker };
      })
    );

    expect(Object.keys(producerOnly.resources).sort()).toEqual(['EventsQueue', 'ProducerWorker']);
    expect(producerOnly.resources.ProducerWorker.Props.env).toEqual({
      EVENTS_QUEUE: producerOnly.resources.EventsQueue
    });
    expect(producerOnly.resources.ProducerWorker.Props.script).toBe(
      "export default { fetch() { return new Response('Bootstrapping', { status: 503 }); } };"
    );

    const consumerWithDlq = await evaluateStackEffect(
      gen(function* () {
        const jobs = yield* provisionQueue({
          id: 'JobsQueue',
          name: 'consumer-jobs',
          deadLetterQueue: true
        });

        const worker = yield* provisionBootstrapWorker({
          id: 'ConsumerWorker',
          name: 'consumer-app',
          bindings: {
            JOBS_QUEUE: jobs.queue,
            JOBS_DLQ: jobs.deadLetterQueue
          },
          hasQueueConsumers: true
        });

        return { jobs, worker };
      })
    );

    expect(Object.keys(consumerWithDlq.resources).sort()).toEqual(['ConsumerWorker', 'JobsQueue', 'JobsQueueDlq']);
    expect(consumerWithDlq.resources.ConsumerWorker.Props.env).toEqual({
      JOBS_QUEUE: consumerWithDlq.resources.JobsQueue,
      JOBS_DLQ: consumerWithDlq.resources.JobsQueueDlq
    });
    expect(consumerWithDlq.resources.ConsumerWorker.Props.script).toBe(
      `export default { fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); } };`
    );
  });

  it('rejects collisions between primary and dead-letter logical IDs, physical names, or jurisdictions', () => {
    expect(() =>
      provisionQueue({
        id: 'JobsQueue',
        name: 'demo-jobs',
        deadLetterQueue: { id: 'JobsQueue' }
      })
    ).toThrow(/logical.*id|collid/i);

    expect(() =>
      provisionQueue({
        name: 'demo-jobs',
        deadLetterQueue: { id: `  ${DEFAULT_QUEUE_ID}  ` }
      })
    ).toThrow(/logical.*id|collid/i);

    expect(() =>
      provisionQueue({
        id: 'JobsQueue',
        name: 'demo-jobs',
        deadLetterQueue: { name: '  demo-jobs  ' }
      })
    ).toThrow(/name|collid/i);

    expect(() =>
      provisionQueue({
        name: 'demo-jobs',
        jurisdiction: 'eu',
        deadLetterQueue: { jurisdiction: 'us' }
      })
    ).toThrow(/jurisdiction/i);

    expect(() =>
      provisionQueue({
        name: 'demo-jobs',
        deadLetterQueue: { jurisdiction: 'eu' }
      })
    ).toThrow(/jurisdiction/i);
  });

  it('fails closed on invalid logical IDs, queue names, default DLQ name overflow, and invalid settings', () => {
    expect(() => provisionQueue({ id: '   ', name: 'valid-queue' })).toThrow(/id/i);
    expect(() => provisionQueue({ name: 'valid-queue', deadLetterQueue: { id: '   ' } })).toThrow(
      /deadLetterQueue\.id/i
    );

    for (const invalidName of [
      '',
      '   ',
      '<queue-name>',
      '<dlq>',
      'UpperCase',
      'has_underscore',
      '-leading-hyphen',
      'trailing-hyphen-',
      'has space',
      'a'.repeat(64)
    ]) {
      expect(() => provisionQueue({ name: invalidName })).toThrow(/name/i);
      expect(() => provisionQueue({ name: 'valid-queue', deadLetterQueue: { name: invalidName } })).toThrow(
        /deadLetterQueue\.name/i
      );
    }

    // 60-char primary name + '-dlq' (4 chars) = 64 chars > Cloudflare's 63-char limit.
    expect(() =>
      provisionQueue({
        name: 'a'.repeat(60),
        deadLetterQueue: true
      })
    ).toThrow(/63|deadLetterQueue\.name/i);

    const invalidJurisdictionOptions: ProvisionQueueOptions = {
      name: 'valid-queue'
    };
    Object.defineProperty(invalidJurisdictionOptions, 'jurisdiction', {
      value: 'apac',
      enumerable: true
    });
    expect(() => provisionQueue(invalidJurisdictionOptions)).toThrow(/jurisdiction/i);

    for (const invalidRetention of [Number.NaN, Number.POSITIVE_INFINITY, 59, 60.5, 1_209_601]) {
      expect(() => provisionQueue({ name: 'valid-queue', messageRetentionPeriod: invalidRetention })).toThrow(
        /messageRetentionPeriod/i
      );
      expect(() =>
        provisionQueue({
          name: 'valid-queue',
          deadLetterQueue: { messageRetentionPeriod: invalidRetention }
        })
      ).toThrow(/deadLetterQueue\.messageRetentionPeriod/i);
    }

    for (const invalidDelay of [Number.NaN, Number.NEGATIVE_INFINITY, -1, 1.5, 86_401]) {
      expect(() => provisionQueue({ name: 'valid-queue', deliveryDelay: invalidDelay })).toThrow(/deliveryDelay/i);
      expect(() =>
        provisionQueue({
          name: 'valid-queue',
          deadLetterQueue: { deliveryDelay: invalidDelay }
        })
      ).toThrow(/deadLetterQueue\.deliveryDelay/i);
    }
  });
});
