# Tools, questions and served skills

Use `Tool`, `Toolkit` and `McpProtocol` from `effect/ai` and `McpServer` from `apps`. Each `Tool.make` describes an object input and a JSON-compatible success value. `Toolkit.make` groups tools. `toLayer` supplies handlers with the matching names. `Tool.Readonly` becomes MCP's `readOnlyHint`. Mark only operations that really leave state unchanged.

A handler can ask the person a typed question. The [notes handler](plugin-data.md) calls `Ask.ask` with a message and `Schema.Struct({ confirm: Schema.Boolean })` before writing.

The answer arrives on another call. Earlier code runs again, so keep question order and wording stable and defer side effects. A decline fails with `ElicitationDeclined`. Handle it explicitly when a skipped action has a meaningful result. Input always belongs to the person, even in Auto. The client continues a pending execution with `plugin_resume`.

## Attach a skill

Expose instructions with `McpServer.skill` under a `skill://` URI. Put the name and description in the frontmatter of `SKILL.md`. Reference files can sit alongside it in `files`. `plugin_skills` lists and reads the live skill. Keep the files free of secrets.

<!-- sample: notes/index.ts -->

```ts
const guide = McpServer.skill({
  uri: "skill://notes/SKILL.md",
  files: {
    "SKILL.md": "---\nname: notes\ndescription: Save a note\n---\nUse add to save a note.",
  },
});
const server = Layer.mergeAll(
  McpServer.toolkit(tools).pipe(Layer.provide(live)),
  Ask.layer,
  guide,
).pipe(
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "notes",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
export const app = Layer.mergeAll(server, archive, report);
```

The request-scoped server provides one `/mcp` endpoint for the toolkit, `Ask.layer` and the skill. The job and workflow Layers run independently. The [notes test](../samples/notes/check.ts) reads the catalog and answers the first question.
