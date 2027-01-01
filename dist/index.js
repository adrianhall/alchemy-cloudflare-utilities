import { AccessConfigError, isPlaceholder, parseEmailDomain, parseIdpDomainEnv, parseIdpList, resolvePrivateAccessConfig } from "./access.js";
import { Access, CloudflareEnvironment, D1, Queues, Worker, Workflow, isWorkflowLike, providers } from "@alchemy.run/cloudflare";
import { deepEqual, isResolved } from "alchemy/Diff";
import { effect } from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { TaggedError } from "effect/Data";
import { fn, gen, succeed, tryPromise } from "effect/Effect";
import { provideMerge } from "effect/Layer";
import { value } from "effect/Redacted";
import { z } from "zod";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import dotenv from "dotenv";
// src/bootstrap-worker.ts
/**
* Default Alchemy logical resource ID for {@link provisionBootstrapWorker}.
*/
const DEFAULT_BOOTSTRAP_WORKER_ID = "AppWorker";
/**
* Default Cloudflare Workers compatibility date for {@link provisionBootstrapWorker}.
*/
const DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE = "2026-12-17";
/**
* Default Cloudflare Workers compatibility flags for {@link provisionBootstrapWorker}.
*/
const DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS = ["nodejs_compat"];
/**
* Delay in seconds passed to `batch.retryAll({ delaySeconds })` by the bootstrap Worker's `queue()` stub when
* `hasQueueConsumers` is enabled. Delays redelivery instead of acknowledging unprocessed batches so a brief drift
* repair or stack update does not silently drop work, while slowing consumption of each Queue consumer's finite
* `max_retries` budget until `cf deploy --prebuilt --force` restores the real application.
*/
const BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS = 60;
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
const JS_RESERVED_WORDS = /* @__PURE__ */ new Set([
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"implements",
	"import",
	"in",
	"instanceof",
	"interface",
	"let",
	"new",
	"null",
	"package",
	"private",
	"protected",
	"public",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield"
]);
/**
* Validates and trims an Alchemy logical resource ID.
*/
function normalizeLogicalId$1(rawId, fieldName) {
	const trimmed = rawId.trim();
	if (!trimmed) throw new Error(`Bootstrap worker option \`${fieldName}\` must be a non-empty string.`);
	return trimmed;
}
/**
* Validates and normalizes a Cloudflare Worker script name.
*/
function normalizeWorkerName(rawName) {
	const trimmed = rawName.trim();
	if (!trimmed || isPlaceholder(trimmed) || !WORKER_NAME_PATTERN.test(trimmed)) throw new Error(`Invalid bootstrap worker \`name\` "${rawName}". Provide a non-placeholder lowercase Cloudflare Worker script name (1-63 characters: a-z, 0-9, hyphens, underscores).`);
	return trimmed;
}
/**
* Validates and normalizes a Cloudflare Workers compatibility date (`YYYY-MM-DD`).
*/
function normalizeCompatibilityDate(rawDate) {
	const trimmed = rawDate.trim();
	const match = COMPATIBILITY_DATE_PATTERN.exec(trimmed);
	if (!match) throw new Error(`Invalid bootstrap worker \`compatibilityDate\` "${rawDate}". Expected a YYYY-MM-DD calendar date.`);
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const parsed = new Date(Date.UTC(year, month - 1, day));
	if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) throw new Error(`Invalid bootstrap worker \`compatibilityDate\` "${rawDate}". Expected a valid YYYY-MM-DD calendar date.`);
	return trimmed;
}
/**
* Validates, trims, and deduplicates Cloudflare Workers compatibility flags.
*/
function normalizeCompatibilityFlags(rawFlags) {
	const seen = /* @__PURE__ */ new Set();
	const normalized = [];
	for (const rawFlag of rawFlags) {
		const trimmed = rawFlag.trim();
		if (!trimmed || !COMPATIBILITY_FLAG_PATTERN.test(trimmed)) throw new Error(`Invalid bootstrap worker \`compatibilityFlags\` entry "${rawFlag}". Provide non-empty flag names without whitespace.`);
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
function normalizeBindingName(rawBindingName) {
	const trimmed = rawBindingName.trim();
	if (!trimmed || trimmed !== rawBindingName || !JS_IDENTIFIER_PATTERN.test(trimmed)) throw new Error(`Invalid bootstrap worker binding name "${rawBindingName}". Provide a valid JavaScript identifier (for example "DB" or "STORAGE").`);
	return trimmed;
}
/**
* Validates and normalizes an exported `WorkflowEntrypoint` class name.
*
* @param rawClassName - Candidate JavaScript class identifier.
* @returns Trimmed valid JavaScript identifier.
* @throws {Error} When `rawClassName` is blank, malformed, or a reserved JavaScript keyword.
*/
function normalizeWorkflowClassName(rawClassName) {
	const trimmed = rawClassName.trim();
	if (!trimmed || !JS_IDENTIFIER_PATTERN.test(trimmed) || JS_RESERVED_WORDS.has(trimmed)) throw new Error(`Invalid bootstrap workflow \`className\` "${rawClassName}". Provide a valid non-reserved JavaScript class identifier.`);
	return trimmed;
}
/**
* Validates and normalizes an account-global Cloudflare Workflow name.
*/
function normalizeWorkflowName(rawWorkflowName) {
	const trimmed = rawWorkflowName.trim();
	if (!trimmed || isPlaceholder(trimmed) || !WORKFLOW_NAME_PATTERN.test(trimmed)) throw new Error(`Invalid bootstrap workflow \`workflowName\` "${rawWorkflowName}". Provide a non-placeholder Cloudflare Workflow name (1-64 characters: A-Z, a-z, 0-9, hyphens, underscores).`);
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
function buildBootstrapWorkerScript(options = {}) {
	const uniqueClassNames = /* @__PURE__ */ new Set();
	for (const rawClassName of options.workflowClassNames ?? []) uniqueClassNames.add(normalizeWorkflowClassName(rawClassName));
	const sortedClassNames = [...uniqueClassNames].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
	const defaultExportBody = options.hasQueueConsumers ? `fetch() { return new Response('Bootstrapping', { status: 503 }); }, async queue(batch) { batch.retryAll({ delaySeconds: 60 }); }` : "fetch() { return new Response('Bootstrapping', { status: 503 }); }";
	const lines = [];
	if (sortedClassNames.length > 0) {
		lines.push("import { WorkflowEntrypoint } from 'cloudflare:workers';");
		for (const className of sortedClassNames) lines.push(`export class ${className} extends WorkflowEntrypoint { async run() {} }`);
	}
	lines.push(`export default { ${defaultExportBody} };`);
	return lines.join("\n");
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
function provisionBootstrapWorker(options) {
	const logicalId = options.id !== void 0 ? normalizeLogicalId$1(options.id, "id") : DEFAULT_BOOTSTRAP_WORKER_ID;
	const name = normalizeWorkerName(options.name);
	const compatibilityDate = options.compatibilityDate !== void 0 ? normalizeCompatibilityDate(options.compatibilityDate) : DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE;
	const compatibilityFlags = options.compatibilityFlags !== void 0 ? normalizeCompatibilityFlags(options.compatibilityFlags) : [...DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS];
	const env = {};
	let hasEnvEntries = false;
	if (options.bindings !== void 0) for (const [rawBindingName, bindingResource] of Object.entries(options.bindings)) {
		const bindingName = normalizeBindingName(rawBindingName);
		if (isWorkflowLike(bindingResource)) throw new Error(`Bootstrap worker binding "${bindingName}" is a Workflow reference. Declare Workflows via \`options.workflows\` so the bootstrap script exports matching \`WorkflowEntrypoint\` stub classes.`);
		env[bindingName] = bindingResource;
		hasEnvEntries = true;
	}
	const workflowClassNames = [];
	const seenWorkflowIds = /* @__PURE__ */ new Set([logicalId]);
	const seenWorkflowNames = /* @__PURE__ */ new Set();
	if (options.workflows !== void 0) for (const [rawBindingName, workflow] of Object.entries(options.workflows)) {
		const bindingName = normalizeBindingName(rawBindingName);
		if (Object.hasOwn(env, bindingName)) throw new Error(`Bootstrap worker workflow binding "${bindingName}" collides with an existing entry in \`bindings\`.`);
		const className = normalizeWorkflowClassName(workflow.className);
		const workflowName = normalizeWorkflowName(workflow.workflowName);
		const workflowId = workflow.id !== void 0 ? normalizeLogicalId$1(workflow.id, "workflows[].id") : className;
		if (seenWorkflowIds.has(workflowId)) throw new Error(`Duplicate Alchemy logical resource ID "${workflowId}" in bootstrap worker \`workflows\` (collides with the Worker ID or another Workflow).`);
		seenWorkflowIds.add(workflowId);
		if (seenWorkflowNames.has(workflowName)) throw new Error(`Duplicate physical \`workflowName\` "${workflowName}" in bootstrap worker \`workflows\`.`);
		seenWorkflowNames.add(workflowName);
		const workflowProps = {
			className,
			workflowName
		};
		if (workflow.limits !== void 0) workflowProps.limits = workflow.limits;
		if (workflow.schedules !== void 0) workflowProps.schedules = workflow.schedules.map((rawSchedule) => {
			const trimmed = rawSchedule.trim();
			if (!trimmed) throw new Error(`Invalid bootstrap workflow \`schedules\` entry for "${bindingName}". Provide non-empty cron expressions.`);
			return trimmed;
		});
		if (workflow.jurisdiction !== void 0) workflowProps.jurisdiction = workflow.jurisdiction;
		workflowClassNames.push(className);
		env[bindingName] = Workflow(workflowId, workflowProps);
		hasEnvEntries = true;
	}
	const script = buildBootstrapWorkerScript({
		workflowClassNames,
		hasQueueConsumers: options.hasQueueConsumers ?? false
	});
	if (hasEnvEntries) return Worker(logicalId, {
		name,
		workersDev: false,
		compatibility: {
			date: compatibilityDate,
			flags: compatibilityFlags
		},
		script,
		env
	});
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
// src/cache-rules.ts
/**
* Cloudflare Rulesets phase name for zone-level Cache Rules.
*/
const CACHE_RULES_PHASE = "http_request_cache_settings";
/**
* Default Cloudflare API base URL used by {@link CacheRuleProvider}.
*/
const DEFAULT_CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";
/**
* Default API paths bypassed from edge caching on demo hostnames.
*/
const DEFAULT_BYPASS_CACHE_PATHS = ["/api", "/api/*"];
/**
* Default public front-door and SPA shell paths marked eligible for edge caching on demo hostnames.
*/
const DEFAULT_CACHE_PATHS = [
	"/",
	"/app",
	"/app/*"
];
/**
* Cloudflare zone ID format (32 hexadecimal characters).
*/
const ZONE_ID_PATTERN = /^[a-f0-9]{32}$/i;
/**
* Safe Cloudflare rule `ref` prefix pattern (alphanumeric, hyphens, underscores).
*/
const RULE_REF_PREFIX_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;
/**
* Safe URL path pattern for Cache Rule expressions (leading `/`, no whitespace, quotes, backslashes, or control chars).
*/
const SAFE_PATH_PATTERN = /^\/[^\s"'\\`<>]*$/;
/**
* Resource constructor for {@link CacheRule}.
*/
const CacheRule = Resource("Demos.Cloudflare.CacheRule")({});
/**
* Tagged error raised when Cloudflare's Rulesets API rejects or fails a {@link CacheRule} lifecycle operation.
*/
var CacheRuleApiError = class extends TaggedError("CacheRuleApiError") {};
const ttlSettingSchema = z.object({
	mode: z.enum([
		"respect_origin",
		"override_origin",
		"bypass_by_default"
	]),
	default: z.number().optional()
});
const actionParametersSchema = z.object({
	cache: z.boolean(),
	edge_ttl: ttlSettingSchema.optional(),
	browser_ttl: ttlSettingSchema.optional()
});
const cloudflareRulesetRuleSchema = z.object({
	id: z.string(),
	ref: z.string().optional(),
	description: z.string().optional(),
	expression: z.string().optional(),
	enabled: z.boolean().optional(),
	action: z.string().optional(),
	action_parameters: actionParametersSchema.optional()
});
const cloudflareRulesetSchema = z.object({
	id: z.string(),
	rules: z.array(cloudflareRulesetRuleSchema).optional()
});
const cloudflareApiErrorItemSchema = z.object({
	code: z.number().optional(),
	message: z.string().optional()
});
const cloudflareApiEnvelopeSchema = z.object({
	success: z.boolean().optional(),
	errors: z.array(cloudflareApiErrorItemSchema).optional(),
	result: z.unknown().optional()
});
/**
* Validates and normalizes a Cloudflare 32-character hexadecimal zone ID.
*
* @param zoneId - Candidate Cloudflare zone identifier.
* @returns Normalized lowercase zone ID.
* @throws {Error} When `zoneId` is blank, a placeholder, or not 32 hex characters.
*/
function validateZoneId(zoneId) {
	const trimmed = zoneId.trim();
	if (!trimmed || isPlaceholder(trimmed) || !ZONE_ID_PATTERN.test(trimmed)) throw new Error("Cache Rule `zoneId` must be a valid 32-character hexadecimal Cloudflare zone ID.");
	return trimmed.toLowerCase();
}
/**
* Validates and normalizes a demo hostname for safe interpolation into a Cloudflare Ruleset Engine expression.
*
* @param rawHostname - Candidate deployment hostname.
* @returns Normalized lowercase hostname.
* @throws {Error} When `rawHostname` is blank, a placeholder, or not a valid bare DNS hostname.
*/
function normalizeCacheRuleHostname(rawHostname) {
	const parsed = parseEmailDomain(rawHostname);
	if (!parsed.ok) throw new Error(`Invalid Cache Rule \`hostname\` "${rawHostname}": ${parsed.reason}`);
	return parsed.domain;
}
/**
* Translates a single validated URL path pattern (exact path or trailing `/*` prefix wildcard) into a Cloudflare
* Ruleset Engine expression clause.
*
* @param rawPath - Path pattern starting with `/`, optionally ending with `/*`.
* @returns Cloudflare expression clause matching `http.request.uri.path`.
* @throws {Error} When `rawPath` is blank, does not start with `/`, or contains invalid wildcards or unsafe characters.
*/
function buildPathClause(rawPath) {
	const trimmed = rawPath.trim();
	if (!trimmed || !SAFE_PATH_PATTERN.test(trimmed)) throw new Error(`Invalid Cache Rule path "${rawPath}". Paths must start with "/" and contain no whitespace, quotes, or backslashes.`);
	for (let i = 0; i < trimmed.length; i += 1) {
		const code = trimmed.codePointAt(i) ?? 0;
		if (code < 32 || code === 127) throw new Error(`Invalid Cache Rule path "${rawPath}". Paths must not contain control characters.`);
	}
	const wildcardIndex = trimmed.indexOf("*");
	if (wildcardIndex !== -1) {
		if (!trimmed.endsWith("/*") || wildcardIndex !== trimmed.length - 1) throw new Error(`Invalid Cache Rule path "${rawPath}". Wildcards are only supported as a trailing "/*" prefix match.`);
		return `starts_with(http.request.uri.path, "${trimmed.slice(0, -1)}")`;
	}
	return `http.request.uri.path eq "${trimmed}"`;
}
/**
* Builds a hostname-scoped Cloudflare Cache Rule filter expression matching the provided exact or trailing-wildcard
* (`/*`) paths.
*
* @param hostname - Deployed demo hostname (for example `'todo-app.example.com'`).
* @param paths - Non-empty list of path patterns (for example `['/api', '/api/*']` or `['/', '/app', '/app/*']`).
* @returns Cloudflare Ruleset Engine filter expression strictly scoped to `http.host eq "<hostname>"`.
* @throws {Error} When `hostname` is invalid, `paths` is empty, or any path pattern is invalid.
*/
function buildCacheRuleExpression(hostname, paths) {
	const normalizedHost = normalizeCacheRuleHostname(hostname);
	if (paths.length === 0) throw new Error("Cache Rule `paths` must be a non-empty array.");
	const uniqueClauses = /* @__PURE__ */ new Set();
	for (const pathPattern of paths) uniqueClauses.add(buildPathClause(pathPattern));
	const clauses = [...uniqueClauses];
	return `http.host eq "${normalizedHost}" and ${clauses.length === 1 ? clauses[0] : `(${clauses.join(" or ")})`}`;
}
/**
* Builds a deterministic, collision-resistant Cloudflare Ruleset rule `ref` for a demo-managed Cache Rule.
*
* @param prefix - Demo resource prefix (for example `'todo-app'`).
* @param kind - Rule role (`'bypass'` or `'cache'`).
* @returns Normalized lowercase rule `ref` string.
* @throws {Error} When `prefix` is blank or contains characters outside `[a-z0-9_-]`.
*/
function buildCacheRuleRef(prefix, kind) {
	const trimmed = prefix.trim().toLowerCase();
	if (!trimmed || !RULE_REF_PREFIX_PATTERN.test(trimmed)) throw new Error(`Invalid Cache Rule \`prefix\` "${prefix}". Provide a non-empty alphanumeric prefix using letters, digits, "-" or "_".`);
	const ref = `demos-${trimmed}-cache-${kind === "bypass" ? "bypass" : "allow"}`;
	if (ref.length > 128) throw new Error(`Cache Rule \`ref\` "${ref}" exceeds Cloudflare's 128-character limit.`);
	return ref;
}
/**
* Parses a Cloudflare JSON envelope defensively using Zod.
*/
function parseEnvelope(raw) {
	const result = cloudflareApiEnvelopeSchema.safeParse(raw);
	return result.success ? result.data : {};
}
/**
* Normalizes a {@link CacheRuleActionParameters} object so undefined optional fields are omitted.
*/
function normalizeActionParameters(raw, fallback) {
	const source = raw ?? fallback;
	const parsed = { cache: source.cache };
	if (source.edge_ttl !== void 0) parsed.edge_ttl = source.edge_ttl;
	if (source.browser_ttl !== void 0) parsed.browser_ttl = source.browser_ttl;
	return parsed;
}
/**
* Extracts a typed {@link CloudflareRulesetResponse} from an API envelope's `result` field.
*/
function parseRulesetResponse(result) {
	const parsed = cloudflareRulesetSchema.safeParse(result);
	return parsed.success ? parsed.data : void 0;
}
/**
* Determines whether a Cloudflare Rulesets API error indicates that the target ruleset or rule does not exist.
*/
function isNotFoundError(status, codes) {
	return status === 404 || codes.includes(10003) || codes.includes(10001);
}
/**
* Determines whether a Cloudflare Rulesets API error indicates an entrypoint ruleset was created concurrently.
*/
function isEntrypointAlreadyExistsError(status, message) {
	return (status === 400 || status === 409) && /already exists|duplicate|phase/i.test(message);
}
/**
* Builds Cloudflare authentication headers from resolved {@link CloudflareEnvironment} credentials.
*/
function buildCloudflareAuthHeaders(getCredentials) {
	return gen(function* () {
		const creds = yield* getCredentials;
		if (creds.type === "apiToken") return { Authorization: `Bearer ${value(creds.apiToken)}` };
		if (creds.type === "oauth") return { Authorization: `Bearer ${value(creds.accessToken)}` };
		return {
			"X-Auth-Key": value(creds.apiKey),
			"X-Auth-Email": value(creds.email)
		};
	});
}
/**
* Serializes async work per `zoneId` inside the process so parallel {@link CacheRule} reconciles/deletes on the same
* shared zone never race against entrypoint creation or Cloudflare ruleset versioning.
*/
function createPerZoneSerializer() {
	const tails = /* @__PURE__ */ new Map();
	return (zoneId, run) => tryPromise({
		try: () => {
			const current = (tails.get(zoneId) ?? Promise.resolve()).then(run);
			const cleanup = current.then(() => void 0, () => void 0).then(() => {
				if (tails.get(zoneId) === cleanup) tails.delete(zoneId);
			});
			tails.set(zoneId, cleanup);
			return current;
		},
		catch: (error) => {
			if (error instanceof CacheRuleApiError) return error;
			return new CacheRuleApiError({ message: `Cloudflare Cache Rules API operation failed: ${error instanceof Error ? error.message : String(error)}` });
		}
	});
}
/**
* Converts a Cloudflare ruleset rule response into {@link CacheRuleAttributes}.
*/
function toCacheRuleAttributes(zoneId, rulesetId, rule, fallbackProps) {
	return {
		ruleId: rule.id,
		rulesetId,
		zoneId,
		ref: rule.ref ?? fallbackProps.ref,
		description: rule.description ?? fallbackProps.description,
		expression: rule.expression ?? fallbackProps.expression,
		enabled: rule.enabled ?? fallbackProps.enabled ?? true,
		actionParameters: normalizeActionParameters(rule.action_parameters, fallbackProps.actionParameters)
	};
}
/**
* Builds the JSON request body for a single `set_cache_settings` rule.
*/
function toRuleRequestBody(props) {
	return {
		ref: props.ref,
		description: props.description,
		expression: props.expression,
		action: "set_cache_settings",
		enabled: props.enabled ?? true,
		action_parameters: props.actionParameters
	};
}
/**
* Finds a rule inside a Cloudflare ruleset response by `ruleId` first, then by `ref`.
*/
function findRuleInRuleset(ruleset, ruleId, ref) {
	const rules = ruleset.rules ?? [];
	if (ruleId !== void 0) {
		const byId = rules.find((rule) => rule.id === ruleId);
		if (byId) return byId;
	}
	return rules.find((rule) => rule.ref === ref);
}
/**
* Creates the Alchemy v2 Provider Layer for {@link CacheRule}, performing shared-zone-safe single-rule CRUD against
* Cloudflare's `http_request_cache_settings` entrypoint ruleset.
*
* Unlike `@alchemy.run/cloudflare`'s `Ruleset.Ruleset` (which replaces the entire phase entrypoint with `PUT`), this
* provider only bootstraps the entrypoint when absent (`POST /rulesets`) and otherwise uses single-rule `POST`,
* `PATCH`, and `DELETE` endpoints so rules owned by other demos or zone operators are never overwritten or deleted.
*
* @param options - Optional HTTP client and API base URL overrides.
* @returns Alchemy provider layer supplying `Provider<CacheRule>`.
*/
function CacheRuleProvider(options = {}) {
	const fetchFn = options.fetch ?? globalThis.fetch;
	const apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_CLOUDFLARE_API_BASE_URL).replace(/\/+$/, "");
	const serializeForZone = createPerZoneSerializer();
	async function cfRequest(authHeaders, method, apiPath, body) {
		const headers = new Headers(authHeaders);
		headers.set("Accept", "application/json");
		const init = {
			method,
			headers
		};
		if (body !== void 0) {
			headers.set("Content-Type", "application/json");
			init.body = JSON.stringify(body);
		}
		const response = await fetchFn(`${apiBaseUrl}${apiPath}`, init);
		let parsed;
		try {
			parsed = parseEnvelope(await response.json());
		} catch {
			parsed = {};
		}
		if (!response.ok || parsed.success === false) {
			const codes = (parsed.errors ?? []).map((err) => err.code).filter((code) => typeof code === "number");
			const errorText = (parsed.errors ?? []).map((err) => err.message).filter((msg) => typeof msg === "string" && msg.length > 0).join("; ");
			const message = errorText ? `Cloudflare Cache Rules API ${method} ${apiPath} failed (HTTP ${response.status}): ${errorText}` : `Cloudflare Cache Rules API ${method} ${apiPath} failed with HTTP ${response.status}.`;
			return {
				ok: false,
				status: response.status,
				codes,
				message
			};
		}
		return {
			ok: true,
			ruleset: parseRulesetResponse(parsed.result)
		};
	}
	return effect(CacheRule, gen(function* () {
		const getCredentials = yield* CloudflareEnvironment;
		const getAuthHeaders = () => buildCloudflareAuthHeaders(getCredentials);
		return {
			stables: ["zoneId"],
			diff: ({ olds, news, output }) => {
				if (!isResolved(news)) return succeed(void 0);
				if (validateZoneId(news.zoneId) !== (output?.zoneId ?? validateZoneId(olds.zoneId))) return succeed({ action: "replace" });
				if (olds.ref !== news.ref || olds.description !== news.description || olds.expression !== news.expression || (olds.enabled ?? true) !== (news.enabled ?? true) || !deepEqual(olds.actionParameters, news.actionParameters)) return succeed({ action: "update" });
				return succeed(void 0);
			},
			read: fn(function* ({ olds, output }) {
				const zoneId = validateZoneId(output?.zoneId ?? olds.zoneId);
				const authHeaders = yield* getAuthHeaders();
				const response = yield* tryPromise({
					try: () => cfRequest(authHeaders, "GET", `/zones/${zoneId}/rulesets/phases/${CACHE_RULES_PHASE}/entrypoint`),
					catch: (error) => new CacheRuleApiError({ message: `Failed to read Cloudflare Cache Rules entrypoint: ${error instanceof Error ? error.message : String(error)}` })
				});
				if (!response.ok) {
					if (isNotFoundError(response.status, response.codes)) return;
					return yield* new CacheRuleApiError({
						message: response.message,
						status: response.status,
						codes: response.codes
					});
				}
				if (!response.ruleset) return;
				const matched = findRuleInRuleset(response.ruleset, output?.ruleId, olds.ref);
				if (!matched) return;
				return toCacheRuleAttributes(zoneId, response.ruleset.id, matched, olds);
			}),
			reconcile: fn(function* ({ news, output }) {
				const zoneId = validateZoneId(news.zoneId);
				const authHeaders = yield* getAuthHeaders();
				const ruleBody = toRuleRequestBody(news);
				return yield* serializeForZone(zoneId, async () => {
					const entrypointPath = `/zones/${zoneId}/rulesets/phases/${CACHE_RULES_PHASE}/entrypoint`;
					let getRes = await cfRequest(authHeaders, "GET", entrypointPath);
					if (!getRes.ok && isNotFoundError(getRes.status, getRes.codes)) {
						const createRes = await cfRequest(authHeaders, "POST", `/zones/${zoneId}/rulesets`, {
							name: "default",
							kind: "zone",
							phase: CACHE_RULES_PHASE,
							rules: [ruleBody]
						});
						if (createRes.ok && createRes.ruleset) {
							const createdRule = findRuleInRuleset(createRes.ruleset, void 0, news.ref) ?? createRes.ruleset.rules?.at(-1);
							if (!createdRule) throw new CacheRuleApiError({ message: `Cloudflare Cache Rules entrypoint created for zone ${zoneId} did not return the created rule.` });
							return toCacheRuleAttributes(zoneId, createRes.ruleset.id, createdRule, news);
						}
						if (!createRes.ok && isEntrypointAlreadyExistsError(createRes.status, createRes.message)) getRes = await cfRequest(authHeaders, "GET", entrypointPath);
						else if (!createRes.ok) throw new CacheRuleApiError({
							message: createRes.message,
							status: createRes.status,
							codes: createRes.codes
						});
					}
					if (!getRes.ok) throw new CacheRuleApiError({
						message: getRes.message,
						status: getRes.status,
						codes: getRes.codes
					});
					const entrypoint = getRes.ruleset;
					if (!entrypoint) throw new CacheRuleApiError({ message: `Cloudflare returned an empty Cache Rules entrypoint response for zone ${zoneId}.` });
					const existingRule = findRuleInRuleset(entrypoint, output?.zoneId === zoneId ? output.ruleId : void 0, news.ref);
					const mutateRes = existingRule ? await cfRequest(authHeaders, "PATCH", `/zones/${zoneId}/rulesets/${entrypoint.id}/rules/${existingRule.id}`, ruleBody) : await cfRequest(authHeaders, "POST", `/zones/${zoneId}/rulesets/${entrypoint.id}/rules`, ruleBody);
					if (!mutateRes.ok) throw new CacheRuleApiError({
						message: mutateRes.message,
						status: mutateRes.status,
						codes: mutateRes.codes
					});
					const updatedRuleset = mutateRes.ruleset;
					const savedRule = updatedRuleset ? findRuleInRuleset(updatedRuleset, existingRule?.id, news.ref) ?? updatedRuleset.rules?.at(-1) : void 0;
					if (!updatedRuleset || !savedRule) throw new CacheRuleApiError({ message: `Cloudflare Cache Rules mutation for zone ${zoneId} did not return the saved rule.` });
					return toCacheRuleAttributes(zoneId, updatedRuleset.id, savedRule, news);
				});
			}),
			delete: fn(function* ({ output }) {
				const zoneId = validateZoneId(output.zoneId);
				const authHeaders = yield* getAuthHeaders();
				yield* serializeForZone(zoneId, async () => {
					const deleteRes = await cfRequest(authHeaders, "DELETE", `/zones/${zoneId}/rulesets/${output.rulesetId}/rules/${output.ruleId}`);
					if (!deleteRes.ok && !isNotFoundError(deleteRes.status, deleteRes.codes)) throw new CacheRuleApiError({
						message: deleteRes.message,
						status: deleteRes.status,
						codes: deleteRes.codes
					});
				});
			})
		};
	}));
}
/**
* Composes `@alchemy.run/cloudflare`'s `providers()` with {@link CacheRuleProvider} so demo `Stack` definitions can
* provision D1, Access, and shared-zone-safe Cloudflare Cache Rules in a single stack.
*
* @param options - Optional {@link CacheRuleProviderOptions} overrides.
* @returns Combined Alchemy provider Layer ready for `Stack(name, { providers: cloudflareProviders(), state }, ...)`.
*/
function cloudflareProviders(options) {
	return provideMerge(CacheRuleProvider(options), providers());
}
/**
* Validates an edge or browser TTL setting against Cloudflare Rulesets API constraints.
*/
function validateTtlSetting(setting, fieldName) {
	if (setting.mode === "override_origin") {
		if (setting.default === void 0 || !Number.isInteger(setting.default) || setting.default <= 0) throw new Error(`Cache Rule \`${fieldName}\` with mode "override_origin" requires a positive integer \`default\` TTL in seconds.`);
		return {
			mode: "override_origin",
			default: setting.default
		};
	}
	if (setting.default !== void 0) throw new Error(`Cache Rule \`${fieldName}\` with mode "${setting.mode}" must not set \`default\` (only "override_origin" accepts \`default\`).`);
	return { mode: setting.mode };
}
/**
* Checks whether two validated Cache Rule path patterns overlap (either exact match or prefix wildcard match).
*/
function pathsOverlap(a, b) {
	if (a === b) return true;
	if (a.endsWith("/*")) {
		const prefix = a.slice(0, -1);
		if ((b.endsWith("/*") ? b.slice(0, -1) : b).startsWith(prefix)) return true;
	}
	if (b.endsWith("/*")) {
		const prefix = b.slice(0, -1);
		if ((a.endsWith("/*") ? a.slice(0, -1) : a).startsWith(prefix)) return true;
	}
	return false;
}
/**
* Validates that `bypassPaths` and `cachePaths` do not overlap, preventing rule-order ambiguity under Cloudflare's
* last-matching-rule semantics.
*/
function assertDisjointPaths(bypassPaths, cachePaths) {
	for (const rawBypass of bypassPaths) {
		const bypass = rawBypass.trim();
		for (const rawCache of cachePaths) {
			const cache = rawCache.trim();
			if (pathsOverlap(bypass, cache)) throw new Error(`Cache Rule \`bypassPaths\` ("${bypass}") and \`cachePaths\` ("${cache}") must not overlap.`);
		}
	}
}
/**
* Provisions a pair of shared-zone-safe Cloudflare Cache Rules (`http_request_cache_settings` phase) strictly scoped to
* the deployed demo hostname:
*
* 1. `<prefix>-cache-bypass-rule`: bypasses edge caching (`cache: false`) for `/api` and `/api/*`.
* 2. `<prefix>-cache-allow-rule`: marks `/`, `/app`, and `/app/*` eligible for cache (`cache: true`) while defaulting to
*    `edge_ttl: { mode: 'bypass_by_default' }` and `browser_ttl: { mode: 'respect_origin' }` so Cloudflare Access
*    redirects, `Set-Cookie`, and `Cache-Control: no-store` responses are never cached across sessions.
*
* @param options - Prefix, display name, hostname, zone ID, and optional path/TTL/ID overrides.
* @returns Alchemy Effect yielding `{ bypassRule, cacheRule, rulesetId, bypassRuleId, cacheRuleId }`.
* @throws {Error} When inputs are invalid, TTL settings are malformed, or bypass and cache paths overlap.
*/
function provisionCacheRules(options) {
	const prefix = options.prefix.trim();
	const appName = options.name.trim();
	if (!appName) throw new Error("Cache Rule option `name` must be a non-empty string.");
	const zoneId = validateZoneId(options.zoneId);
	const bypassRef = buildCacheRuleRef(prefix, "bypass");
	const cacheRef = buildCacheRuleRef(prefix, "cache");
	const bypassPaths = options.bypassPaths ?? DEFAULT_BYPASS_CACHE_PATHS;
	const cachePaths = options.cachePaths ?? DEFAULT_CACHE_PATHS;
	const bypassExpression = buildCacheRuleExpression(options.hostname, bypassPaths);
	const cacheExpression = buildCacheRuleExpression(options.hostname, cachePaths);
	assertDisjointPaths(bypassPaths, cachePaths);
	const edgeTtl = validateTtlSetting(options.edgeTtl ?? { mode: "bypass_by_default" }, "edgeTtl");
	const browserTtl = validateTtlSetting(options.browserTtl ?? { mode: "respect_origin" }, "browserTtl");
	const bypassLogicalId = options.ids?.bypass ?? `${prefix}-cache-bypass-rule`;
	const cacheLogicalId = options.ids?.cache ?? `${prefix}-cache-allow-rule`;
	return gen(function* () {
		const bypassRule = yield* CacheRule(bypassLogicalId, {
			zoneId,
			ref: bypassRef,
			description: `${appName}: Bypass cache for API`,
			expression: bypassExpression,
			enabled: true,
			actionParameters: { cache: false }
		});
		const cacheRule = yield* CacheRule(cacheLogicalId, {
			zoneId,
			ref: cacheRef,
			description: `${appName}: Cache front door and app shell`,
			expression: cacheExpression,
			enabled: true,
			actionParameters: {
				cache: true,
				edge_ttl: edgeTtl,
				browser_ttl: browserTtl
			}
		});
		return {
			bypassRule,
			cacheRule,
			rulesetId: cacheRule.rulesetId,
			bypassRuleId: bypassRule.ruleId,
			cacheRuleId: cacheRule.ruleId
		};
	});
}
// src/env.ts
/**
* RFC 1035 DNS label validation pattern for Cloudflare Worker subdomain segments.
*/
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
* Cloudflare zone IDs are 32 lowercase/uppercase hexadecimal characters.
*/
const CLOUDFLARE_ZONE_ID_PATTERN = /^[a-f0-9]{32}$/i;
/**
* Walks upward from `startDir` returning the first ancestor directory containing `marker`, or `undefined` if none is
* found before reaching the filesystem root.
*/
function findNearestAncestorWith(startDir, marker) {
	let current = path.resolve(startDir);
	for (;;) {
		if (existsSync(path.join(current, marker))) return current;
		const parent = path.dirname(current);
		if (parent === current) return;
		current = parent;
	}
}
/**
* Locates the repository-root `.env` file starting from `fromDir` and loads it quietly via `dotenv`.
*
* Searches upward for `pnpm-workspace.yaml`, then `.git`, then an ancestor `.env`. Missing `.env` files are treated as
* a quiet no-op so clean checkouts and CI environments using injected variables continue to work.
*
* @param fromDir - Starting directory (typically `import.meta.dirname`) inside the repository.
* @param options - Optional target environment map and override flag.
* @returns Resolved `.env` path and whether a file was loaded.
*/
function loadRepoRootEnv(fromDir, options = {}) {
	const rootDir = findNearestAncestorWith(fromDir, "pnpm-workspace.yaml") ?? findNearestAncestorWith(fromDir, ".git") ?? findNearestAncestorWith(fromDir, ".env");
	if (!rootDir) return {
		envPath: void 0,
		loaded: false
	};
	const envPath = path.join(rootDir, ".env");
	if (!existsSync(envPath)) return {
		envPath,
		loaded: false
	};
	const dotenvOptions = {
		path: envPath,
		quiet: true,
		override: options.override ?? false
	};
	if (options.processEnv) dotenvOptions.processEnv = options.processEnv;
	const result = dotenv.config(dotenvOptions);
	if (result.error) throw result.error;
	return {
		envPath,
		loaded: true
	};
}
/**
* Validates `workerName` and `CLOUDFLARE_DOMAIN`, returning the deployed `<workerName>.<CLOUDFLARE_DOMAIN>` hostname.
*
* Fails closed when `workerName` is blank, a placeholder, or not a valid DNS label sequence, or when
* `CLOUDFLARE_DOMAIN` is missing, blank, a placeholder, or not a valid bare domain.
*
* @param workerName - Cloudflare Worker name (or dot-separated subdomain prefix) prepended to `CLOUDFLARE_DOMAIN`.
* @param env - Environment variable map containing `CLOUDFLARE_DOMAIN`. Defaults to `process.env`.
* @returns Normalized lowercase deployment hostname.
* @throws {Error} When `workerName` or `CLOUDFLARE_DOMAIN` is missing, a placeholder, or invalid.
*/
function resolveAppHostname(workerName, env = process.env) {
	const normalizedWorker = workerName.trim().toLowerCase();
	if (!normalizedWorker || isPlaceholder(normalizedWorker)) throw new Error(`Invalid worker name "${workerName}". Provide a non-empty DNS-safe Worker name.`);
	const workerLabels = normalizedWorker.split(".");
	if (normalizedWorker.startsWith(".") || normalizedWorker.endsWith(".") || normalizedWorker.includes("..") || workerLabels.some((label) => !DNS_LABEL_PATTERN.test(label))) throw new Error(`Invalid worker name "${workerName}". Worker name must contain valid DNS labels.`);
	const parsedDomain = parseEmailDomain(env.CLOUDFLARE_DOMAIN);
	if (!parsedDomain.ok) throw new Error(`CLOUDFLARE_DOMAIN is missing or invalid (${parsedDomain.reason}) Run \`pnpm run setup\` before deploying.`);
	const hostname = `${normalizedWorker}.${parsedDomain.domain}`;
	if (hostname.length > 253) throw new Error(`Resolved hostname "${hostname}" exceeds the 253-character DNS limit.`);
	return hostname;
}
/**
* Validates and normalizes `CLOUDFLARE_ZONE_ID` from the provided environment map.
*
* Fails closed when `CLOUDFLARE_ZONE_ID` is missing, blank, a placeholder, or not a valid 32-character hexadecimal
* Cloudflare zone identifier.
*
* @param env - Environment variable map containing `CLOUDFLARE_ZONE_ID`. Defaults to `process.env`.
* @returns Normalized lowercase 32-character hexadecimal Cloudflare zone ID.
* @throws {Error} When `CLOUDFLARE_ZONE_ID` is missing, a placeholder, or invalid.
*/
function resolveCloudflareZoneId(env = process.env) {
	const raw = env.CLOUDFLARE_ZONE_ID?.trim();
	if (!raw || isPlaceholder(raw) || !CLOUDFLARE_ZONE_ID_PATTERN.test(raw)) throw new Error("CLOUDFLARE_ZONE_ID is missing or invalid (expected a 32-character hexadecimal Cloudflare zone ID). Run `pnpm run setup` before deploying.");
	return raw.toLowerCase();
}
// src/queues.ts
/**
* Default Alchemy logical resource ID for the primary queue provisioned by {@link provisionQueue}.
*/
const DEFAULT_QUEUE_ID = "AppQueue";
/**
* Suffix appended to the primary queue's Alchemy logical resource ID to derive the default dead-letter queue logical
* ID (for example `'AppQueue'` -> `'AppQueueDlq'`).
*/
const DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX = "Dlq";
/**
* Suffix appended to the primary queue's physical Cloudflare name to derive the default dead-letter queue name (for
* example `'my-demo-jobs'` -> `'my-demo-jobs-dlq'`).
*/
const DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX = "-dlq";
/**
* Minimum allowed Cloudflare Queues message retention period in seconds (1 minute).
*/
const MIN_QUEUE_MESSAGE_RETENTION_SECONDS = 60;
/**
* Maximum allowed Cloudflare Queues message retention period in seconds (14 days; Workers Free plans cap retention at
* 24 hours / `86400` seconds).
*/
const MAX_QUEUE_MESSAGE_RETENTION_SECONDS = 1209600;
/**
* Minimum allowed Cloudflare Queues delivery delay in seconds.
*/
const MIN_QUEUE_DELIVERY_DELAY_SECONDS = 0;
/**
* Maximum allowed Cloudflare Queues delivery delay in seconds (24 hours).
*/
const MAX_QUEUE_DELIVERY_DELAY_SECONDS = 86400;
/**
* Valid Cloudflare Queue name pattern: 1-63 lowercase ASCII letters, digits, or hyphens, starting and ending with a
* letter or digit.
*/
const QUEUE_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/**
* Supported Cloudflare Queues data jurisdictions.
*/
const VALID_QUEUE_JURISDICTIONS = /* @__PURE__ */ new Set([
	"eu",
	"us",
	"fedramp"
]);
/**
* Validates and trims an Alchemy logical resource ID.
*/
function normalizeLogicalId(rawId, fieldName) {
	const trimmed = rawId.trim();
	if (!trimmed) throw new Error(`Queue option \`${fieldName}\` must be a non-empty string.`);
	return trimmed;
}
/**
* Validates and normalizes a physical Cloudflare Queue name.
*/
function normalizeQueueName(rawName, fieldName) {
	const trimmed = rawName.trim();
	if (!trimmed || isPlaceholder(trimmed) || !QUEUE_NAME_PATTERN.test(trimmed)) throw new Error(`Invalid queue \`${fieldName}\` "${rawName}". Provide a non-placeholder lowercase Cloudflare Queue name (1-63 characters: a-z, 0-9, hyphens; must start and end with a letter or digit).`);
	return trimmed;
}
/**
* Validates a Cloudflare Queues jurisdiction value.
*/
function validateJurisdiction(jurisdiction, fieldName) {
	if (jurisdiction === void 0) return;
	if (!VALID_QUEUE_JURISDICTIONS.has(jurisdiction)) throw new Error(`Invalid queue \`${fieldName}\` "${String(jurisdiction)}". Expected one of: 'eu', 'us', or 'fedramp'.`);
	return jurisdiction;
}
/**
* Validates a Cloudflare Queues `messageRetentionPeriod` value in seconds.
*/
function validateMessageRetentionPeriod(value, fieldName) {
	if (value === void 0) return;
	if (!Number.isInteger(value) || value < 60 || value > 1209600) throw new Error(`Invalid queue \`${fieldName}\` (${String(value)}). Expected an integer between 60 and ${MAX_QUEUE_MESSAGE_RETENTION_SECONDS} seconds.`);
	return value;
}
/**
* Validates a Cloudflare Queues `deliveryDelay` value in seconds.
*/
function validateDeliveryDelay(value, fieldName) {
	if (value === void 0) return;
	if (!Number.isInteger(value) || value < 0 || value > 86400) throw new Error(`Invalid queue \`${fieldName}\` (${String(value)}). Expected an integer between 0 and ${MAX_QUEUE_DELIVERY_DELAY_SECONDS} seconds.`);
	return value;
}
/**
* Builds Alchemy `Queues.QueueProps` while omitting unset optional properties so adopted queues keep existing
* Cloudflare settings.
*/
function buildQueueProps(settings) {
	const props = { name: settings.name };
	if (settings.jurisdiction !== void 0) props.jurisdiction = settings.jurisdiction;
	if (settings.messageRetentionPeriod !== void 0) props.messageRetentionPeriod = settings.messageRetentionPeriod;
	if (settings.deliveryDelay !== void 0) props.deliveryDelay = settings.deliveryDelay;
	if (settings.deliveryPaused !== void 0) props.deliveryPaused = settings.deliveryPaused;
	return props;
}
/**
* Resolves and validates optional dead-letter queue configuration against the primary queue specification.
*/
function resolveDeadLetterQueueSpec(primaryId, primaryName, primaryJurisdiction, deadLetterQueue) {
	if (deadLetterQueue === void 0 || deadLetterQueue === false) return;
	const dlqOptions = deadLetterQueue === true ? {} : deadLetterQueue;
	const dlqId = dlqOptions.id !== void 0 ? normalizeLogicalId(dlqOptions.id, "deadLetterQueue.id") : `${primaryId}Dlq`;
	if (dlqId === primaryId) throw new Error(`Dead-letter queue logical ID "${dlqId}" collides with primary queue logical ID "${primaryId}". Choose distinct logical IDs.`);
	let dlqName;
	if (dlqOptions.name !== void 0) dlqName = normalizeQueueName(dlqOptions.name, "deadLetterQueue.name");
	else {
		const defaultDlqName = `${primaryName}${DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX}`;
		if (!QUEUE_NAME_PATTERN.test(defaultDlqName)) throw new Error(`Default dead-letter queue name "${defaultDlqName}" exceeds Cloudflare's 63-character queue name limit. Shorten \`name\` or pass an explicit \`deadLetterQueue.name\`.`);
		dlqName = defaultDlqName;
	}
	if (dlqName === primaryName) throw new Error(`Dead-letter queue physical name "${dlqName}" collides with primary queue name "${primaryName}". Choose distinct queue names.`);
	const explicitDlqJurisdiction = validateJurisdiction(dlqOptions.jurisdiction, "deadLetterQueue.jurisdiction");
	if (explicitDlqJurisdiction !== void 0 && explicitDlqJurisdiction !== primaryJurisdiction) throw new Error(`Dead-letter queue \`deadLetterQueue.jurisdiction\` ("${explicitDlqJurisdiction}") must match primary queue \`jurisdiction\` (${primaryJurisdiction ? `"${primaryJurisdiction}"` : "global / unset"}).`);
	const dlqJurisdiction = explicitDlqJurisdiction ?? primaryJurisdiction;
	const dlqRetention = validateMessageRetentionPeriod(dlqOptions.messageRetentionPeriod, "deadLetterQueue.messageRetentionPeriod");
	const dlqDelay = validateDeliveryDelay(dlqOptions.deliveryDelay, "deadLetterQueue.deliveryDelay");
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
function provisionQueue(options) {
	const primaryId = options.id !== void 0 ? normalizeLogicalId(options.id, "id") : DEFAULT_QUEUE_ID;
	const primaryName = normalizeQueueName(options.name, "name");
	const primaryJurisdiction = validateJurisdiction(options.jurisdiction, "jurisdiction");
	const primaryProps = buildQueueProps({
		name: primaryName,
		jurisdiction: primaryJurisdiction,
		messageRetentionPeriod: validateMessageRetentionPeriod(options.messageRetentionPeriod, "messageRetentionPeriod"),
		deliveryDelay: validateDeliveryDelay(options.deliveryDelay, "deliveryDelay"),
		deliveryPaused: options.deliveryPaused
	});
	const resolvedDlq = resolveDeadLetterQueueSpec(primaryId, primaryName, primaryJurisdiction, options.deadLetterQueue);
	return gen(function* () {
		const queue = yield* Queues.Queue(primaryId, primaryProps);
		if (resolvedDlq === void 0) return {
			queue,
			queueId: queue.queueId,
			queueName: queue.queueName,
			deadLetterQueue: void 0,
			deadLetterQueueId: void 0,
			deadLetterQueueName: void 0
		};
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
// src/resources.ts
/**
* Validates and trims a required non-empty string option.
*
* @param value - Candidate string value.
* @param fieldName - Option field name included in error messages.
* @returns Trimmed non-empty string.
* @throws {Error} When `value` is blank.
*/
function requireNonEmpty(value, fieldName) {
	const trimmed = value.trim();
	if (!trimmed) throw new Error(`Access option \`${fieldName}\` must be a non-empty string.`);
	return trimmed;
}
/**
* Resolves a hostname and optional path list into Cloudflare Access `domain` and `destinations` values.
*
* @param rawHostname - Deployed hostname.
* @param paths - Optional list of path patterns on `rawHostname`.
* @returns Resolved `domain` and optional `destinations` array.
* @throws {Error} When `rawHostname` is blank, `paths` is empty, or any path entry is blank.
*/
function resolveAccessTargets(rawHostname, paths) {
	const hostname = requireNonEmpty(rawHostname, "hostname").replace(/\/+$/, "");
	if (!hostname) throw new Error("Access option `hostname` must be a non-empty hostname.");
	if (paths === void 0) return { domain: hostname };
	if (paths.length === 0) throw new Error("Access option `paths` must be a non-empty array when provided.");
	const uniqueUris = /* @__PURE__ */ new Set();
	for (const rawPath of paths) {
		const trimmed = rawPath.trim();
		if (!trimmed) throw new Error("Access path fragments must be non-empty strings.");
		const uri = trimmed === "/" ? hostname : `${hostname}${trimmed.startsWith("/") ? trimmed : `/${trimmed}`}`;
		uniqueUris.add(uri);
	}
	const uris = [...uniqueUris];
	const primaryDomain = uris[0];
	if (!primaryDomain) throw new Error("Access option `paths` must contain at least one path.");
	return {
		domain: primaryDomain,
		destinations: uris.map((uri) => ({
			type: "public",
			uri
		}))
	};
}
/**
* Validates and normalizes `allowedIdps`, `policyInclude`, and `autoRedirectToIdentity` for private Access.
*
* @param options - Private Access configuration options.
* @returns Normalized IdP list, policy include rules, and auto-redirect flag.
* @throws {AccessConfigError} When `allowedIdps` is empty/invalid or `emailDomain` is malformed.
*/
function resolvePrivateAccessInput(options) {
	if (options.accessConfig !== void 0) return {
		allowedIdps: normalizeAllowedIdps(options.accessConfig.allowedIdps),
		policyInclude: options.accessConfig.policyInclude,
		autoRedirectToIdentity: options.autoRedirectToIdentity ?? options.accessConfig.autoRedirectToIdentity
	};
	const normalizedIdps = normalizeAllowedIdps(options.allowedIdps);
	let policyInclude;
	if (options.emailDomain === null) policyInclude = ["everyone"];
	else {
		const parsedDomain = parseEmailDomain(options.emailDomain);
		if (!parsedDomain.ok) throw new AccessConfigError(`Invalid private Access \`emailDomain\`: ${parsedDomain.reason}`);
		policyInclude = [{ emailDomain: { domain: parsedDomain.domain } }];
	}
	return {
		allowedIdps: normalizedIdps,
		policyInclude,
		autoRedirectToIdentity: options.autoRedirectToIdentity ?? normalizedIdps.length === 1
	};
}
/**
* Validates, trims, and deduplicates an array of Cloudflare Access identity provider UUIDs.
*
* @param rawIdps - Candidate list of identity provider IDs.
* @returns Non-empty deduplicated array of validated identity provider IDs.
* @throws {AccessConfigError} When the list is empty or contains blank or placeholder values.
*/
function normalizeAllowedIdps(rawIdps) {
	if (rawIdps.length === 0) throw new AccessConfigError("provisionPrivateAccess requires at least one approved identity provider ID.");
	const seen = /* @__PURE__ */ new Set();
	const normalized = [];
	for (const rawIdp of rawIdps) {
		const trimmed = rawIdp.trim();
		if (!trimmed) throw new AccessConfigError("provisionPrivateAccess `allowedIdps` entries must be non-empty strings.");
		if (isPlaceholder(trimmed)) throw new AccessConfigError(`provisionPrivateAccess \`allowedIdps\` contains a placeholder value: "${trimmed}".`);
		if (!seen.has(trimmed)) {
			seen.add(trimmed);
			normalized.push(trimmed);
		}
	}
	return normalized;
}
/**
* Provisions a Cloudflare D1 database in Alchemy with `readReplication: { mode: 'disabled' }` by default and optional
* declarative SQL migrations.
*
* @param options - Logical ID, database name, optional migrations, and D1 resource overrides.
* @returns Alchemy Effect yielding the provisioned {@link D1.Database} resource.
*/
function provisionD1(options) {
	const logicalId = options.id ?? "AppDb";
	const props = {
		name: options.name,
		readReplication: options.readReplication ?? { mode: "disabled" }
	};
	if (options.migrations !== void 0) props.migrations = options.migrations;
	if (options.primaryLocationHint !== void 0) props.primaryLocationHint = options.primaryLocationHint;
	if (options.jurisdiction !== void 0) props.jurisdiction = options.jurisdiction;
	if (options.importFiles !== void 0) props.importFiles = options.importFiles;
	if (options.clone !== void 0) props.clone = options.clone;
	return D1.Database(logicalId, props);
}
/**
* Provisions a public (`bypass`) Cloudflare Access policy and self-hosted application pair in Alchemy.
*
* Creates two Alchemy resources named `<prefix>-policy` (`Cloudflare.Access.Policy` with `decision: 'bypass'` and
* `include: ['everyone']`) and `<prefix>-application` (`Cloudflare.Access.Application` referencing the policy,
* defaulting `appLauncherVisible` to `false`), unless explicit logical IDs are supplied via `options.ids`.
*
* @param options - Prefix, display name, hostname, optional public paths, and optional logical ID overrides.
* @returns Alchemy Effect yielding `{ application, policy, applicationId, audience, policyId }`.
* @throws {Error} When `prefix`, `name`, or `hostname` is blank, or when `paths` is empty or contains blank entries.
*/
function provisionPublicAccess(options) {
	const prefix = requireNonEmpty(options.prefix, "prefix");
	const appName = requireNonEmpty(options.name, "name");
	const targets = resolveAccessTargets(options.hostname, options.paths);
	const policyId = options.ids?.policy ?? `${prefix}-policy`;
	const applicationId = options.ids?.application ?? `${prefix}-application`;
	const policyName = options.policyName ? requireNonEmpty(options.policyName, "policyName") : `${appName} Bypass`;
	const appLauncherVisible = options.appLauncherVisible ?? false;
	return gen(function* () {
		const policy = yield* Access.Policy(policyId, {
			name: policyName,
			decision: "bypass",
			include: ["everyone"]
		});
		const applicationProps = {
			name: appName,
			type: "self_hosted",
			domain: targets.domain,
			appLauncherVisible,
			policies: [policy]
		};
		if (targets.destinations !== void 0) applicationProps.destinations = targets.destinations;
		const application = yield* Access.Application(applicationId, applicationProps);
		return {
			application,
			policy,
			applicationId: application.applicationId,
			audience: application.aud,
			policyId: policy.policyId
		};
	});
}
/**
* Provisions a private (`allow`) Cloudflare Access policy and self-hosted application pair in Alchemy.
*
* Creates two Alchemy resources named `<prefix>-policy` (`Cloudflare.Access.Policy` with `decision: 'allow'`) and
* `<prefix>-application` (`Cloudflare.Access.Application` with hardened session cookie attributes
* `httpOnlyCookieAttribute: true`, `sameSiteCookieAttribute: 'lax'`, validated `allowedIdps`, `autoRedirectToIdentity`,
* and bounded `sessionDuration`), unless explicit logical IDs are supplied via `options.ids`.
*
* @param options - Prefix, display name, hostname, optional protected paths, identity/domain configuration (either
*   `accessConfig` or explicit `allowedIdps` + `emailDomain`), and optional overrides.
* @returns Alchemy Effect yielding `{ application, policy, applicationId, audience, policyId }`.
* @throws {AccessConfigError} When `allowedIdps` is empty/invalid or `emailDomain` fails validation.
* @throws {Error} When `prefix`, `name`, or `hostname` is blank, or when `paths` is empty or contains blank entries.
*/
function provisionPrivateAccess(options) {
	const prefix = requireNonEmpty(options.prefix, "prefix");
	const appName = requireNonEmpty(options.name, "name");
	const targets = resolveAccessTargets(options.hostname, options.paths);
	const accessInput = resolvePrivateAccessInput(options);
	const policyId = options.ids?.policy ?? `${prefix}-policy`;
	const applicationId = options.ids?.application ?? `${prefix}-application`;
	const policyName = options.policyName ? requireNonEmpty(options.policyName, "policyName") : `${appName} Authorized Users`;
	const sessionDuration = options.sessionDuration ?? "8h";
	const appLauncherVisible = options.appLauncherVisible ?? true;
	return gen(function* () {
		const policy = yield* Access.Policy(policyId, {
			name: policyName,
			decision: "allow",
			include: [...accessInput.policyInclude],
			sessionDuration
		});
		const applicationProps = {
			name: appName,
			type: "self_hosted",
			domain: targets.domain,
			allowedIdps: [...accessInput.allowedIdps],
			autoRedirectToIdentity: accessInput.autoRedirectToIdentity,
			httpOnlyCookieAttribute: true,
			sameSiteCookieAttribute: "lax",
			sessionDuration,
			appLauncherVisible,
			policies: [policy]
		};
		if (targets.destinations !== void 0) applicationProps.destinations = targets.destinations;
		const application = yield* Access.Application(applicationId, applicationProps);
		return {
			application,
			policy,
			applicationId: application.applicationId,
			audience: application.aud,
			policyId: policy.policyId
		};
	});
}
// src/stack-outputs.ts
/**
* Checks whether a filesystem error corresponds to a missing file (`ENOENT`).
*/
function isFileNotFoundError(error) {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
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
function createStackOutputsReader(config) {
	const stage = config.stage ?? "prod";
	const defaultFilePath = path.resolve(config.appDir, ".alchemy", "state", config.stackName, stage, "__stack_output__.json");
	const deployCommand = config.packageName ? `pnpm --filter ${config.packageName} run deploy:infra` : "deploy:infra";
	return (options = {}) => {
		const filePath = options.filePath ?? defaultFilePath;
		const required = options.required ?? false;
		let raw;
		try {
			raw = readFileSync(filePath, "utf8");
		} catch (error) {
			if (isFileNotFoundError(error)) {
				if (required) throw new Error(`Missing Alchemy stack outputs at ${filePath}. Run \`${deployCommand}\` before \`build:deploy\`.`, { cause: error });
				return;
			}
			throw error;
		}
		let parsedJson;
		try {
			parsedJson = JSON.parse(raw);
		} catch (error) {
			throw new Error(`Invalid JSON in Alchemy stack outputs at ${filePath}: ${String(error)}`, { cause: error });
		}
		const result = config.schema.safeParse(parsedJson);
		if (!result.success) {
			const issues = result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
			throw new Error(`Invalid Alchemy stack outputs at ${filePath}: ${issues}`);
		}
		return result.data;
	};
}
export { AccessConfigError, BOOTSTRAP_QUEUE_RETRY_DELAY_SECONDS, CACHE_RULES_PHASE, CacheRule, CacheRuleApiError, CacheRuleProvider, DEFAULT_BOOTSTRAP_COMPATIBILITY_DATE, DEFAULT_BOOTSTRAP_COMPATIBILITY_FLAGS, DEFAULT_BOOTSTRAP_WORKER_ID, DEFAULT_BYPASS_CACHE_PATHS, DEFAULT_CACHE_PATHS, DEFAULT_DEAD_LETTER_QUEUE_ID_SUFFIX, DEFAULT_DEAD_LETTER_QUEUE_NAME_SUFFIX, DEFAULT_QUEUE_ID, MAX_QUEUE_DELIVERY_DELAY_SECONDS, MAX_QUEUE_MESSAGE_RETENTION_SECONDS, MIN_QUEUE_DELIVERY_DELAY_SECONDS, MIN_QUEUE_MESSAGE_RETENTION_SECONDS, buildBootstrapWorkerScript, buildCacheRuleExpression, buildCacheRuleRef, cloudflareProviders, createStackOutputsReader, isPlaceholder, loadRepoRootEnv, parseEmailDomain, parseIdpDomainEnv, parseIdpList, provisionBootstrapWorker, provisionCacheRules, provisionD1, provisionPrivateAccess, provisionPublicAccess, provisionQueue, resolveAppHostname, resolveCloudflareZoneId, resolvePrivateAccessConfig, validateZoneId };
