import type { Effect } from 'effect/Effect';
import { isWorkflowLike, Worker, Workflow } from '@alchemy.run/cloudflare';
import type {
  Providers,
  WorkerBindingResource,
  WorkflowJurisdiction,
  WorkflowLimits,
  WorkflowRefProps
} from '@alchemy.run/cloudflare';
import { isPlaceholder } from './access.ts';

/**
 * Default Alchemy logical resource ID for {@link provisionBootstrapWorker}.
 */
export const DEFAULT_BOOTSTRAP_WORKER_ID = 'AppWorker' as const;

/**
 * Default Cloudflare Workers compatibility date for {@link provisionBootstrapWorker}.
 */
export const DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE = '2026-12-17' as const;

/**
 * Default Cloudflare Workers compatibility flags for {@link provisionBootstrapWorker}.
 */
export const DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS: ReadonlyArray<string> = ['nodejs_compat'];

/**
 * Delay in seconds passed to `batch.retryAll({ delaySeconds })` by the bootstrap Worker's `queue()` stub when
 * `hasQueueConsumers` is enabled. Delays redelivery instead of acknowledging unprocessed batches so a brief drift
 * repair or stack update does not silently drop work, while slowing consumption of each Queue consumer's finite
 * `max_retries` budget until `cf deploy --prebuilt --force` restores the real application.
 */
export const BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS = 60 as const;

/**
 * Valid JavaScript identifier pattern for exported `WorkflowEntrypoint` subclass names and Worker `env` binding keys.
 */
const JS_IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Valid Cloudflare Worker script name pattern (1-63 lowercase ASCII alphanumerics, hyphens, or underscores, starting
 * and ending with an alphanumeric character).
 */
const WORKER_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/;

/**
 * Valid Cloudflare Workflow name pattern (1-64 ASCII alphanumerics, hyphens, or underscores, starting with an
 * alphanumeric character or underscore).
 */
const WORKFLOW_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

/**
 * ISO calendar date pattern (`YYYY-MM-DD`) for Cloudflare Workers compatibility dates.
 */
const COMPATIBILITY_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Valid Cloudflare Workers compatibility flag token pattern.
 */
const COMPATIBILITY_FLAG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

/**
 * ECMAScript reserved keywords that cannot be used as exported `WorkflowEntrypoint` class names.
 */
const JS_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield'
]);

/**
 * Declarative Workflow registration entry attached to a bootstrap Worker by {@link provisionBootstrapWorker}.
 */
export interface BootstrapWorkflowDefinition {
  /**
   * Optional Alchemy logical resource ID for the registered `Cloudflare.Workflow` resource. Defaults to `className`.
   * Pass an explicit ID when adopting this helper on an existing stack whose logical ID differs from `className`.
   */
  readonly id?: string;

  /**
   * Exported `WorkflowEntrypoint` subclass name declared by the Worker (for example `'OpmlImportWorkflow'`).
   */
  readonly className: string;

  /**
   * Account-global physical Cloudflare Workflow name matching `exports.workflow({ name })` in `cloudflare.config.ts`
   * (for example `'rss-reader-opml-import'`).
   */
  readonly workflowName: string;

  /**
   * Optional step limits applied to the Workflow on create or update.
   */
  readonly limits?: WorkflowLimits;

  /**
   * Optional native Workflow cron schedules.
   */
  readonly schedules?: ReadonlyArray<string>;

  /**
   * Optional Workflow data jurisdiction (`'eu'`, `'us'`, or `'fedramp'`).
   */
  readonly jurisdiction?: WorkflowJurisdiction;
}

/**
 * Options for {@link buildBootstrapWorkerScript}.
 */
export interface BuildBootstrapWorkerScriptOptions {
  /**
   * Exported `WorkflowEntrypoint` class names to include as minimal stub subclasses in the bootstrap ESM module.
   */
  readonly workflowClassNames?: ReadonlyArray<string>;

  /**
   * Whether to include an `async queue(batch)` handler on the default export that requests delayed redelivery of the
   * entire batch (`batch.retryAll({ delaySeconds: 60 })`) for Workers with Queue consumers. Defaults to `false`, which
   * omits the `queue` handler.
   */
  readonly hasQueueConsumers?: boolean;
}

/**
 * Configuration options for {@link provisionBootstrapWorker}.
 */
export interface ProvisionBootstrapWorkerOptions {
  /**
   * Optional Alchemy logical resource ID for the `Cloudflare.Worker` resource. Defaults to `'AppWorker'`. Pass an
   * explicit ID when adopting this helper on an existing stack so Alchemy updates in place instead of replacing the
   * Worker.
   */
  readonly id?: string;

  /**
   * Physical Cloudflare Worker script name matching `worker.name` in `cloudflare.config.ts` (for example
   * `'rss-reader'`).
   */
  readonly name: string;

  /**
   * Cloudflare Workers compatibility date (`YYYY-MM-DD`). Defaults to `'2026-12-17'`.
   */
  readonly compatibilityDate?: string;

  /**
   * Cloudflare Workers compatibility flags. Defaults to `['nodejs_compat']`.
   */
  readonly compatibilityFlags?: ReadonlyArray<string>;

  /**
   * Stateful Cloudflare resource bindings (D1, R2, Queues, DLQs, AI Gateway, etc.) wired onto the bootstrap Worker's
   * `env` so `alchemy destroy` tears down `Workflows -> Worker -> stateful bindings` in strict reverse dependency
   * order. Declare Workflows in {@link workflows} rather than `bindings`.
   */
  readonly bindings?: Readonly<Record<string, WorkerBindingResource>>;

  /**
   * Locally-hosted Cloudflare Workflows bound onto the bootstrap Worker's `env`, keyed by Worker `env` binding name
   * (for example `{ OPML_IMPORT_WORKFLOW: { className: 'OpmlImportWorkflow', workflowName: 'rss-reader-opml-import' }
   * }`).
   */
  readonly workflows?: Readonly<Record<string, BootstrapWorkflowDefinition>>;

  /**
   * Set to `true` when `cloudflare.config.ts` attaches one or more Queue consumer triggers to this Worker so the
   * bootstrap script exports an `async queue(batch)` handler that calls `batch.retryAll({ delaySeconds: 60 })` instead
   * of acknowledging unprocessed batches. Defaults to `false`, which omits the `queue` handler.
   *
   * Pause Queue delivery before disruptive repairs or stack updates (including upgrading to a package release whose
   * bootstrap stub changed, which itself can trigger a Worker update), restore the application Worker with
   * `cf deploy --prebuilt --force`, verify it, then resume delivery.
   */
  readonly hasQueueConsumers?: boolean;
}

/**
 * Validates and trims an Alchemy logical resource ID.
 */
function normalizeLogicalId(rawId: string, fieldName: string): string {
  const trimmed = rawId.trim();
  if (!trimmed) {
    throw new Error(`Bootstrap worker option \`${fieldName}\` must be a non-empty string.`);
  }
  return trimmed;
}

/**
 * Validates and normalizes a Cloudflare Worker script name.
 */
function normalizeWorkerName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || isPlaceholder(trimmed) || !WORKER_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid bootstrap worker \`name\` "${rawName}". Provide a non-placeholder lowercase Cloudflare Worker script name (1-63 characters: a-z, 0-9, hyphens, underscores).`
    );
  }
  return trimmed;
}

/**
 * Validates and normalizes a Cloudflare Workers compatibility date (`YYYY-MM-DD`).
 */
function normalizeCompatibilityDate(rawDate: string): string {
  const trimmed = rawDate.trim();
  const match = COMPATIBILITY_DATE_PATTERN.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid bootstrap worker \`compatibilityDate\` "${rawDate}". Expected a YYYY-MM-DD calendar date.`
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw new Error(
      `Invalid bootstrap worker \`compatibilityDate\` "${rawDate}". Expected a valid YYYY-MM-DD calendar date.`
    );
  }

  return trimmed;
}

/**
 * Validates, trims, and deduplicates Cloudflare Workers compatibility flags.
 */
function normalizeCompatibilityFlags(rawFlags: ReadonlyArray<string>): Array<string> {
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const rawFlag of rawFlags) {
    const trimmed = rawFlag.trim();
    if (!trimmed || !COMPATIBILITY_FLAG_PATTERN.test(trimmed)) {
      throw new Error(
        `Invalid bootstrap worker \`compatibilityFlags\` entry "${rawFlag}". Provide non-empty flag names without whitespace.`
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/**
 * Validates a Worker `env` binding key name.
 */
function normalizeBindingName(rawBindingName: string): string {
  const trimmed = rawBindingName.trim();
  if (!trimmed || trimmed !== rawBindingName || !JS_IDENTIFIER_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid bootstrap worker binding name "${rawBindingName}". Provide a valid JavaScript identifier (for example "DB" or "STORAGE").`
    );
  }
  return trimmed;
}

/**
 * Validates and normalizes an exported `WorkflowEntrypoint` class name.
 *
 * @param rawClassName - Candidate JavaScript class identifier.
 * @returns Trimmed valid JavaScript identifier.
 * @throws {Error} When `rawClassName` is blank, malformed, or a reserved JavaScript keyword.
 */
function normalizeWorkflowClassName(rawClassName: string): string {
  const trimmed = rawClassName.trim();
  if (!trimmed || !JS_IDENTIFIER_PATTERN.test(trimmed) || JS_RESERVED_WORDS.has(trimmed)) {
    throw new Error(
      `Invalid bootstrap workflow \`className\` "${rawClassName}". Provide a valid non-reserved JavaScript class identifier.`
    );
  }
  return trimmed;
}

/**
 * Validates and normalizes an account-global Cloudflare Workflow name.
 */
function normalizeWorkflowName(rawWorkflowName: string): string {
  const trimmed = rawWorkflowName.trim();
  if (!trimmed || isPlaceholder(trimmed) || !WORKFLOW_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid bootstrap workflow \`workflowName\` "${rawWorkflowName}". Provide a non-placeholder Cloudflare Workflow name (1-64 characters: A-Z, a-z, 0-9, hyphens, underscores).`
    );
  }
  return trimmed;
}

/**
 * Generates a deterministic inline ESM Worker bootstrap script that returns HTTP `503` (`'Bootstrapping'`), exports
 * stub `WorkflowEntrypoint` subclasses for any declared Workflows, and includes an `async queue(batch)` handler calling
 * `batch.retryAll({ delaySeconds: 60 })` when Queue consumers are present (or omits `queue` when disabled).
 *
 * @param options - Optional Workflow class names and Queue consumer flag.
 * @returns Deterministic single-module ESM Worker source string.
 * @throws {Error} When any supplied Workflow `className` is blank, malformed, or a reserved JavaScript keyword.
 */
export function buildBootstrapWorkerScript(options: BuildBootstrapWorkerScriptOptions = {}): string {
  const uniqueClassNames = new Set<string>();
  for (const rawClassName of options.workflowClassNames ?? []) {
    uniqueClassNames.add(normalizeWorkflowClassName(rawClassName));
  }

  const sortedClassNames = [...uniqueClassNames].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const defaultExportBody = options.hasQueueConsumers
    ? `fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: ${BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS} }); }`
    : "fetch() { return new Response('Bootstrapping', { status: 503 }); }";

  const lines: Array<string> = [];
  if (sortedClassNames.length > 0) {
    lines.push("import { WorkflowEntrypoint } from 'cloudflare:workers';");
    for (const className of sortedClassNames) {
      lines.push(`export class ${className} extends WorkflowEntrypoint { async run() {} }`);
    }
  }
  lines.push(`export default { ${defaultExportBody} };`);

  return lines.join('\n');
}

/**
 * Provisions a static throwaway bootstrap `Cloudflare.Worker` (always with `workersDev: false` and no custom `domain`)
 * plus any locally-hosted `Cloudflare.Workflow` registrations in Alchemy, wired to the demo's stateful bindings so a
 * single `alchemy destroy` tears down `Workflows -> Worker -> stateful bindings` in strict reverse dependency order.
 *
 * Immediately supersede the throwaway script during deployment using `cf deploy --prebuilt --force`. Keep inputs static
 * after initial deploy so subsequent `alchemy deploy` runs stay `noop`; changing inputs or upgrading to a package
 * release that modifies the generated bootstrap stub can trigger an Alchemy Worker update that temporarily restores the
 * stub until `cf deploy --prebuilt --force` runs.
 *
 * @param options - Worker logical ID, script name, optional compatibility overrides, stateful `bindings`, `workflows`,
 *   and `hasQueueConsumers` flag.
 * @returns Alchemy Effect yielding the provisioned {@link Worker} resource.
 * @throws {Error} When `id`, `name`, compatibility settings, `bindings`, or `workflows` fail validation.
 */
export function provisionBootstrapWorker(options: ProvisionBootstrapWorkerOptions): Effect<Worker, never, Providers> {
  const logicalId = options.id !== undefined ? normalizeLogicalId(options.id, 'id') : DEFAULT_BOOTSTRAP_WORKER_ID;
  const name = normalizeWorkerName(options.name);
  const compatibilityDate =
    options.compatibilityDate !== undefined
      ? normalizeCompatibilityDate(options.compatibilityDate)
      : DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE;
  const compatibilityFlags =
    options.compatibilityFlags !== undefined
      ? normalizeCompatibilityFlags(options.compatibilityFlags)
      : [...DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS];

  const env: Record<string, WorkerBindingResource> = {};
  let hasEnvEntries = false;

  if (options.bindings !== undefined) {
    for (const [rawBindingName, bindingResource] of Object.entries(options.bindings)) {
      const bindingName = normalizeBindingName(rawBindingName);
      if (isWorkflowLike(bindingResource)) {
        throw new Error(
          `Bootstrap worker binding "${bindingName}" is a Workflow reference. Declare Workflows via \`options.workflows\` so the bootstrap script exports matching \`WorkflowEntrypoint\` stub classes.`
        );
      }
      env[bindingName] = bindingResource;
      hasEnvEntries = true;
    }
  }

  const workflowClassNames: Array<string> = [];
  const seenWorkflowIds = new Set<string>([logicalId]);
  const seenWorkflowNames = new Set<string>();

  if (options.workflows !== undefined) {
    for (const [rawBindingName, workflow] of Object.entries(options.workflows)) {
      const bindingName = normalizeBindingName(rawBindingName);
      if (Object.hasOwn(env, bindingName)) {
        throw new Error(
          `Bootstrap worker workflow binding "${bindingName}" collides with an existing entry in \`bindings\`.`
        );
      }

      const className = normalizeWorkflowClassName(workflow.className);
      const workflowName = normalizeWorkflowName(workflow.workflowName);
      const workflowId = workflow.id !== undefined ? normalizeLogicalId(workflow.id, 'workflows[].id') : className;

      if (seenWorkflowIds.has(workflowId)) {
        throw new Error(
          `Duplicate Alchemy logical resource ID "${workflowId}" in bootstrap worker \`workflows\` (collides with the Worker ID or another Workflow).`
        );
      }
      seenWorkflowIds.add(workflowId);

      if (seenWorkflowNames.has(workflowName)) {
        throw new Error(`Duplicate physical \`workflowName\` "${workflowName}" in bootstrap worker \`workflows\`.`);
      }
      seenWorkflowNames.add(workflowName);

      const workflowProps: WorkflowRefProps = {
        className,
        workflowName
      };
      if (workflow.limits !== undefined) {
        workflowProps.limits = workflow.limits;
      }
      if (workflow.schedules !== undefined) {
        const schedules = workflow.schedules.map((rawSchedule) => {
          const trimmed = rawSchedule.trim();
          if (!trimmed) {
            throw new Error(
              `Invalid bootstrap workflow \`schedules\` entry for "${bindingName}". Provide non-empty cron expressions.`
            );
          }
          return trimmed;
        });
        workflowProps.schedules = schedules;
      }
      if (workflow.jurisdiction !== undefined) {
        workflowProps.jurisdiction = workflow.jurisdiction;
      }

      workflowClassNames.push(className);
      env[bindingName] = Workflow(workflowId, workflowProps);
      hasEnvEntries = true;
    }
  }

  const script = buildBootstrapWorkerScript({
    workflowClassNames,
    hasQueueConsumers: options.hasQueueConsumers ?? false
  });

  if (hasEnvEntries) {
    return Worker(logicalId, {
      name,
      workersDev: false,
      compatibility: {
        date: compatibilityDate,
        flags: compatibilityFlags
      },
      script,
      env
    });
  }

  return Worker(logicalId, {
    name,
    workersDev: false,
    compatibility: {
      date: compatibilityDate,
      flags: compatibilityFlags
    },
    script
  });
}
