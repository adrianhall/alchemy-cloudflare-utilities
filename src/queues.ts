import { gen } from 'effect/Effect';
import type { Effect } from 'effect/Effect';
import { Queues } from '@alchemy.run/cloudflare';
import type { Providers } from '@alchemy.run/cloudflare';
import { isPlaceholder } from './access.ts';

/**
 * Default Alchemy logical resource ID for the primary queue provisioned by {@link provisionQueue}.
 */
export const DEFAULT_QUEUE_ID = 'AppQueue' as const;

/**
 * Suffix appended to the primary queue's Alchemy logical resource ID to derive the default dead-letter queue logical
 * ID (for example `'AppQueue'` -> `'AppQueueDlq'`).
 */
export const DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX = 'Dlq' as const;

/**
 * Suffix appended to the primary queue's physical Cloudflare name to derive the default dead-letter queue name (for
 * example `'my-demo-jobs'` -> `'my-demo-jobs-dlq'`).
 */
export const DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX = '-dlq' as const;

/**
 * Minimum allowed Cloudflare Queues message retention period in seconds (1 minute).
 */
export const MIN_QUEUE_MESSAGE_RETENTION_SECONDS = 60 as const;

/**
 * Maximum allowed Cloudflare Queues message retention period in seconds (14 days; Workers Free plans cap retention at
 * 24 hours / `86400` seconds).
 */
export const MAX_QUEUE_MESSAGE_RETENTION_SECONDS = 1_209_600 as const;

/**
 * Minimum allowed Cloudflare Queues delivery delay in seconds.
 */
export const MIN_QUEUE_DELIVERY_DELAY_SECONDS = 0 as const;

/**
 * Maximum allowed Cloudflare Queues delivery delay in seconds (24 hours).
 */
export const MAX_QUEUE_DELIVERY_DELAY_SECONDS = 86_400 as const;

/**
 * Valid Cloudflare Queue name pattern: 1-63 lowercase ASCII letters, digits, or hyphens, starting and ending with a
 * letter or digit.
 */
const QUEUE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Supported Cloudflare Queues data jurisdictions.
 */
const VALID_QUEUE_JURISDICTIONS: ReadonlySet<string> = new Set<Queues.QueueJurisdiction>(['eu', 'us', 'fedramp']);

/**
 * Optional configuration for the dead-letter queue provisioned alongside the primary queue by {@link provisionQueue}.
 *
 * Provisioning a dead-letter queue creates the underlying `Cloudflare.Queues.Queue` resource only — it does **not**
 * route failed messages automatically. Reference `deadLetterQueueName` in your `cf` consumer trigger
 * (`triggers.queue({ name, deadLetterQueue, maxRetries, retryDelay })`) in `cloudflare.config.ts`.
 */
export interface ProvisionDeadLetterQueueOptions {
  /**
   * Optional Alchemy logical resource ID for the dead-letter `Cloudflare.Queues.Queue` resource. Defaults to
   * `<primaryId>Dlq` (for example `'AppQueueDlq'`). Pass an explicit ID when adopting an existing stack whose logical
   * ID differs so Alchemy updates in place instead of replacing the queue.
   */
  readonly id?: string;

  /**
   * Optional physical Cloudflare Queue name for the dead-letter queue. Defaults to `<primaryName>-dlq` (must still be
   * 1-63 characters). Pass an explicit name when adopting an existing queue or when `<primaryName>-dlq` exceeds 63
   * characters.
   */
  readonly name?: string;

  /**
   * Optional jurisdiction override. Must match the primary queue's `jurisdiction` because Cloudflare requires a
   * dead-letter queue to reside in the same jurisdiction as its source queue. Defaults to the primary queue's
   * `jurisdiction`.
   */
  readonly jurisdiction?: Queues.QueueJurisdiction;

  /**
   * Optional seconds an unconsumed dead-letter message is kept before expiry (`60` to `1209600` seconds; Cloudflare
   * defaults to 4 days on Workers Paid and 24 hours on Workers Free).
   */
  readonly messageRetentionPeriod?: number;

  /**
   * Optional seconds to delay delivery of every message to any consumer attached to the dead-letter queue (`0` to
   * `86400`).
   */
  readonly deliveryDelay?: number;

  /**
   * Optional flag to pause delivery of messages to any consumer attached to the dead-letter queue.
   */
  readonly deliveryPaused?: boolean;
}

/**
 * Shared primary queue options accepted by {@link provisionQueue}.
 */
interface BaseProvisionQueueOptions {
  /**
   * Optional Alchemy logical resource ID for the primary `Cloudflare.Queues.Queue` resource. Defaults to `'AppQueue'`.
   * Pass an explicit ID when adopting this helper on an existing stack so Alchemy updates in place instead of
   * replacing the queue.
   */
  readonly id?: string;

  /**
   * Physical Cloudflare Queue name (1-63 lowercase ASCII letters, digits, or hyphens, starting and ending with a
   * letter or digit; for example `'my-demo-jobs'`).
   */
  readonly name: string;

  /**
   * Optional Cloudflare Queues data jurisdiction (`'eu'`, `'us'`, or `'fedramp'`). Create-only in Cloudflare; when a
   * dead-letter queue is also provisioned, it inherits this jurisdiction automatically.
   */
  readonly jurisdiction?: Queues.QueueJurisdiction;

  /**
   * Optional seconds an unconsumed message is kept before expiry (`60` to `1209600` seconds; Cloudflare defaults to 4
   * days on Workers Paid and 24 hours on Workers Free).
   */
  readonly messageRetentionPeriod?: number;

  /**
   * Optional seconds to delay delivery of every message to consumers (`0` to `86400`).
   */
  readonly deliveryDelay?: number;

  /**
   * Optional flag to pause delivery of messages to consumers. Producers can still enqueue messages while paused.
   */
  readonly deliveryPaused?: boolean;
}

/**
 * Options for provisioning a standalone queue (without a dead-letter queue) via {@link provisionQueue}.
 */
export interface ProvisionStandaloneQueueOptions extends BaseProvisionQueueOptions {
  /**
   * Omit or set to `false` to provision only the primary queue without a dead-letter queue.
   */
  readonly deadLetterQueue?: false | undefined;
}

/**
 * Options for provisioning a primary queue paired with a dead-letter queue via {@link provisionQueue}.
 */
export interface ProvisionQueueWithDlqOptions extends BaseProvisionQueueOptions {
  /**
   * Pass `true` to provision a companion dead-letter queue with default naming (`<primaryId>Dlq` and
   * `<primaryName>-dlq`, inheriting `jurisdiction`), or pass {@link ProvisionDeadLetterQueueOptions} to supply
   * explicit adoption IDs, custom names, or independent retention/delivery settings.
   */
  readonly deadLetterQueue: true | ProvisionDeadLetterQueueOptions;
}

/**
 * Configuration options for {@link provisionQueue}.
 */
export interface ProvisionQueueOptions extends BaseProvisionQueueOptions {
  /**
   * Optional dead-letter queue configuration. Omit or set to `false` for a standalone queue, pass `true` for default
   * companion dead-letter queue naming (`<primaryId>Dlq` and `<primaryName>-dlq`), or pass an options object for
   * explicit adoption IDs, custom names, or settings.
   */
  readonly deadLetterQueue?: boolean | ProvisionDeadLetterQueueOptions;
}

/**
 * Provisioned Alchemy resource and stack output identifiers returned by {@link provisionQueue} in standalone mode.
 */
export interface ProvisionStandaloneQueueResult {
  /**
   * Provisioned primary `Cloudflare.Queues.Queue` resource for Worker `bindings`.
   */
  readonly queue: Queues.Queue;

  /**
   * Cloudflare queue ID (`queue.queueId`) for stack outputs and `cf queues` operations.
   */
  readonly queueId: Queues.Queue['queueId'];

  /**
   * Physical Cloudflare queue name (`queue.queueName`) for `cloudflare.config.ts` producer and consumer configuration.
   */
  readonly queueName: Queues.Queue['queueName'];

  /**
   * Always `undefined` in standalone mode.
   */
  readonly deadLetterQueue: undefined;

  /**
   * Always `undefined` in standalone mode.
   */
  readonly deadLetterQueueId: undefined;

  /**
   * Always `undefined` in standalone mode.
   */
  readonly deadLetterQueueName: undefined;
}

/**
 * Provisioned Alchemy resources and stack output identifiers returned by {@link provisionQueue} when a dead-letter
 * queue is enabled.
 */
export interface ProvisionQueueWithDlqResult {
  /**
   * Provisioned primary `Cloudflare.Queues.Queue` resource for Worker `bindings`.
   */
  readonly queue: Queues.Queue;

  /**
   * Cloudflare queue ID (`queue.queueId`) for stack outputs and `cf queues` operations.
   */
  readonly queueId: Queues.Queue['queueId'];

  /**
   * Physical Cloudflare queue name (`queue.queueName`) for `cloudflare.config.ts` producer and consumer configuration.
   */
  readonly queueName: Queues.Queue['queueName'];

  /**
   * Provisioned dead-letter `Cloudflare.Queues.Queue` resource. Wire alongside `queue` into
   * `provisionBootstrapWorker({ bindings })` so `alchemy destroy` deletes the Worker and detaches consumer triggers
   * before deleting either queue.
   */
  readonly deadLetterQueue: Queues.Queue;

  /**
   * Cloudflare dead-letter queue ID (`deadLetterQueue.queueId`) for stack outputs and `cf queues` operations.
   */
  readonly deadLetterQueueId: Queues.Queue['queueId'];

  /**
   * Physical Cloudflare dead-letter queue name (`deadLetterQueue.queueName`). Pass this to
   * `triggers.queue({ name: queueName, deadLetterQueue: deadLetterQueueName, maxRetries })` in `cloudflare.config.ts`
   * so Cloudflare routes failed messages after retries are exhausted.
   */
  readonly deadLetterQueueName: Queues.Queue['queueName'];
}

/**
 * Union of standalone and dead-letter-enabled results returned by {@link provisionQueue}.
 */
export type ProvisionQueueResult = ProvisionStandaloneQueueResult | ProvisionQueueWithDlqResult;

interface ResolvedQueueSpec {
  readonly id: string;
  readonly name: string;
  readonly props: Queues.QueueProps;
}

/**
 * Validates and trims an Alchemy logical resource ID.
 */
function normalizeLogicalId(rawId: string, fieldName: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) {
    throw new Error(`Queue option \`${fieldName}\` must be a non-empty string.`);
  }
  return trimmed;
}

/**
 * Validates and normalizes a physical Cloudflare Queue name.
 */
function normalizeQueueName(rawName: string, fieldName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || isPlaceholder(trimmed) || !QUEUE_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid queue \`${fieldName}\` "${rawName}". Provide a non-placeholder lowercase Cloudflare Queue name (1-63 characters: a-z, 0-9, hyphens; must start and end with a letter or digit).`
    );
  }
  return trimmed;
}

/**
 * Validates a Cloudflare Queues jurisdiction value.
 */
function validateJurisdiction(
  jurisdiction: Queues.QueueJurisdiction | undefined,
  fieldName: string
): Queues.QueueJurisdiction | undefined {
  if (jurisdiction === undefined) {
    return undefined;
  }
  if (!VALID_QUEUE_JURISDICTIONS.has(jurisdiction)) {
    throw new Error(
      `Invalid queue \`${fieldName}\` "${String(jurisdiction)}". Expected one of: 'eu', 'us', or 'fedramp'.`
    );
  }
  return jurisdiction;
}

/**
 * Validates a Cloudflare Queues `messageRetentionPeriod` value in seconds.
 */
function validateMessageRetentionPeriod(value: number | undefined, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Number.isInteger(value)
    || value < MIN_QUEUE_MESSAGE_RETENTION_SECONDS
    || value > MAX_QUEUE_MESSAGE_RETENTION_SECONDS
  ) {
    throw new Error(
      `Invalid queue \`${fieldName}\` (${String(value)}). Expected an integer between ${MIN_QUEUE_MESSAGE_RETENTION_SECONDS} and ${MAX_QUEUE_MESSAGE_RETENTION_SECONDS} seconds.`
    );
  }
  return value;
}

/**
 * Validates a Cloudflare Queues `deliveryDelay` value in seconds.
 */
function validateDeliveryDelay(value: number | undefined, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    !Number.isInteger(value)
    || value < MIN_QUEUE_DELIVERY_DELAY_SECONDS
    || value > MAX_QUEUE_DELIVERY_DELAY_SECONDS
  ) {
    throw new Error(
      `Invalid queue \`${fieldName}\` (${String(value)}). Expected an integer between ${MIN_QUEUE_DELIVERY_DELAY_SECONDS} and ${MAX_QUEUE_DELIVERY_DELAY_SECONDS} seconds.`
    );
  }
  return value;
}

/**
 * Builds Alchemy `Queues.QueueProps` while omitting unset optional properties so adopted queues keep existing
 * Cloudflare settings.
 */
function buildQueueProps(settings: {
  readonly name: string;
  readonly jurisdiction: Queues.QueueJurisdiction | undefined;
  readonly messageRetentionPeriod: number | undefined;
  readonly deliveryDelay: number | undefined;
  readonly deliveryPaused: boolean | undefined;
}): Queues.QueueProps {
  const props: Queues.QueueProps = {
    name: settings.name
  };
  if (settings.jurisdiction !== undefined) {
    props.jurisdiction = settings.jurisdiction;
  }
  if (settings.messageRetentionPeriod !== undefined) {
    props.messageRetentionPeriod = settings.messageRetentionPeriod;
  }
  if (settings.deliveryDelay !== undefined) {
    props.deliveryDelay = settings.deliveryDelay;
  }
  if (settings.deliveryPaused !== undefined) {
    props.deliveryPaused = settings.deliveryPaused;
  }
  return props;
}

/**
 * Resolves and validates optional dead-letter queue configuration against the primary queue specification.
 */
function resolveDeadLetterQueueSpec(
  primaryId: string,
  primaryName: string,
  primaryJurisdiction: Queues.QueueJurisdiction | undefined,
  deadLetterQueue: boolean | ProvisionDeadLetterQueueOptions | undefined
): ResolvedQueueSpec | undefined {
  if (deadLetterQueue === undefined || deadLetterQueue === false) {
    return undefined;
  }

  const dlqOptions: ProvisionDeadLetterQueueOptions = deadLetterQueue === true ? {} : deadLetterQueue;
  const dlqId =
    dlqOptions.id !== undefined
      ? normalizeLogicalId(dlqOptions.id, 'deadLetterQueue.id')
      : `${primaryId}${DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX}`;

  if (dlqId === primaryId) {
    throw new Error(
      `Dead-letter queue logical ID "${dlqId}" collides with primary queue logical ID "${primaryId}". Choose distinct logical IDs.`
    );
  }

  let dlqName: string;
  if (dlqOptions.name !== undefined) {
    dlqName = normalizeQueueName(dlqOptions.name, 'deadLetterQueue.name');
  } else {
    const defaultDlqName = `${primaryName}${DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX}`;
    if (!QUEUE_NAME_PATTERN.test(defaultDlqName)) {
      throw new Error(
        `Default dead-letter queue name "${defaultDlqName}" exceeds Cloudflare's 63-character queue name limit. Shorten \`name\` or pass an explicit \`deadLetterQueue.name\`.`
      );
    }
    dlqName = defaultDlqName;
  }

  if (dlqName === primaryName) {
    throw new Error(
      `Dead-letter queue physical name "${dlqName}" collides with primary queue name "${primaryName}". Choose distinct queue names.`
    );
  }

  const explicitDlqJurisdiction = validateJurisdiction(dlqOptions.jurisdiction, 'deadLetterQueue.jurisdiction');
  if (explicitDlqJurisdiction !== undefined && explicitDlqJurisdiction !== primaryJurisdiction) {
    throw new Error(
      `Dead-letter queue \`deadLetterQueue.jurisdiction\` ("${explicitDlqJurisdiction}") must match primary queue \`jurisdiction\` (${primaryJurisdiction ? `"${primaryJurisdiction}"` : 'global / unset'}).`
    );
  }
  const dlqJurisdiction = explicitDlqJurisdiction ?? primaryJurisdiction;

  const dlqRetention = validateMessageRetentionPeriod(
    dlqOptions.messageRetentionPeriod,
    'deadLetterQueue.messageRetentionPeriod'
  );
  const dlqDelay = validateDeliveryDelay(dlqOptions.deliveryDelay, 'deadLetterQueue.deliveryDelay');

  return {
    id: dlqId,
    name: dlqName,
    props: buildQueueProps({
      name: dlqName,
      jurisdiction: dlqJurisdiction,
      messageRetentionPeriod: dlqRetention,
      deliveryDelay: dlqDelay,
      deliveryPaused: dlqOptions.deliveryPaused
    })
  };
}

/**
 * Provisions a primary Cloudflare Queue and an optional companion dead-letter queue in Alchemy while keeping consumer
 * triggers, batching, retry limits, and dead-letter routing in `cf` (`cloudflare.config.ts`).
 *
 * Naming defaults:
 * - Primary logical ID: `options.id ?? 'AppQueue'`
 * - Dead-letter logical ID: `deadLetterQueue.id ?? '<primaryId>Dlq'`
 * - Dead-letter physical name: `deadLetterQueue.name ?? '<primaryName>-dlq'`
 *
 * Provisioning a dead-letter queue creates the second `Cloudflare.Queues.Queue` resource in the same jurisdiction as
 * the primary queue, **not** the routing rule. Always wire `deadLetterQueue: outputs.jobsDeadLetterQueueName` inside
 * `triggers.queue(...)` in `cloudflare.config.ts` so messages that exhaust `maxRetries` move to the DLQ instead of
 * being discarded.
 *
 * @param options - Primary queue logical ID, physical name, optional Cloudflare Queue settings, and optional
 *   dead-letter queue configuration.
 * @returns Alchemy Effect yielding typed queue resources and stack output identifiers (`queue`, `queueId`,
 *   `queueName`, plus `deadLetterQueue`, `deadLetterQueueId`, and `deadLetterQueueName` when enabled).
 * @throws {Error} When logical IDs, queue names, or queue settings fail validation, or when primary and dead-letter
 *   resources collide in logical ID, physical name, or jurisdiction.
 */
export function provisionQueue(
  options: ProvisionQueueWithDlqOptions
): Effect<ProvisionQueueWithDlqResult, never, Providers>;
export function provisionQueue(
  options: ProvisionStandaloneQueueOptions
): Effect<ProvisionStandaloneQueueResult, never, Providers>;
export function provisionQueue(options: ProvisionQueueOptions): Effect<ProvisionQueueResult, never, Providers>;
export function provisionQueue(options: ProvisionQueueOptions): Effect<ProvisionQueueResult, never, Providers> {
  const primaryId = options.id !== undefined ? normalizeLogicalId(options.id, 'id') : DEFAULT_QUEUE_ID;
  const primaryName = normalizeQueueName(options.name, 'name');
  const primaryJurisdiction = validateJurisdiction(options.jurisdiction, 'jurisdiction');
  const primaryRetention = validateMessageRetentionPeriod(options.messageRetentionPeriod, 'messageRetentionPeriod');
  const primaryDelay = validateDeliveryDelay(options.deliveryDelay, 'deliveryDelay');

  const primaryProps = buildQueueProps({
    name: primaryName,
    jurisdiction: primaryJurisdiction,
    messageRetentionPeriod: primaryRetention,
    deliveryDelay: primaryDelay,
    deliveryPaused: options.deliveryPaused
  });

  const resolvedDlq = resolveDeadLetterQueueSpec(primaryId, primaryName, primaryJurisdiction, options.deadLetterQueue);

  return gen(function* () {
    const queue = yield* Queues.Queue(primaryId, primaryProps);

    if (resolvedDlq === undefined) {
      return {
        queue,
        queueId: queue.queueId,
        queueName: queue.queueName,
        deadLetterQueue: undefined,
        deadLetterQueueId: undefined,
        deadLetterQueueName: undefined
      };
    }

    const deadLetterQueue = yield* Queues.Queue(resolvedDlq.id, resolvedDlq.props);

    return {
      queue,
      queueId: queue.queueId,
      queueName: queue.queueName,
      deadLetterQueue,
      deadLetterQueueId: deadLetterQueue.queueId,
      deadLetterQueueName: deadLetterQueue.queueName
    };
  });
}
