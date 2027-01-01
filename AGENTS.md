# Working on Alchemy Cloudflare Utilities

This repository contains one Node.js ESM package, `@adrianhall/alchemy-cloudflare-utilities`. The main entry point is `src/index.ts`. Keep `src/access.ts` usable independently without installing Alchemy or Effect.

## Development

- Read [README.md](README.md) and the [alchemy-cloudflare-utilities skill](skills/alchemy-cloudflare-utilities/SKILL.md) before changing infrastructure behavior. Keep the skill and its reference guides aligned with the exported API.
- Use `nvm use` and `pnpm install --frozen-lockfile`. For dependency changes, regenerate `pnpm-lock.yaml` with pnpm.
- Use strict TypeScript and Vite+ for packaging, formatting, linting, and testing. Configure them in `vite.config.ts`. Keep the co-located unit project in `tests/unit/vitest.config.ts` and import test APIs from `vite-plus/test`.
- Cover behavior changes with tests against public helpers. Use temporary directories, synthetic inputs, and mock Cloudflare responses. Tests must run without credentials or live infrastructure.
- Run `pnpm run check` for formatting, linting, Markdown and types. Use `pnpm run fix` for automatic fixes, then rerun checks. Run `pnpm run test` for coverage and `pnpm run build` for JavaScript and declarations.
- Commit regenerated `dist/` alongside source changes: consumers install from Git tags without running build scripts. Never edit generated files directly. Check `pnpm pack` includes both entry points, declarations and the skill. Only tag releases or publish when explicitly requested.

## Infrastructure conventions

- Check [Cloudflare documentation](https://developers.cloudflare.com/), `cf docs search` and installed [Alchemy](https://alchemy.run/) types for current APIs. Use `cf` for Cloudflare CLI operations.
- Alchemy owns stateful resources, Access, Cache Rules, the static bootstrap Worker and Workflow registrations. The `cf` CLI owns production code, assets, domains and triggers. Keep the bootstrap script deterministic.
- Treat resource type names, logical IDs and rule references as persistent state. Preserve `Demos.Cloudflare.CacheRule` and the `demos-` prefix unless providing an explicit migration. Limit updates to owned rules.
- Validate configuration before provisioning. Keep private Access policies fail-closed. Never read, log or commit real credentials, `.env`, `.alchemy/` or `.cloudflare/` state.
- Keep development local. Require explicit user authorization and an identified account, stack and stage for remote operations, including drift repair and teardown.
