# Code mode

`plugin_execute` runs JavaScript (not TypeScript) over asynchronous `tools.<slug>.<tool>()` functions. A tool call is its only way out: there are no imports, fetch, process, filesystem APIs, timers, DOM, globalThis, btoa/atob or TextEncoder/TextDecoder. Each tool takes one object. Return a small JSON value; `console.log` output returns in `logs`. Variables do not survive between executions.

```js
return await tools.search({ query: "list issues", namespace: "tracker", limit: 5 });
```

Search returns exact paths, input types and namespaces with linked account labels; a blocked tool or namespace gives its `blocked` reason instead of types. `next` is the complete input for the following page. An input marked `inputTruncated` needs its full signature:

```js
return await tools.search.describe({ paths: ["tools.tracker.issues.list"] });
```

Generated API wrappers generally take `path`, `query` and `body` for those parts of a request.

- Accounts come from the person's plugin links, never a guessed display name or a `$accounts` override. A program cannot open account Requests; a missing account needs `access_request` from a Run.
- An unavailable plugin appears in `unavailableApps` or `missing` with its recovery; other plugins can remain usable.
- A program gets five minutes of execution and 100 tool calls; waiting on the person has its own bounded lifetime. A pending result carries an `executionId` and a Request in Opensteer; after the answer, `plugin_resume` continues the saved program. If it expired or was interrupted, independent calls may already have completed: check current state with reads before new work, and never rerun the program automatically.
