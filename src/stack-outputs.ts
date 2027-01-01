import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';

/**
 * Configuration options for {@link createStackOutputsReader}.
 */
export interface CreateStackOutputsReaderOptions<TSchema extends z.ZodType> {
  /**
   * Absolute path to the demo application directory containing `.alchemy/`.
   */
  readonly appDir: string;

  /**
   * Alchemy stack name matching the first argument to `Stack(...)`.
   */
  readonly stackName: string;

  /**
   * Alchemy deployment stage name. Defaults to `'prod'`.
   */
  readonly stage?: string;

  /**
   * Zod schema used to validate the persisted `__stack_output__.json` payload.
   */
  readonly schema: TSchema;

  /**
   * Optional workspace package name (for example `'@example/todo-app'`) included in missing-output remediation guidance.
   */
  readonly packageName?: string;
}

/**
 * Runtime options controlling where and how a stack-output reader loads persisted Alchemy outputs.
 */
export interface ReadStackOutputsOptions {
  /**
   * Optional override path to the Alchemy stack outputs JSON file (primarily for unit tests).
   */
  readonly filePath?: string;

  /**
   * When `true`, missing outputs throw an actionable error instead of returning `undefined` (used during
   * `build:deploy`).
   */
  readonly required?: boolean;
}

/**
 * Function returned by {@link createStackOutputsReader} that reads and validates persisted Alchemy stack outputs.
 */
export type StackOutputsReader<T> = (options?: ReadStackOutputsOptions) => T | undefined;

/**
 * Checks whether a filesystem error corresponds to a missing file (`ENOENT`).
 */
function isFileNotFoundError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/**
 * Creates a Zod-validated reader for persisted Alchemy `localState()` outputs at
 * `.alchemy/state/<stackName>/<stage>/__stack_output__.json`.
 *
 * The returned reader returns `undefined` on `ENOENT` when `required` is `false` so offline builds succeed on a clean
 * checkout, and throws actionable errors when `required` is `true` or when persisted output is invalid JSON or fails
 * schema validation.
 *
 * @param config - Application directory, stack name, optional stage, Zod schema, and optional package name hint.
 * @returns Reusable reader function returning validated outputs or `undefined` when absent and optional.
 */
export function createStackOutputsReader<TSchema extends z.ZodType>(
  config: CreateStackOutputsReaderOptions<TSchema>
): StackOutputsReader<z.infer<TSchema>> {
  const stage = config.stage ?? 'prod';
  const defaultFilePath = path.resolve(
    config.appDir,
    '.alchemy',
    'state',
    config.stackName,
    stage,
    '__stack_output__.json'
  );
  const deployCommand = config.packageName ? `pnpm --filter ${config.packageName} run deploy:infra` : 'deploy:infra';

  return (options: ReadStackOutputsOptions = {}): z.infer<TSchema> | undefined => {
    const filePath = options.filePath ?? defaultFilePath;
    const required = options.required ?? false;

    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      if (isFileNotFoundError(error)) {
        if (required) {
          throw new Error(
            `Missing Alchemy stack outputs at ${filePath}. Run \`${deployCommand}\` before \`build:deploy\`.`,
            { cause: error }
          );
        }
        return undefined;
      }
      throw error;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      throw new Error(`Invalid JSON in Alchemy stack outputs at ${filePath}: ${String(error)}`, { cause: error });
    }

    const result = config.schema.safeParse(parsedJson);
    if (!result.success) {
      const issues = result.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new Error(`Invalid Alchemy stack outputs at ${filePath}: ${issues}`);
    }

    return result.data;
  };
}
