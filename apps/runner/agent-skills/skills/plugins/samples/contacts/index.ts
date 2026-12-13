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
