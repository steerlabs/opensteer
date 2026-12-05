## Start from a checked example

For a UI backed by stored records (todo list, inbox, tracker), start from the
`live-inbox` example embedded in the framework reference. It includes SQL
migrations, typed query/mutation, shared schemas, React UI, live subscription,
optimistic insertion, HTML, Tailwind CSS, and `package.json`.

Fetch it via `framework.search({ query: { text: "createAppClient" } })` followed
by `framework.describe({ query: { symbol: "apps/client.createAppClient", version, digest } })`.
Its `examples` array contains `{ id: "live-inbox", title, files }`, where `files`
already has the `{ path, content }` shape accepted by management tools.

The insert-only example does not show edit/delete actions on rows still carrying
a temporary client ID; read the temporary-ID rules in [ui.md](ui.md) before
adding per-row controls. See [tools.md](tools.md) and [storage.md](storage.md)
for new operations and SQL access.

## Carry source forward

- With a shell in Opensteer, write `files` into a folder inside Agent home, edit
  them there, and deploy with `opensteer_plugin_install` (`source: "folder"`).
- Over MCP only, apply edits to `files` inside `execute` and pass the result
  directly to the management create/update tool ([deploy.md](deploy.md)).
  `execute` does not retain variables across calls, so fetch the app's working
  source again for later edits and submit the complete file list with its
  expected revision. Serialize locally authored file contents with JSON rather
  than manually escaping template literals.
