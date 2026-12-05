## Private app UI

App UIs are React SPAs (React is the only supported framework). Add
`ui/index.html`, a module entry such as `ui/main.tsx`, styles, and `react` +
`react-dom` in `package.json` `dependencies`. Browser-compatible npm libraries
work, but do not assume custom build plugins. SSR, React Server Components, and
public sharing are unsupported.

- **Built-in Tailwind CSS v4**: import `./style.css` from `ui/main.tsx` starting
  with `@import "tailwindcss";`—no Tailwind dependency, config file, or build
  script is needed. Use complete class names so the bundle scanner finds them;
  customize tokens with `@theme` and runtime classes with `@source inline("...")`.
  Filesystem `@source` paths and JS `@config`/`@plugin` files are unsupported.
  Full import includes Preflight resets (importing only `theme.css` and
  `utilities.css` omits them).
- **Routing, assets, and security**:
  - Single page (`ui/index.html`): any dotless path serves it for React routing.
  - Responses send `Content-Security-Policy: frame-ancestors 'none'`, so no page
    can be framed (even by itself).
  - Never include app IDs or credentials in browser code; the host binds both.
  - `ui/public/` files (scripts, styles, JSON, images, fonts, media, `.wasm`,
    `.glb`, `.html`, binary) are served verbatim with byte-range support and
    content revalidation. Reference them by relative URL in `ui/index.html` and
    absolute path (`/data.json`) from JS (no `<base>` tag). Compiled files
    cannot shadow a `ui/public/` path.
  - Activating a version automatically reloads open pages and serves that
    version's assets.
- **Finding and verifying the URL**:
  - Local opens each app on its own localhost subdomain.
  - Hosted apps expose `appUi.location({ path: { organization, app } })`
    returning `{ status: "ready", url }` (fails with `AppNotDeployed` before
    first deploy; `unavailable` returns `reason: "no_ui"` or `"no_app_domain"`—self-host
    requires `PLUGIN_ENGINE_APP_UI_BASE_URL`; `"pending"`/`"failed"` report
    domain setup).
  - MCP credentials do not grant a browser session, and a 403 alone proves
    neither URL validity nor rendering. Verify the rendered page in an
    authenticated browser session before claiming the UI works.

## Client, queries, and optimistic mutations

Query `framework.describe` for `apps/client.createAppClient`,
`apps/client.queryReference`, `apps/client.mutationReference`,
`apps/react.useAppQuery`, `AppClient.queryAtom`, `AppClient.mutation`,
`AppMutation.withOptimisticUpdate`, and `OptimisticLocalStore`.

- Import server operations **as types only** from `index.ts`; put shared schemas
  in a separate file. Type parameters on `queryReference<typeof list>("list")`
  and `mutationReference` refer to the single operation, not the whole app.
- `useAppQuery(atom)` returns `{ data, pending, error }`, never raw data (`data`
  is `undefined` until the first result; keep displaying existing `data` if a
  refresh sets `error`).
- Create one client per page and stable query atoms outside components or in
  `useMemo`. Components sharing `(client, operation, input)` share a cache;
  one-shot `client.query` does not populate it. External API changes never
  invalidate subscriptions, and SQL rollbacks cannot undo external effects.

```tsx
import { array, boolean, mutation, object, query, string } from "apps";
import { createAppClient, mutationReference, queryReference } from "apps/client";
import { useAppQuery } from "apps/react";

const Todo = object({ id: string(), done: boolean() });
const list = query({ input: object({}), output: array(Todo) }, async () => []);
const setTodoDone = mutation(
  { input: object({ id: string(), done: boolean() }), output: Todo },
  async (_ctx, input) => input,
);

const client = createAppClient();
const listRef = queryReference<typeof list>("list");
const todosAtom = client.queryAtom(listRef, {}, array(Todo));
const setDone = client
  .mutation(mutationReference<typeof setTodoDone>("setTodoDone"), Todo)
  .withOptimisticUpdate((store, input) => {
    const rows = store.getQuery(listRef, {});
    if (rows !== undefined) {
      store.setQuery(
        listRef,
        {},
        rows.map((row) => (row.id === input.id ? { ...row, done: input.done } : row)),
      );
    }
  });

export function TodoList() {
  const { data, pending, error } = useAppQuery(todosAtom);
  if (pending) return <div>Loading...</div>;
  if (error) return <div>{error}</div>;
  return (
    <ul>
      {(data ?? []).map((todo) => (
        <li key={todo.id}>
          <button onClick={() => void setDone({ id: todo.id, done: !todo.done })}>
            {todo.done ? "Done" : "Open"}
          </button>
        </li>
      ))}
    </ul>
  );
}
```

### Optimistic update traps

- **Temporary IDs are UI placeholders only**: create them before calling the
  mutation (never inside the callback) with a distinguishable prefix such as
  `"pending:" + crypto.randomUUID()`. The server ignores `clientId` and returns
  the database ID; the client never rewrites temporary IDs in queued mutations.
  Disable edit/toggle/delete on pending rows until reconciliation replaces the
  placeholder—awaiting the create Promise resolves **before** reconciliation
  replaces it.
- **Callback purity**: `withOptimisticUpdate` callbacks must be synchronous,
  pure, and return `undefined` (no mutating arrays/objects, network calls, or ID
  generation); they replay repeatedly over fresh server data. Throwing before
  send aborts that write; throwing on replay drops the projection without
  changing the sent write.
- **Queue & failure semantics**: mutations on one client execute serially; after
  each server acknowledgment, mounted queries re-read (30 s timeout each) before
  the next queued write runs. A rejected write removes only its own projection.
  A lost write response reconciles without auto-retrying.
- **Page-leave warning**: the client requests a `beforeunload` warning while
  mutations are queued or in-flight (cleared once Promises settle, even during
  reconciliation). Unsent writes live only in page memory—this is not an offline
  or durable queue.
