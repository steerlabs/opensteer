# Agent tool-use evals

Behavioral evals of how real engines use Opensteer's tools, guide, and bundled skills. Native tools
run for real, so cases never point at host files.

## Running

Use an existing local subscription login; add no API keys. Run `pnpm eval:agent-tools --help` for
all options.

```sh
pnpm exec vitest run evals/agent-tools
pnpm eval:agent-tools --engine codex --case delegated-model-discovery-gap --samples 1
pnpm eval:agent-tools --engine claude --area memory --validate
pnpm eval:agent-tools --engine codex --baseline /absolute/baseline/results.jsonl
```

Choose `--out` outside the checkout (existing results are never overwritten). A baseline must match
engine, version, model, effort, and corpus; prompt, skill, and schema changes are the treatment.

## Cases

NDJSON cases live in [cases](cases) and are validated by [cases.ts](cases.ts). Keep prompts as
sanitized regression tests with paired guards and ordinary-work controls.

Known limits: the memory cold-read pair uses hand-authored Markdown (does not prove cross-engine
output compatibility), and erasure snapshots taken at MCP boundaries cannot see native file edits
undone between two calls.
