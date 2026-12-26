# Contributing

Use the tool versions in [package.json](package.json) and follow
[README.md](README.md) for setup. Work on a branch and open a focused pull
request on [steerlabs/opensteer](https://github.com/steerlabs/opensteer) with the
problem, resulting behavior and validation. Reproduce bugs before changing code.
The required `Check` must pass; pull requests are squash-merged.

`pnpm check:changed` runs the checks your diff affects and `pnpm check` runs them
all; each script in `scripts/` explains itself with `--help`. Database-backed
suites start through `pnpm test:integration`, which provides their databases.
GUI journeys run in the supported macOS test environment. Say which checks you
could not run.

Documentation here describes the product and how to operate it. A rule for code
lives in a test, a lint or a comment beside the code it governs.

To test changes before opening a pull request, [try a branch](docs/try-a-branch.md).

For a local macOS app without signing credentials, see the
[Desktop contributor package](apps/desktop/README.md).

By contributing, you agree your contribution is licensed under the MIT license.
