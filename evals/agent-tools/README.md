# Agent tool-use evals

How well real engines use Opensteer's tools, guide and bundled skills. Claude Code, Codex and Gemini
(Antigravity) run for real, on your own subscription; the Home around them is a fake that answers through the product's
code.

## Change something and see the score move

```sh
pnpm eval:agent-tools --set tuning --out /tmp/before          # about 40 cases, 3 samples each
# change a tool description, a result, an error, a skill or the guide
pnpm eval:agent-tools --set tuning --out /tmp/after --baseline /tmp/before/results.jsonl
```

`summary.md` in the output folder has the score with its spread, what changed since the baseline,
and a row for each cause: the failures it should cure, the guards against curing them too hard, and
the calls a sample spent. One cause alone: `--cause plugin-not-found --samples 5`. Another engine:
`--engine codex` or `--engine antigravity`. All options: `--help`.

Take a change only when the score rises by more than the spread, no guard drops, and
`--set held-out` does not drop either. Don't read held-out transcripts while you tune.

Runs use an existing local subscription login, never an API key, and count towards its limits. A run
first says how many turns it takes, and starts none of them if that is more than `--max-turns`: 150
unless you set it, which fits the 120 of a tuning run but not the more than 1,100 of all cases. A run that
reaches the subscription's limit stops, and its unfinished cases have no score. The output folder keeps
each sample's transcript and the files it left: read them, not only the verdicts.

## Cases

[cases](cases) holds them as YAML, checked by [cases.ts](cases.ts), whose comments explain every
field. A case is what the person says, the smallest world that shows the problem, and `expect`:

- **Judge what came of it.** A fact the answer needs has to be read first (`calls`, `harness`), a
  change has to be there in the end (`tabs`, `files`), and a text rule takes every right wording.
- **Pair it with a guard** that catches the opposite mistake, with the same `cause`.
- **Leave the path to the agent.** `maxFailedCalls` counts what got it nothing, not what it tried.
- **Invent everything.** Names, texts, sites and accounts are made up; this repository is public.

What a case does not mention is answered by an ordinary Home ([ordinary-home.ts](ordinary-home.ts)).
`plugins` run in the real plugin engine, `browser` tabs behind the real Browser Harness, `automations`
read back as the agent changes them, with the Home's own note about those that Done paused.
`fireReminders` runs each reminder the agent left with the Runner's own executor, in the sample's
sandbox; what its script calls is graded as `script:<tool>`.

```sh
pnpm eval:agent-tools --validate                  # the cases alone, no engine
pnpm exec vitest run evals/agent-tools            # the fakes and the grader, no engine
```

## What a sample can reach

A sample has its own home folder and only the named parts of your login that let it use, not renew it:
a copied refresh token would sign you out everywhere. Google's engine takes only a login it can renew,
so Gemini gets one of its own, never yours: make it once with `--engine antigravity --sign-in`. Its folder is removed when the run ends, even if the run is killed.

On macOS its engine runs in a sandbox ([isolation.ts](isolation.ts)) that denies: files under
`/Users`, `/Volumes` and the temporary folders, except its own and the engine's program; writes
anywhere else but `/dev` and the macOS cache folder; the keychain, Apple events, `open` and `screencapture`; signals to your processes; and
TCP ports that something listened on when the sample started. **It allows everything else**, such as the network, the
rest of the disk for reading, and a server you start later. The engine's version and model list are
asked for once, before the samples, outside the sandbox.

Elsewhere there is no sandbox and a run refuses to start before it reads a login: on a machine without your files and
sign-ins, set `OPENSTEER_EVAL_UNCONFINED=1`. Output folders hold full transcripts.

## Known limits

The memory cold-read pair uses hand-authored Markdown and does not prove that engines read each
other's notes.
Pages have text and simple changes, no real DOM. A reminder's script gets the start of a plugin answer
that is too long, where the product refuses it to a script.
