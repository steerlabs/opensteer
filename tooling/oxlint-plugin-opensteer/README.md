# Opensteer test lint rules

Oxlint JS plugin loaded directly from `.oxlintrc.json` (no build). Rule implementations:
[index.mjs](index.mjs); tests: [tests/test-lint-rules.test.ts](../../tests/test-lint-rules.test.ts).

## Baseline

[baseline.json](baseline.json) holds existing violations and may only shrink (`pnpm lint` checks it
against `merge-base` with `origin/main`; fetch origin first). Remove fixed entries with:

```sh
node tooling/oxlint-plugin-opensteer/baseline.mjs --prune
```

Once `baseline.json` is empty, delete it along with its loader/filter and prune script, keeping the
rules.
