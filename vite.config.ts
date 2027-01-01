import { defineConfig } from 'vite-plus';
import cloudflare from '@cloudflare/oxlint-config/vite-plus';

const ignorePatterns = ['dist/**', 'coverage/**', 'pnpm-lock.yaml'];

export default defineConfig({
  fmt: {
    ignorePatterns,
    singleQuote: true,
    trailingComma: 'none',
    printWidth: 120,
    experimentalOperatorPosition: 'start'
  },
  lint: {
    extends: [cloudflare],
    jsPlugins: ['@adrianhall/oxlint-plugins'],
    rules: { 'cf/no-overprovisioned-access-policy': 'error' },
    overrides: [{ files: ['tests/**/*.ts'], rules: { 'cf/no-overprovisioned-access-policy': 'off' } }],
    ignorePatterns: [...cloudflare.ignorePatterns, ...ignorePatterns],
    options: { typeAware: true, typeCheck: true }
  },
  pack: {
    entry: {
      index: 'src/index.ts',
      access: 'src/access.ts'
    },
    format: ['esm'],
    fixedExtension: false,
    dts: true,
    clean: true,
    sourcemap: false,
    platform: 'node',
    target: 'es2024',
    deps: {
      neverBundle: [
        /^alchemy($|\/)/,
        /^@alchemy\.run\/cloudflare($|\/)/,
        /^effect($|\/)/,
        /^dotenv($|\/)/,
        /^zod($|\/)/
      ]
    }
  },
  test: {
    projects: ['./tests/unit/vitest.config.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      reporter: ['text', 'html', 'json-summary']
    }
  }
});
