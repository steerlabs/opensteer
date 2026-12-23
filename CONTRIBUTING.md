# Contributing

Follow the [README](README.md) to set up. Reproduce a bug before you fix it, and open a focused pull
request that says what changed and which checks you couldn't run. `Check` must pass, and pull
requests are squash-merged.

- `pnpm check:changed` runs what your diff affects, including integration tests.
- `pnpm check` runs typecheck, build, lint, format checks and unit tests.
- Each script in `scripts/` explains itself with `--help`.

Put a rule for code in a test, a lint or a comment beside that code. Write docs only for what the
code, `--help` and the app can't say.

By contributing, you agree your contribution is licensed under the MIT license.
