# A new sandbox plugin

A folder in Agent home needs `package.json` and `index.ts`. The Home supplies `apps` and Effect 4. Pin the versions below. Export one Effect Layer named `app`. Nothing in memory is guaranteed to survive a call.

## Contacts with a key per person

Here is the complete [contacts example](../samples/contacts/index.ts) and its [manifest](../samples/contacts/package.json).

<!-- sample: contacts/package.json -->

```json
{
  "name": "contacts",
  "type": "module",
  "dependencies": {
    "apps": "2.0.0-next.4",
    "effect": "4.1.6"
  }
}
```

<!-- sample: contacts/index.ts -->

```ts
import { Accounts, McpServer, Provider } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";

const accounts = Accounts.declare({
  user: { crm: Provider.apiKey({ name: "CRM", label: "API key", hosts: ["api.crm.example"] }) },
});
const url = "https://api.crm.example/contacts";
const Contact = Schema.Struct({ email: Schema.String });
const Limit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }));
const common = { dependencies: [HttpClient.HttpClient], failure: Schema.String };
const list = Tool.make("list", {
  ...common,
  description: "List up to 50 contacts",
  parameters: Schema.Struct({ limit: Limit }),
  success: Schema.Array(Contact),
}).annotate(Tool.Readonly, true);
const add = Tool.make("add", {
  ...common,
  description: "Create a contact by email",
  parameters: Contact,
  success: Contact,
});
const tools = Toolkit.make(list, add);
const live = tools.toLayer({
  list: ({ limit }) =>
    Effect.gen(function* () {
      const crm = yield* accounts.user.crm.mine;
      const response = yield* crm.http.get(url, { urlParams: { limit } });
      if (response.status !== 200) return yield* Effect.fail(`CRM returned ${response.status}`);
      return yield* HttpClientResponse.schemaBodyJson(Schema.Array(Contact))(response);
    }).pipe(Effect.mapError(String)),
  add: ({ email }) =>
    Effect.gen(function* () {
      const crm = yield* accounts.user.crm.mine;
      const response = yield* crm.http.post(url, { body: HttpBody.jsonUnsafe({ email }) });
      if (response.status === 409) return yield* Effect.fail("Email already exists");
      if (response.status !== 201) return yield* Effect.fail(`CRM returned ${response.status}`);
      return yield* HttpClientResponse.schemaBodyJson(Contact)(response);
    }).pipe(Effect.mapError(String)),
});

export const app = McpServer.toolkit(tools).pipe(
  Layer.provide(live),
  Layer.provide(
    McpServer.layerHttpRequestScoped({
      name: "contacts",
      version: "1.0.0",
      path: "/mcp",
      protocols: [McpProtocol.v2026_07_28],
    }),
  ),
);
```

`crm.http` sends the key as `Authorization: Bearer <key>`. For another header use a plain `HttpClient` with `Redacted.value(yield* crm.accessToken)` in that header. The Home substitutes the secret only at a declared host. A credential obtained during a call works only during that call. See [accounts, OAuth and multiple links](plugin-accounts.md).

`Tool.Readonly` tells Opensteer the call makes no changes. The person's Read-only setting blocks writes. In Approval required and Auto-accept edits, an unmarked tool normally waits for approval. Auto and Full access allow it. A wrapper can decide per call. A declared `failure` lets `Effect.fail` return a useful message, as on the 409 above.

## State and work

- [SQLite and files](plugin-data.md) belong to the plugin. Put schema changes in `migrations/0001_notes.sql` and higher numbers. Migrations are forward-only. Keep old code working on the new schema.
- [Ask the person](plugin-mcp.md) with `yield* Ask.ask({ message, schema })` and merge `Ask.layer` into the server. The handler runs again from the beginning after an answer. Do writes after the last question.
- [Schedule work](plugin-background.md) with `ClusterCron.make` and merge the job into `app`. There is no caller in the background. Workflows replay. Put effects in named activities.

## Try or publish

`opensteer_plugin_try` with `{path:"contacts", accounts:{"crm:ann":"fake"}, calls:[{tool:"list",input:{limit:2},as:"ann"}]}` builds a disposable copy on the Home. Network is off, so this example gets a 403. For simulated responses, time and answers, [run the samples offline with apps/testing](plugin-testing.md). To adapt an existing service, see [OpenAPI, GraphQL and remote MCP](plugin-wrappers.md).

Publish with `opensteer_plugin_publish` and `{name:"Contacts",parts:{sandbox:{path:"contacts"}}}`. Keep `node_modules`, caches and build output outside the folder. A plugin keeps its format for life. See [parts and updates](writing-a-plugin.md).

The Home refuses `ui/` in this format. Publish a pages part beside the sandbox. Give every setting a default because there is no settings editor yet. Use a scheduled poll for an inbound webhook and a plugin tool to start a workflow. Inbound webhooks, direct agent workflow starts and persisted account health checks are unavailable here.
