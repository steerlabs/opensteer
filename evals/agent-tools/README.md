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
engine, version, model, effort, and corpus; prompt, skill, and schema changes are the treatment. Each
sample keeps its transcript and the files it left there: read them, not only the verdicts.

## Cases

NDJSON cases live in [cases](cases) and are validated by [cases.ts](cases.ts). Keep prompts as
sanitized regression tests with paired guards and ordinary-work controls.

Automations a case starts with paused by Done come with the note the Home leaves about them, in the
first turn's reports and in the Home's own words.

`fireReminders` runs each reminder the agent left, with the Runner's own executor and `opensteer`
command. What a script calls is graded as `script:<tool>`.

Known limit: the memory cold-read pair uses hand-authored Markdown, so it does not prove that one
engine reads what another wrote.
